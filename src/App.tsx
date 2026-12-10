import { useCallback, useEffect, useRef, useState } from "react";
import Bookshelf from "./views/Bookshelf";
import Writer from "./views/Writer";
import PanelWindow from "./views/PanelWindow";
import MindMapWindow from "./views/MindMapWindow";
import Onboarding, { loadPrefs, type LastSession } from "./components/Onboarding";
import WindowControls from "./components/WindowControls";
import ResizeFrame from "./components/ResizeFrame";
import type { SettingsTab } from "./components/SettingsModal";
import ErrorBoundary from "./components/ErrorBoundary";
import { api } from "./api/client";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { loadUserFonts } from "./userFonts";
import { useMaximized, windowRootClass } from "./useMaximized";

// 窗口模型（文档 02 第 1 节）：主窗只有一个；悬浮窗与独立窗走 URL 参数直接渲染，不经过书架。
const params = new URLSearchParams(window.location.search);
const view = params.get("view");
const projectParam = params.get("project");

export default function App() {
  // 1.5.0 P0：独立窗也要兜底，否则一个畸形数据就把整窗打成白屏
  if (view === "panel" && projectParam) {
    return (
      <ErrorBoundary label="面板窗口" resetKey={`${projectParam}:${params.get("tool") ?? ""}`}>
        <PanelWindow projectId={projectParam} tool={params.get("tool") ?? ""} />
      </ErrorBoundary>
    );
  }
  if (view === "mindmap" && projectParam) {
    return (
      <ErrorBoundary label="脑图窗口" resetKey={projectParam}>
        <MindMapWindow projectId={projectParam} />
      </ErrorBoundary>
    );
  }
  return <MainWindow />;
}

interface Tab {
  projectId: string;
  title: string;
  /** 有未落盘的改动（标签上显示小圆点） */
  dirty: boolean;
  /** 「继续上次」带过来的初始章节 */
  initialDoc: string | null;
  /** 标签栏点了关闭：先让 Writer 落盘，收到 onCloseDone 再真正卸载 */
  closing: boolean;
}

const TABS_KEY = "tw.tabs";
const ACTIVE_KEY = "tw.activeTab";

function loadTabs(): Tab[] {
  try {
    const raw = JSON.parse(localStorage.getItem(TABS_KEY) ?? "[]") as Tab[];
    return raw
      .filter((t) => t && typeof t.projectId === "string")
      .map((t) => ({
        projectId: t.projectId,
        title: t.title || "作品",
        dirty: false,
        initialDoc: t.initialDoc ?? null,
        closing: false,
      }));
  } catch {
    return [];
  }
}

function MainWindow() {
  // 1.6.0 #5：最大化时关掉窗口内侧描边
  const maximized = useMaximized();
  const [tabs, setTabs] = useState<Tab[]>(loadTabs);
  // 1.7.5：启动时把「上次的当前标签」与「恢复出来的标签列表」做一次交叉校验。
  //
  // 用户现场（2026-12-10，原话）：「覆盖装、库里有作品……因为我是覆盖安装，不是首次安装，
  // 所以不会弹出欢迎页面，看起来就像是在一个空白页面，需要手动点一下主页（书架页面）。」
  //
  // 机制：`tw.activeTab` 存上次退出时的当前标签 id，`tw.tabs` 存标签列表，两者各读各的。
  // 只要 active 指向一个**不在 tabs 里**的 id，就会出现：
  //   · 书架 pane 判 `active === "home"` → false → `display:none`（被藏起来）
  //   · `tabs.map(...)` 里没这个 id → 一个作品 pane 都不渲染
  //   · `.tab-body` 里没有任何可见内容 = 整片空白；非首次安装又不出欢迎页
  //
  // **关键细节（实测取证，别改错）**：既有的启动校验用的是 `ids.has(cur)`，判的是
  // 「这个作品**是否存在**」，而不是「它是否在标签里」。所以
  //   · active 是乱码 id（作品不存在）→ 校验会把它纠回 home，本来就没问题
  //   · active 是**真实存在但不在 tabs 里的作品** → 校验放行 → 空白
  // 用户遇到的正是后者（库里有作品、标签却没恢复出来），所以只靠那条校验永远修不到。
  //
  // 这里按**标签集合**收敛，并立刻落盘：否则每次启动都重算，别处（QA / 备份）读到的仍是错值。
  const [active, setActive] = useState<string>(() => {
    const saved = localStorage.getItem(ACTIVE_KEY) || "home";
    if (saved === "home") return "home";
    const known = loadTabs().some((t) => t.projectId === saved);
    if (!known) {
      localStorage.setItem(ACTIVE_KEY, "home");
      return "home";
    }
    return saved;
  });
  const [onboarded, setOnboarded] = useState<boolean>(() => loadPrefs() !== null);
  // 1.8.2 P1#6：脑图窗的「去设置」（MindMapConvertDialog.goSettings）是跨窗事件，主窗必须有人接，
  // 否则点下去什么都不发生——只剩按钮下面一行「请去主窗设置」的兜底提示，用户以为坏了。
  // 设置弹窗分别住在书架和每个写作窗里，所以这里只保存「要看哪一页」，交集给当前可见的那个去开。
  const [settingsReq, setSettingsReq] = useState<{ tab: SettingsTab; seq: number } | null>(null);
  const clearSettingsReq = useCallback(() => setSettingsReq(null), []);
  const [overId, setOverId] = useState<string | null>(null);
  // 正在拖的标签用 ref：drop 处理器里要读最新值，不能等 state 重渲染
  const dragRef = useRef<string | null>(null);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  // 1.4.0 #9：自绘关闭按钮要等所有标签落盘完再关窗（复用标签关闭那条链路）。
  // 每个 Writer 落完盘回调 onCloseDone；用「第几轮关闭 + 还差几个」计数，
  // 全部到齐才放行 WindowControls 去 close。
  const [closeRound, setCloseRound] = useState<number>(0);
  const closeWaitRef = useRef<{ ids: Set<string>; resolve: (ok: boolean) => void } | null>(null);

  // 启动校验：localStorage 里恢复的标签可能指向已不存在的作品
  // （库被清空 / 作品已删 / 换了库位置 / 装的是新包而配置是旧的）。
  // 不校验就会直接渲染出「找不到该作品」的报错页，而不是回书架。
  // 校验完成前不渲染标签内容，避免闪一下错误页。
  const [checked, setChecked] = useState(false);
  // 启动就把用户导入的字体注册一次：否则本次会话没打开过字体 / 设置面板时，
  // 导出「沿用正文排版」拿不到用户字体族名，会静默写成宋体。
  // loadUserFonts 内部去重（同一个 Promise）、失败静默，不阻塞首屏。
  useEffect(() => {
    void loadUserFonts().catch(() => undefined);
  }, []);
  useEffect(() => {
    let alive = true;
    api
      .listProjects()
      .then((list) => {
        if (!alive) return;
        const ids = new Set(list.map((p) => p.id));
        setTabs((prev) => {
          const next = prev.filter((t) => ids.has(t.projectId));
          // 1.7.5：active 的收敛判据必须按**过滤后的标签**，不能按「作品是否存在」。
          // 原写法 `ids.has(cur)` 漏掉了一种情况：作品还在库里，但它的标签被过滤掉了
          // （覆盖安装后标签没恢复 / 标签列表被清 / 换过包）。此时 ids.has(cur) 为 true
          // 于是放行，而 tabs 里已经没有它 —— 书架被藏、作品 pane 不存在 = 整片空白。
          setActive((cur) => {
            if (cur === "home") return cur;
            return next.some((t) => t.projectId === cur) ? cur : "home";
          });
          return next;
        });
        setChecked(true);
      })
      .catch(() => {
        // 列表都读不出来（库损坏等）：不拦，让书架自己显示错误
        if (alive) setChecked(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  // 记住打开的标签与当前标签，下次启动原样恢复
  useEffect(() => {
    localStorage.setItem(
      TABS_KEY,
      JSON.stringify(tabs.filter((t) => !t.closing).map(({ projectId, title, initialDoc }) => ({ projectId, title, initialDoc }))),
    );
  }, [tabs]);
  useEffect(() => {
    localStorage.setItem(ACTIVE_KEY, active);
  }, [active]);

  const openProject = useCallback((id: string, docId: string | null = null) => {
    setTabs((prev) => {
      const hit = prev.find((t) => t.projectId === id);
      if (hit) {
        // 已经开着：取消正在进行的关闭，回到这个标签
        return prev.map((t) => (t.projectId === id ? { ...t, closing: false, initialDoc: docId ?? t.initialDoc } : t));
      }
      return [...prev, { projectId: id, title: "加载中…", dirty: false, initialDoc: docId, closing: false }];
    });
    setActive(id);
  }, []);

  const closeTab = useCallback((id: string) => {
    setTabs((prev) => prev.map((t) => (t.projectId === id ? { ...t, closing: true } : t)));
    setActive((cur) => {
      if (cur !== id) return cur;
      const rest = tabsRef.current.filter((t) => t.projectId !== id && !t.closing);
      return rest.length ? rest[rest.length - 1].projectId : "home";
    });
  }, []);

  const dropTab = useCallback((fromId: string, toId: string) => {
    if (fromId === toId) return;
    setTabs((prev) => {
      const from = prev.findIndex((t) => t.projectId === fromId);
      const to = prev.findIndex((t) => t.projectId === toId);
      if (from < 0 || to < 0) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  }, []);

  /**
   * 1.4.0 #9：自绘关闭按钮的「先落盘」钩子。
   * 复用标签关闭链路：把所有标签标成 closing → 各 Writer flushSave → onCloseDone。
   * 没有作品标签（只在书架）时直接放行。
   */
  const flushBeforeClose = useCallback((): Promise<boolean> => {
    // 已经在等落盘：不重复发起（用户连点关闭）
    if (closeWaitRef.current) return Promise.resolve(false);
    const open = tabsRef.current.filter((t) => !t.closing);
    if (open.length === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      closeWaitRef.current = { ids: new Set(open.map((t) => t.projectId)), resolve };
      setCloseRound((n) => n + 1);
      setTabs((prev) => prev.map((t) => (t.closing ? t : { ...t, closing: true })));
    });
  }, []);

  /**
   * 某个标签落盘完成：先从标签列表里摘掉；整窗关闭在等就把这个 id 划掉，
   * 全划完才放行关窗。用 id 集合而不是计数：同一个标签重复回调不会多减。
   */
  const onCloseDone = useCallback((id: string) => {
    // 落盘期间如果又把这个标签点开了（closing 被取消），就不能删
    setTabs((prev) => prev.filter((x) => x.projectId !== id || !x.closing));
    const wait = closeWaitRef.current;
    if (!wait || !wait.ids.delete(id)) return;
    if (wait.ids.size === 0) {
      closeWaitRef.current = null;
      wait.resolve(true);
    }
  }, []);

  /**
   * 整窗关闭途中用户又把某个标签点开（openProject 会把 closing 改回 false）：
   * 这个标签不再参与本轮落盘，从等待集合里划掉，否则关窗会一直等它。
   */
  useEffect(() => {
    const wait = closeWaitRef.current;
    if (!wait) return;
    for (const t of tabs) {
      if (!t.closing) wait.ids.delete(t.projectId);
    }
    if (wait.ids.size === 0) {
      closeWaitRef.current = null;
      wait.resolve(true);
    }
  }, [tabs]);

  /**
   * Alt+F4 / 任务栏右键关闭 / 系统注销：这些关法不经自绘 X 按钮，走的是 Rust 的
   * CloseRequested。Rust 那侧会 `prevent_close()` 再发 `tw:before-quit`，这里落完盘
   * 才回 `quit_after_flush` 放行——否则 400ms 防抖窗口里的最后一段草稿会被直接 exit 带走。
   */
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void listen("tw:before-quit", async () => {
      if (disposed) return;
      const ok = await Promise.race([
        flushBeforeClose(),
        new Promise<boolean>((resolve) => window.setTimeout(() => resolve(false), 2500)),
      ]);
      // false = 盘上正忙（或另一笔落盘还没回来）：不抢着退，交给 Rust 的 6s 兜底硬退，
      // 免得在写文件中间把进程砍了。
      if (ok) await invoke("quit_after_flush");
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [flushBeforeClose]);

  /**
   * 1.8.2 P1#6：接住跨窗的「去设置」请求。
   *
   * 事件由脑图窗的转换弹窗发出（`emit("tw:open-settings", { tab: "ai" })`）。seq 每来一次加一，
   * 消费方按 seq 判断「这是新的一次请求」——否则同页连点两次会被 react 的同一份 state 忽略。
   * 事件系统不可用时（web 预览 / 非 Tauri 环境）静默不接，不影响其它功能。
   */
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void listen<{ tab?: SettingsTab }>("tw:open-settings", (e) => {
      if (disposed) return;
      const tab = e.payload?.tab ?? "appearance";
      setSettingsReq((prev) => ({ tab, seq: (prev?.seq ?? 0) + 1 }));
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  if (!onboarded) {
    // 引导页没有标签栏：无边框后必须自带拖拽条 + 三键，否则窗口拖不动也关不掉
    return (
      <div className={windowRootClass("app-shell", maximized)}>
        <div className="win-strip" data-tauri-drag-region>
          <span className="win-strip-title" data-tauri-drag-region>
            TaleWeaver · 故事编织者
          </span>
          <span className="win-strip-gap" data-tauri-drag-region />
          <WindowControls />
        </div>
        <div className="tab-body">
          <Onboarding onDone={() => setOnboarded(true)} />
        </div>
        {!maximized && <ResizeFrame />}
      </div>
    );
  }

  // 启动校验还没回来：先不渲染，避免把指向不存在作品的标签渲染成报错页
  if (!checked) {
    return (
      <div className={windowRootClass("app-shell", maximized)}>
        <div className="win-strip" data-tauri-drag-region>
          <span className="win-strip-gap" data-tauri-drag-region />
          <WindowControls />
        </div>
      </div>
    );
  }

  // 1.7.5：兜底「active 指向不存在的标签」——从结构上让整片空白不可能出现。
  //
  // 上面的初始化只保证**首帧**一致；运行期间 tabs 仍可能被过滤（作品被删 / 库换了 /
  // 校验回来发现 id 不在列表里），若某条路径漏了同步 active，就又会回到
  // 「书架被藏、作品 pane 不存在」的空白态。这里让书架的可见性判据从
  // `active === "home"` 放宽为「**没有**任何活标签匹配 active 时也显示书架」：
  // 与其给用户一片空白 + 让他自己点主页，不如直接把书架摆出来。
  //
  // 为什么不做成「用 effect 把 active 纠回 home」：那会多一次状态写入与重渲染，
  // 且用户在极短窗口里仍会看到空白帧。渲染层面兜住是零成本、无中间态的做法。
  const activeTabExists = active === "home" || tabs.some((t) => t.projectId === active);
  const showBookshelf = !activeTabExists || active === "home";

  return (
    <div className={windowRootClass("app-shell", maximized)}>
      {/* 标签栏：主页标签固定最左（不可关闭、不可拖动），作品标签可关闭 / 可拖拽排序。
          1.4.0 #9：系统标题栏已去掉，这一条同时充当标题栏——空白处可拖窗 / 双击最大化，
          右端是自绘的最小化 / 最大化 / 关闭三键。 */}
      <div className="tab-bar">
        <div className="tab-strip">
          <button
            className={`tab-item tab-home${active === "home" ? " active" : ""}`}
            onClick={() => setActive("home")}
            title="主页（书架）"
          >
            {/* 1.7.0 #13：Chrome 式标签——内容包一层 .tab-inner（形状底/描边走根的伪元素），
                主页放弃 1.6.0 #4 实心粉块，改素色 + 地球图标（蓝本语义，mock 方案 B）。 */}
            <span className="tab-inner">
              <svg className="tab-icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 2C4.688 2 2 4.688 2 8s2.688 6 6 6 6-2.688 6-6-2.688-6-6-6zM7.4 12.758C5.03 12.464 3.2 10.448 3.2 8h1.223c.365 0 .711.164.918.465.354.515.859 1.351.859 1.935 0 .9.54 1.2 1.2 1.2v1.158zm4.14-1.524c-.156-.486-.6-.834-1.14-.834h-.6V8.6c0-.33-.27-.6-.6-.6H6.8c-.331 0-.6-.269-.6-.6s.269-.6.6-.6h.6c.33 0 .6-.27.6-.6V5h.6c.66 0 1.2-.54 1.2-1.2v-.246C11.558 4.268 12.8 5.99 12.8 8c0 1.248-.48 2.382-1.26 3.234z" />
              </svg>
              <span className="tab-title">主页</span>
            </span>
          </button>
          {tabs.map((t) => (
            <div
              key={t.projectId}
              className={`tab-item${active === t.projectId ? " active" : ""}${overId === t.projectId ? " drag-over" : ""}${t.closing ? " closing" : ""}`}
              draggable
              // 标签自己要 HTML5 拖拽排序，明确排除出窗口拖拽区（否则会被拖窗吃掉）
              data-tauri-drag-region="false"
              onDragStart={(e) => {
                dragRef.current = t.projectId;
                e.dataTransfer.effectAllowed = "move";
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setOverId(t.projectId);
              }}
              onDragLeave={() => setOverId((cur) => (cur === t.projectId ? null : cur))}
              onDrop={(e) => {
                e.preventDefault();
                if (dragRef.current) dropTab(dragRef.current, t.projectId);
                dragRef.current = null;
                setOverId(null);
              }}
              onDragEnd={() => {
                dragRef.current = null;
                setOverId(null);
              }}
              onClick={() => !t.closing && setActive(t.projectId)}
              title={t.title}
            >
              {/* 1.7.0 #13：内容包 .tab-inner；书本图标 + 状态圆点 + 标题 + 关闭全保留 */}
              <span className="tab-inner">
                <svg className="tab-icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4.08 2c-.41 0-.75.38-.75.85v10.3c0 .47.34.85.75.85H5.5V2H4.08zM6.5 2v12h5.42c.41 0 .75-.38.75-.85V2.85c0-.47-.34-.85-.75-.85H6.5zm1.75 2.93h2.67c.27 0 .5.26.5.57s-.23.57-.5.57H8.25c-.28 0-.5-.26-.5-.57s.22-.57.5-.57zm-.5 2.84c0-.32.22-.57.5-.57h2.67c.27 0 .5.25.5.57s-.23.56-.5.56H8.25c-.28 0-.5-.25-.5-.56z" />
                </svg>
                {/* 状态圆点（用户 2026-12-07 定）：未落盘 = 红点，已落盘 = 绿点 */}
                <span
                  className={`tab-dot${t.dirty ? " dirty" : " saved"}`}
                  title={t.dirty ? "有未保存的改动" : "已保存"}
                />
                <span className="tab-title">{t.title}</span>
                <button
                  className="tab-close"
                  title="关闭（会先保存）"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(t.projectId);
                  }}
                >
                  ✕
                </button>
              </span>
            </div>
          ))}
        </div>
        {/* 标签右侧的空白：拖窗 / 双击最大化都落在这里（标签多了也永远留着） */}
        <div className="tab-drag" data-tauri-drag-region />
        <WindowControls onBeforeClose={flushBeforeClose} />
      </div>

      <div className="tab-body">
        {/* 书架也保持挂载：切回主页时筛选 / 滚动位置不丢 */}
        <div className="tab-pane" style={{ display: showBookshelf ? undefined : "none" }}>
          <ErrorBoundary label="书架">
            <Bookshelf
              onOpen={(id) => openProject(id)}
              onResume={(s: LastSession) => openProject(s.projectId, s.documentId)}
              settingsRequest={showBookshelf ? settingsReq : null}
              onSettingsRequestDone={clearSettingsReq}
            />
          </ErrorBoundary>
        </div>
        {tabs.map((t) => (
          <div
            key={t.projectId}
            className="tab-pane"
            style={{ display: active === t.projectId && !t.closing ? undefined : "none" }}
          >
            {/* 1.5.0 P0：每个作品各兜一层。一个作品的畸形稿不再连累其它标签与书架 */}
            <ErrorBoundary
              label={`作品「${t.title}」`}
              resetKey={`${t.projectId}:${t.initialDoc ?? ""}`}
              onEscape={() => closeTab(t.projectId)}
              escapeText="关闭这个作品"
            >
            <Writer
              projectId={t.projectId}
              initialDoc={t.initialDoc}
              visible={active === t.projectId}
              onClose={() => setActive("home")}
              onDirty={(dirty) =>
                setTabs((prev) => prev.map((x) => (x.projectId === t.projectId ? { ...x, dirty } : x)))
              }
              onTitle={(title) =>
                setTabs((prev) => prev.map((x) => (x.projectId === t.projectId ? { ...x, title } : x)))
              }
              // 1.4.0 #9：整窗关闭也走同一条落盘链路；closeRound 让第二轮关闭能再触发
              requestClose={t.closing ? closeRound + 1 : 0}
              onCloseDone={() => onCloseDone(t.projectId)}
              settingsRequest={active === t.projectId && !t.closing ? settingsReq : null}
              onSettingsRequestDone={clearSettingsReq}
            />
            </ErrorBoundary>
          </div>
        ))}
      </div>
      {!maximized && <ResizeFrame />}
    </div>
  );
}
