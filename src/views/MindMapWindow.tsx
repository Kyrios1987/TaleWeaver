// 脑图独立窗（用户 2026-12-07 定）
//
// 定位：脑图是「构思与思考的产物」，像内置工具；大纲才是与实际章节完全对应的确定产物。
// 所以脑图与章节结构无关——在这里增删节点不会新建 / 删除章节。
//
// 只有独立窗形态（没有右栏面板），入口在写作区顶部工具栏。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import MindMap from "simple-mind-map";
import Drag from "simple-mind-map/src/plugins/Drag.js";
import Select from "simple-mind-map/src/plugins/Select.js";
import KeyboardNavigation from "simple-mind-map/src/plugins/KeyboardNavigation.js";
import RichText from "simple-mind-map/src/plugins/RichText.js";
import Export from "simple-mind-map/src/plugins/Export.js";
import Search from "simple-mind-map/src/plugins/Search.js";
import RainbowLines from "simple-mind-map/src/plugins/RainbowLines.js";
import { api } from "../api/client";
import { saveMindMaps } from "../api/planning";
import { notifyChange, onDataChanged } from "../api/sync";
import { hideCurrentWindow, rememberBounds } from "../api/windows";
import { useConfirm } from "../components/panels/PanelKit";
import MindMapConvertDialog from "../components/MindMapConvertDialog";
import { errText } from "../errors";
import { followExternalAppearance, cssColor, subscribeAppearance } from "../theme";
import { MINDMAP_THEMES, RAINBOW_LINES, themeByKey } from "../mindmap/themes";
import CreateBtn, { createBtnConfig } from "../mindmap/createBtn";
// 1.8.0 D-4：节点文字与原文的唯一口径。本文件不再自己截断文字、也不再自带 MAX_TEXT 常量，
// 否则「画布显示 20 字」这件事就有两处实现，改一处忘一处就会出现原文静默丢失。
import { MAX_TEXT, applyFullTextToTree, type MindNode } from "../mindmap/nodeText";
import { importMindmap, importNotices, mergeConcurrentEdits } from "../mindmap/import";
import { useMaximized, windowRootClass } from "../useMaximized";
import ResizeFrame from "../components/ResizeFrame";
import type { MindMapItem, Planning } from "../types";

MindMap.usePlugin(Drag)
  .usePlugin(Select)
  .usePlugin(KeyboardNavigation)
  .usePlugin(RichText)
  .usePlugin(Export)
  .usePlugin(Search)
  .usePlugin(RainbowLines)
  .usePlugin(CreateBtn);

/** 展开方式：新建时当模板，建好后随时可切换（用户 2026-12-07 定：两者都要） */
const LAYOUTS: { value: string; label: string }[] = [
  { value: "logicalStructure", label: "右侧展开" },
  { value: "mindMap", label: "左右展开" },
  { value: "organizationStructure", label: "职位图" },
  { value: "timeline", label: "时间轴" },
  { value: "fishbone", label: "鱼骨图" },
  { value: "catalogOrganization", label: "目录组织" },
  { value: "verticalTimeline", label: "竖向时间轴" },
];

/**
 * 约束（照蓝本防卡）：层级上限 6、节点文字 20 字（见 `nodeText.MAX_TEXT`）、展开超 400 节点提示
 *
 * `MAX_DEPTH` 只拦「再加下级」——导入来的图超过 6 层也**原层数完整入库、不折叠**（D-5 ③）。
 * 用户能看到自己文件里那 8 层长得什么样，只是不能再往下加；静默砍掉节点才是不可接受的。
 */
const MAX_DEPTH = 6;
const NODE_WARN = 400;

// 节点结构（含 D-4 的 `_fullText`）由 nodeText 定义，本文件不另立一份 —— 两份定义迟早漂移。

/**
 * 脑图窗专用的错误文案：剥掉 `Error::Invalid` 的「输入无效：」前缀与 `errText` 追加的
 * 「（invalid）」后缀。
 *
 * 为什么必须剥：PRD 7.1.1 与 P0-20 ① **逐字**要求用户看到「无法解析该文件，可能已损坏
 * 或不是有效的 XMind / FreeMind / OPML 文件」。套上前缀后是
 * `输入无效：无法解析该文件，…（invalid）`，共 60 字，语义自相矛盾 —— 前半句已经断言
 * 「无效」，后半句却说「无法解析」，用户读到的是一次重复判断。措辞一个字都不能改
 * （改了 P0-20 ① 直接判不过，`qa-mindmap-parse-t01.mjs` 那四条 `/无法解析/` 断言也会红），
 * 所以只能剥壳。
 *
 * 为什么不上提到 `errors.ts`：剥壳会丢掉错误码这层定位线索。全仓 162 个 `errText`
 * 调用点里，只有确实要按 PRD 逐字展示给用户的那几处才该剥。放全局等于给所有地方开一个
 * 「随时可以剥壳」的口子 —— 埋下去容易，收回来难。
 *
 * 先例：`Writer.tsx` 的定稿分支为「最多保留 50 个历史版本…」做过同样处理（PRD 02 §8
 * 与 06 §5.3 也逐字规定了那句）。
 *
 * ⚠️ **按形状剥，不按 code 判**：`（invalid）` 这个后缀本身就已把「有 code 且为 invalid」
 * 筛了出来（其它 code 拼的是 `（not_found）` / `（storage）`，正则匹配不上）。因此
 * `not_found` / `storage` 等一律原样返回 —— 「找不到要导入的脑图文件（not_found）」套上
 * 前缀是通顺的，剥了反而丢信息。
 * 但前缀那半段不额外判 code：只要文案真以 `输入无效：` 开头，不论来源（裸对象、字符串、
 * dialog plugin 的 reject），用户看到的都是同一层套娃。
 */
function mindmapError(e: unknown): string {
  return errText(e).replace(/^输入无效：/, "").replace(/（invalid）$/, "");
}

function newTree(name: string): MindNode {
  return { data: { text: name }, children: [] };
}

/**
 * 脑图画布底色跟随 App 主题，而不是脑图主题。
 *
 * `mindmap/themes.ts` 的 `base()` 把 `backgroundColor` 写死成浅色（`#fbf9f4` / `#fff8f0` …），
 * 于是切到深色主题后画布仍是那一块浅色——用户看到的「纯白画布」。这里只覆盖背景一层，
 * 节点配色仍走脑图主题（`--bg-editor` 在各主题里都有声明，取不到时退回原色）。
 */
function canvasConfig(theme: { config: Record<string, unknown> }) {
  const fallback = String((theme.config as { backgroundColor?: string }).backgroundColor ?? "#fbf9f4");
  return { ...theme.config, backgroundColor: cssColor("--bg-editor", fallback) };
}

function walk(node: MindNode, depth: number, visit: (n: MindNode, depth: number) => void) {
  visit(node, depth);
  for (const child of node.children ?? []) walk(child, depth + 1, visit);
}

function countNodes(tree: MindNode): number {
  let total = 0;
  walk(tree, 1, () => {
    total += 1;
  });
  return total;
}

function depthOf(tree: MindNode, uid: string): number {
  let found = 0;
  walk(tree, 1, (n, d) => {
    if (n.data?.uid === uid) found = d;
  });
  return found;
}

function plainText(node: MindNode): string {
  return (node.data?.text ?? "").replace(/<[^>]*>/g, "");
}

function treeToText(tree: MindNode): string {
  const lines: string[] = [];
  walk(tree, 1, (n, d) => {
    lines.push(`${"　".repeat(Math.max(0, d - 1))}${plainText(n)}`);
  });
  return lines.join("\n");
}

function nowIso(): string {
  return new Date().toISOString();
}

// ===== 1.8.0：把「800ms 防抖落盘」变成可以在外部立刻收尾的动作 =====
//
// 为什么需要：脑图保存是 800ms 防抖的（打字时每敲一下都落盘会疯狂抢 generation）。
// 但「转为…」在打开确认页前必须先让脑图真的落到盘上（架构设计 §6.2）—— 用户刚建的节点
// 若还躺在防抖窗口里，确认页读到的就是旧树，转换结果与画布不一致，而画布上看不出异常。
//
// 为什么不走 `forwardRef` + `useImperativeHandle`：本文件是 `export default function`，
// 主窗按默认导出直接渲染组件（没有 ref 通道），改成 forwardRef 要连带改调用方。
// 这里是**每个项目一个脑图窗、窗内只有一个实例**，所以用一个模块级登记表最省改动：
// 组件挂载时把自己的 flush 登记进来，卸载时摘掉；外部（T05）只调 `flushMindMapSave()`。
//
// 用 Set 而不是单个变量：同时开两个作品的脑图窗时两个实例都会登记，
// 各自 flush 自己的待存内容，互不影响（多刷一次没有副作用 —— 写的是它自己内存里那份）。

type MindMapSaveFlusher = () => Promise<void>;

const saveFlushers = new Set<MindMapSaveFlusher>();

/** 组件挂载时登记，返回注销函数 */
function registerSaveFlusher(flush: MindMapSaveFlusher): () => void {
  saveFlushers.add(flush);
  return () => {
    saveFlushers.delete(flush);
  };
}

/**
 * 立刻执行脑图窗里所有待落盘的改动（清掉 800ms 防抖并马上写）。
 *
 * 语义承诺（T05 依赖这两条，改这里要看 T05）：
 *  · **没有待保存内容时立即 resolve**，不会等 800ms、不会卡住调用方；
 *  · **不抛错**。落盘失败已经在窗内用错误条提示过用户，这里再抛一次只会让「转为…」
 *    变成一次无提示的失败（用户看到的是点了没反应）。转换用的节点数据取自内存里的
 *    `current.data`，不依赖这次落盘是否成功，所以吞掉错误不会让转换结果变错。
 */
export async function flushMindMapSave(): Promise<void> {
  // 复制一份再遍历：flush 过程中若有窗口关闭并注销，不会打乱正在遍历的 Set
  await Promise.all([...saveFlushers].map((flush) => flush().catch(() => {})));
}

interface Props {
  projectId: string;
}

export default function MindMapWindow({ projectId }: Props) {
  // 1.6.0 #5：最大化时关掉窗口内侧描边
  const maximized = useMaximized();
  const [projectTitle, setProjectTitle] = useState("");
  const [maps, setMaps] = useState<MindMapItem[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [scale, setScale] = useState(100);
  const [toast, setToast] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nodeCount, setNodeCount] = useState(0);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showFind, setShowFind] = useState(false);
  const [findText, setFindText] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [findInfo, setFindInfo] = useState({ current: 0, total: 0 });
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newLayout, setNewLayout] = useState(LAYOUTS[0].value);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  /** 1.8.0：导入进行中。按钮置灰 + 防重复触发，导入期间不接受第二次选择 */
  const [importing, setImporting] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; hasNode: boolean } | null>(null);
  /** 远端刷新计数：同一张脑图被别处改过时也要重建实例（1.5.0 A7） */
  const [remoteRev, setRemoteRev] = useState(0);
  /** 1.8.0：正在转换的脑图 id（null = 没开确认页）。浮层是窗内覆盖，不是系统弹窗 */
  const [converting, setConverting] = useState<string | null>(null);
  // 1.5.0 C2：脑图两处 window.confirm 收敛到全项目统一确认弹窗
  const { ask, dialog } = useConfirm();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const mindRef = useRef<any>(null);
  const mapsRef = useRef<MindMapItem[]>([]);
  const currentRef = useRef<string | null>(null);
  const saveTimer = useRef<number | undefined>(undefined);
  /**
   * 1.8.0：待落盘的那份脑图清单。`persist` 每次都覆盖它，`doSave` 取走它。
   * 有了它，`flushMindMapSave()` 不必去读 React state（那里可能是还没生效的旧值）。
   */
  const pendingSaveRef = useRef<MindMapItem[] | null>(null);
  /** 1.8.0：正在进行的落盘（并发 flush 复用它，避免抢 generation） */
  const savingRef = useRef<Promise<void> | null>(null);
  /** 1.8.0：导入进行中（防止连点「导入」开出两个文件选择器、导入两张同样的图） */
  const importingRef = useRef(false);
  /**
   * 1.8.0：本地改动序号。每次 `persist` 自增。
   * 导入用它判断「解析期间用户是否还动过画布」—— 不能看 `pendingSaveRef` 是否非空：
   * 那笔改动的 800ms 防抖可能在解析中途就到点、被 `doSave` 取走写盘了。
   */
  const editRevRef = useRef(0);
  const loadedRef = useRef(false);
  /** 本地有未落盘的脑图改动（1.5.0 A7：跨窗刷新要避开这个窗口，别冲掉正在编辑的树） */
  const dirtyRef = useRef(false);
  /** 脏期间收到的远端改动，落盘后补刷一次 */
  const pendingReloadRef = useRef(false);

  mapsRef.current = maps;
  currentRef.current = currentId;

  const current = useMemo(() => maps.find((m) => m.id === currentId) ?? null, [maps, currentId]);

  /**
   * 轻提示。`ms` 可放大：导入的多条提示合并后是一句长文案（画布 20 字截断、多画布、
   * 未转义 `&`、超深节点四条会拼在一起），2.2 秒读不完 —— 那种提示等于没提示。
   */
  function showToast(text: string, ms = 2200) {
    setToast(text);
    window.setTimeout(() => setToast((t) => (t === text ? null : t)), ms);
  }

  // 「＋」按钮插件的运行期配置：层级上限与到顶提示
  createBtnConfig.maxDepth = MAX_DEPTH;
  createBtnConfig.onLimit = (msg) => showToast(msg);

  useEffect(() => {
    rememberBounds("mindmap", projectId);
  }, [projectId]);

  // 1.7.4：主窗换肤后本窗外壳（拖拽条 / 侧栏 / 弹层）要跟着变。
  useEffect(() => followExternalAppearance(), []);

  // 画布底色跟着 App 主题走（用户 2026-12-11 反馈：深色主题下画布仍是一整块浅色）。
  // 只刷 `backgroundColor` 这一层重绘；节点与连线的配色仍归脑图主题（current.theme）管，
  // 两者互不干扰——这也正是 `canvasConfig()` 只覆盖背景的原因。
  const canvasTheme = current?.theme ?? "default";
  useEffect(
    () => subscribeAppearance(() => {
      mindRef.current?.setThemeConfig(canvasConfig(themeByKey(canvasTheme)));
    }),
    [canvasTheme],
  );

  // 载入作品资料里的脑图清单。
  // fromRemote=true 表示这次是别的窗口改了数据触发的刷新：同一张脑图也要重建实例，
  // 否则实例还停在旧树上（1.5.0 A7）。
  const reload = useCallback(
    async (fromRemote = false) => {
      const [details, planning] = await Promise.all([api.projectDetails(projectId), api.loadPlanning(projectId)]);
      setProjectTitle(details.title);
      const content = (planning?.content as Planning) ?? {};
      const list = content.mindmaps ?? [];
      setMaps(list);
      loadedRef.current = true;
      setCurrentId((id) => (id && list.some((m) => m.id === id) ? id : (list[0]?.id ?? null)));
      if (fromRemote) setRemoteRev((v) => v + 1);
    },
    [projectId],
  );

  useEffect(() => {
    void reload().catch((e) => setError(mindmapError(e)));
  }, [reload]);

  // 其它窗口改了数据 → 实时刷新（照 PanelWindow 的做法；自己发的事件已被 onDataChanged 过滤）。
  // 本窗有未落盘的改动时先不刷，等落盘后再补刷，避免把正在编辑的树冲掉。
  useEffect(() => {
    let un: (() => void) | undefined;
    void onDataChanged((e) => {
      if (e.projectId !== projectId) return;
      if (e.scope !== "planning") return;
      if (dirtyRef.current) {
        pendingReloadRef.current = true;
        return;
      }
      void reload(true).catch(() => {});
    }).then((f) => {
      un = f;
    });
    return () => un?.();
  }, [projectId, reload]);

  // 窗口标题显示当前脑图名
  useEffect(() => {
    const name = current?.name;
    void getCurrentWindow()
      .setTitle(name ? `TaleWeaver · 脑图 · ${name}` : "TaleWeaver · 脑图")
      .catch(() => {});
  }, [current?.name]);

  /**
   * 真正落盘的那一次写（防抖到点、或被 `flushMindMapSave()` 提前叫起来）。
   *
   * 抽成独立函数是 1.8.0 的要求：T05 点「转为…」前必须先落盘，而它调用时防抖计时器
   * 可能还剩 700ms。两条路径共用同一份实现，才不会出现「flush 存的」和「防抖存的」不一致。
   *
   * 并发保护：`savingRef` 让并发的 flush 复用同一次写，而不是各自抢一次 generation。
   * 存储的是**这一次写的 promise**，所以后来的 flush 会等它完成，而不是立刻返回
   * （否则 T05 会读到还没写完的盘）。
   */
  const doSave = useCallback(async (): Promise<void> => {
    // 已经有一次写在飞：等它结束再看有没有新的待存内容。
    // 不等直接并发写两次，就是在 `saveMerged` 的 generation 乐观锁上自己撞自己
    // （多花 60/120/180ms 的退避，还可能 4 次全败把改动丢掉）。
    if (savingRef.current) await savingRef.current;

    // 用 while 而不是 if：等待期间用户又敲了一下，`pendingSaveRef` 会被重新填上，
    // 这一轮就要接着把它存掉。否则 T05 的 flush 返回时盘上还差最后一次改动 ——
    // 而「点了转为…却少了最后几个字」是用户唯一真正无法自证的一类错误。
    while (pendingSaveRef.current) {
      const next = pendingSaveRef.current;
      // 取走：从这一刻起新的改动要重新标脏，本次存的是「取走时那一份」
      pendingSaveRef.current = null;
      window.clearTimeout(saveTimer.current);
      saveTimer.current = undefined;

      const task = (async () => {
        try {
          await saveMindMaps(projectId, next);
          // ⚠️ 只在「确实没有新改动排队」时才清脏标。写成无条件 `dirtyRef.current = false`
          // 会让 while 的第二轮出现一个危险窗口：第一笔刚存完就清了脏标，而第二笔还没发出，
          // 此时别的窗口一改数据 → `onDataChanged` 看到「不脏」→ 直接 reload → 把还在
          // `pendingSaveRef` 里的那笔改动覆盖掉。用户看到的是「刚敲的字自己变回去了」。
          if (!pendingSaveRef.current) dirtyRef.current = false;
          notifyChange("planning", projectId);
          // 脏期间攒下的远端改动，落盘后补刷一次（不冲掉自己刚存的内容）。
          // 必须等整个 while 结束后再刷（见下方 done 标志），否则 reload 会把本轮
          // 还没写的第二笔改动一起冲掉。
          if (pendingReloadRef.current && !pendingSaveRef.current) {
            pendingReloadRef.current = false;
            void reload(true).catch(() => {});
          }
        } catch (e) {
          // 落盘失败不往上抛：调用方（flush）的语义是「尽力落盘」，转换用的内存树仍然有效。
          // 错误亮在窗内错误条上，用户能看到，下一次编辑会自动重试。
          setError(mindmapError(e));
        } finally {
          savingRef.current = null;
        }
      })();
      savingRef.current = task;
      await task;
    }
    // reload 只依赖 projectId，引用稳定；不列进依赖以保持 persist 引用恒定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  /** 把当前脑图写回作品资料（只写 mindmaps，不动其它资料） */
  const persist = useCallback(
    (next: MindMapItem[]) => {
      setMaps(next);
      dirtyRef.current = true;
      editRevRef.current += 1;
      // 记下「要存的那份」，flush 时直接拿它存 —— 不必再读一次 React state
      pendingSaveRef.current = next;
      window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => {
        void doSave();
      }, 800);
    },
    // doSave 只依赖 projectId，引用稳定；不列进依赖以保持 persist 引用恒定（见 patchCurrent 注释）
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [doSave],
  );

  // patchCurrent 会被导图实例的 data_change 回调长期持有，必须保持稳定引用（用 ref 读最新值），
  // 否则 reload 变化时会连带重建 persist / patchCurrent，闭包链容易读到旧状态。
  const patchCurrent = useCallback(
    (patch: Partial<MindMapItem>) => {
      const id = currentRef.current;
      if (!id) return;
      persist(mapsRef.current.map((m) => (m.id === id ? { ...m, ...patch, updatedAt: nowIso() } : m)));
    },
    // persist 只依赖 projectId，引用稳定；这里刻意不把它列进依赖，避免远端刷新链上的无谓重建
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  /**
   * 1.8.0：「转为…」前把 800ms 防抖的脑图落盘（R-6）。
   *
   * 为什么必须先落盘：转换读的是 `current.data`（内存树，patchCurrent 已同步），这一份一定是最新的；
   * 但如果脑图刚落盘失败或还压在防抖窗口里，转换结束后 `apply.ts` 会写一次 planning，
   * 与本窗的 `saveMindMaps` 就是**两次真实并发写**（`saveMerged` 有 generation 乐观锁，
   * 会撞上、靠退避重试硬扛）。先把自己这一笔写完，就只剩转换那一笔。
   *
   * 这里**不另写一份落盘逻辑**，只把 `doSave` 登记到模块级登记表：
   * 落盘只有 `doSave` 一条路径（防抖到点 / flush 都走它），才不会出现两份实现各自漂移。
   * 登记表的存在意义是让**组件外**也能 flush（模块导出的 `flushMindMapSave`），
   * 组件内则直接调同名模块函数 —— 语义完全一致。
   */
  useEffect(() => registerSaveFlusher(doSave), [doSave]);

  /** 1.8.0：点「转为…」→ 先落盘，再开确认页（无脑图时按钮已置灰，这里再兜一层） */
  const openConvert = useCallback(async () => {
    if (!currentRef.current) return;
    await flushMindMapSave();
    setConverting(currentRef.current);
  }, []);

  // 创建 / 重建导图实例
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !current) return;
    mindRef.current?.destroy();
    mindRef.current = null;

    const theme = themeByKey(current.theme);
    const mind = new MindMap({
      el,
      data: (current.data as MindNode) ?? newTree(current.name),
      layout: current.layout,
      theme: "default",
      themeConfig: canvasConfig(theme),
      rainbowLinesConfig: { open: Boolean(theme.rainbow), colorsList: RAINBOW_LINES },
      fit: true,
      // 库自带一个「快捷创建子节点」按钮（选中节点时画在节点右侧），位置与我们的「＋」完全重叠、
      // 会被盖住一半（用户 2026-12-07 截图反馈）。我们自己的一套已覆盖同级 / 下级 / 另一侧，
      // 所以关掉库这一个，只留一个按钮。
      isShowCreateChildBtnIcon: false,
      // 库默认只在「焦点在 body」时响应快捷键。节点处于文本编辑态时焦点在富文本编辑框里，
      // Enter / Tab 会被编辑框吞掉（用户实测「只能用 Tab」）。这里只放行编辑框里的 Enter / Tab：
      // Enter = 结束编辑并插入同级，Tab = 结束编辑并插入下级；其余按键一律不拦，避免打字、
      // 方向键被当成导图快捷键。Shift+Enter 仍由库识别为组合键，不会触发快捷键（保留换行）。
      customCheckEnableShortcut: (e: KeyboardEvent) => {
        const target = e.target as HTMLElement | null;
        if (!target) return false;
        if (target === document.body) return true;
        if (target.closest?.(".smm-richtext-node-edit-wrap, .smm-node-edit-wrap")) {
          return e.key === "Enter" || e.key === "Tab";
        }
        return false;
      },
      // 快捷键即将执行前：
      // 1) 节点处于文本编辑态时，库不会把新节点放进激活列表，原快捷键会空转
      //    （用户实测「只能用 Tab」）。这里改成按「正在编辑的节点」来插：
      //    Enter = 结束输入并插入同级，Tab = 结束输入并插入下级。
      // 2) 层级到上限就不让再插下级。
      beforeShortcutRun: (key: string, activeNodeList: any[]) => {
        const editing = mind.renderer?.textEdit?.getCurrentEditNode?.();
        if (editing && (key === "Enter" || key === "Tab")) {
          if (key === "Tab" && editing.layerIndex >= MAX_DEPTH - 1) {
            showToast(`层级上限 ${MAX_DEPTH} 层，不能再插下级主题`);
            return false; // 仍让库把编辑框收掉
          }
          if (key === "Enter" && editing.layerIndex === 0) return false; // 根节点没有同级，只结束输入
          mind.execCommand(key === "Enter" ? "INSERT_NODE" : "INSERT_CHILD_NODE", true, [editing], { text: "" });
          return true; // 已处理，别让库再跑一遍
        }
        if (key !== "Tab" || !activeNodeList?.length) return false;
        const uid = activeNodeList[0]?.getData?.("uid");
        const depth = depthOf(mind.getData() as MindNode, uid);
        if (depth >= MAX_DEPTH) {
          showToast(`层级上限 ${MAX_DEPTH} 层，不能再插下级主题`);
          return true;
        }
        return false;
      },
    });
    mindRef.current = mind;

    const onDataChange = () => {
      const data = mind.getData() as MindNode;
      // 1.8.0 D-4：超 20 字的节点把**完整原文**写进 `data._fullText`，画布仍显示前 20 字。
      // 原来这里只截断、不留原文 —— 于是 40 字的章名在「转为卷章」时只能拿到半个标题，
      // 而画布上看不出任何异常。现在截断与原文保存由 nodeText 一处统一处理（幂等）。
      const trimmed = applyFullTextToTree(data);
      if (trimmed > 0) {
        showToast(`节点文字上限 ${MAX_TEXT} 字，已截断（完整原文已保留，转换时使用原文）`);
        // setData 会重建渲染树，所以直接 return，等它触发的下一轮 data_change 再统计/落盘。
        // 这一轮已经改过 data（补了 _fullText），不 return 的话会用同一份数据存两次。
        mind.setData(data);
        return;
      }
      setNodeCount(countNodes(data));
      patchCurrent({ data });
    };
    const onScale = (s: number) => setScale(Math.round(s * 100));
    const onSearchInfo = (info: { currentIndex: number; total: number }) =>
      setFindInfo({ current: info.currentIndex + 1, total: info.total });
    // 右键菜单：节点上的右键被库 stopPropagation 掉了，必须订阅库事件
    const onNodeContext = (e: MouseEvent) => {
      e.preventDefault();
      setMenu({ x: e.clientX, y: e.clientY, hasNode: true });
    };
    const onCanvasContext = (e: MouseEvent) => {
      setMenu({ x: e.clientX, y: e.clientY, hasNode: false });
    };

    mind.on("data_change", onDataChange);
    mind.on("scale", onScale);
    mind.on("search_info_change", onSearchInfo);
    mind.on("node_contextmenu", onNodeContext);
    mind.on("contextmenu", onCanvasContext);
    setNodeCount(countNodes((current.data as MindNode) ?? newTree(current.name)));
    setScale(100);

    return () => {
      mind.off("data_change", onDataChange);
      mind.off("scale", onScale);
      mind.off("search_info_change", onSearchInfo);
      mind.off("node_contextmenu", onNodeContext);
      mind.off("contextmenu", onCanvasContext);
      mind.destroy();
      mindRef.current = null;
    };
    // 切换脑图 / 新建 / 远端刷新时才重建；其余改动走 patchCurrent
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id, remoteRev]);

  // 展开方式 / 主题切换不重建实例
  useEffect(() => {
    const mind = mindRef.current;
    if (!mind || !current) return;
    if (mind.getLayout() !== current.layout) mind.setLayout(current.layout);
  }, [current?.layout, current]);

  useEffect(() => {
    const mind = mindRef.current;
    if (!mind || !current) return;
    const theme = themeByKey(current.theme);
    mind.setThemeConfig(canvasConfig(theme));
    // 彩虹连线要用插件自己的 API（updateConfig 不会重绘线条）
    mind.rainbowLines?.updateRainLinesConfig({ open: Boolean(theme.rainbow), colorsList: RAINBOW_LINES });
  }, [current?.theme, current]);

  // Ctrl+F 查找替换
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setShowFind(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  function exec(name: string, ...args: unknown[]) {
    mindRef.current?.execCommand(name, ...args);
  }

  function activeDepth(): number {
    const mind = mindRef.current;
    const node = mind?.renderer?.activeNodeList?.[0];
    if (!node) return 0;
    return depthOf(mind.getData() as MindNode, node.getData?.("uid"));
  }

  function insertChild() {
    if (activeDepth() >= MAX_DEPTH) {
      showToast(`层级上限 ${MAX_DEPTH} 层，不能再插下级主题`);
      return;
    }
    exec("INSERT_CHILD_NODE");
  }

  async function copyAll() {
    const mind = mindRef.current;
    if (!mind) return;
    try {
      await navigator.clipboard.writeText(treeToText(mind.getData() as MindNode));
      showToast("已复制全文");
    } catch {
      showToast("复制失败，请手动选中复制");
    }
  }

  async function exportAs(type: "png" | "svg") {
    const mind = mindRef.current;
    if (!mind || !current) return;
    try {
      const dataUrl: string = await mind.doExport.export(type, false, current.name);
      const path = await save({
        defaultPath: `${current.name}.${type}`,
        filters: [{ name: type === "png" ? "PNG 图片" : "SVG 矢量图", extensions: [type] }],
      });
      if (!path) return;
      await invoke("save_export_file", { path, dataUrl });
      showToast(`已导出 ${type.toUpperCase()}`);
    } catch (e) {
      setError(mindmapError(e));
    }
  }

  /**
   * 1.8.0：从 XMind / FreeMind / OPML 文件导入一张脑图（P0-01 / §6.1）。
   *
   * 三条纪律：
   *  ① **先把本窗未落盘的改动写掉**（`flushMindMapSave`）。否则用户在画布上刚敲的节点
   *     还在 800ms 防抖里，导入落盘用的清单是「老的 + 新导入的」，刚敲的改动被静默撤掉
   *     （验收第 ⑩ 条 R-6 就是这一格）。这一步失败也不拦导入 —— 内存树仍在，导入后还能再存。
   *  ② 解析失败**不新增任何脑图项**（P0-20）：`importMindmap` 内部先解析后构造，
   *     这里只负责把错误原样展示。所以失败时列表、画布、清单都不动。
   *  ③ 导入只碰 `mindmaps`（`saveMindMaps`），`outline` / 角色 / 设定一个字不动（P0-05）。
   *
   * 防重复：文件选择器是系统弹窗，连点会叠开多个；`importingRef` 是同步闸门
   * （state 更新要等下一次渲染，连点时来不及生效），`importing` state 只管按钮置灰。
   */
  async function importFromFile() {
    if (importingRef.current) return;
    importingRef.current = true;
    setImporting(true);
    try {
      const picked = await open({
        multiple: false,
        directory: false,
        title: "导入脑图",
        filters: [{ name: "脑图文件", extensions: ["xmind", "mm", "opml"] }],
      });
      // 用户取消：静默返回，不弹任何提示（取消不是错误）
      if (typeof picked !== "string" || !picked) return;

      // 记住「导入前有哪些图」：解析期间的并发编辑要按这份集合判断谁是「老图」。
      // 用快照而不是解析完再读 mapsRef —— 那时里面可能已经含了导入结果。
      const beforeIds = new Set(mapsRef.current.map((m) => m.id));

      // 先把本窗的改动落盘，再导 —— 顺序反了会把刚敲的内容冲掉
      await flushMindMapSave();

      // 并发探测基准：解析期间每有一笔本地改动，`editRevRef` 就 +1。
      // 不能只看 `pendingSaveRef` 有没有值 —— 那笔改动的 800ms 防抖可能在解析中途就到点了，
      // `doSave` 会把 `pendingSaveRef` 取走并写盘，于是「防抖已落盘」看起来像「没有并发改动」。
      const revBefore = editRevRef.current;

      const outcome = await importMindmap(projectId, picked);

      // ⚠️ 解析期间用户还能在画布上继续编辑（系统文件选择器已经关掉了，画布是活的），
      // 而 `persist` 拿的是 `mapsRef.current`（**导入前**的清单）。若放任它落盘，
      // 就会把刚写进盘的「新导入脑图」抹掉 —— 列表里凭空少一张图，用户的操作完全无辜。
      // 有并发改动时：把 `mapsRef.current`（最新一份本地清单）合并进导入结果并立刻重写盘。
      const concurrent = editRevRef.current !== revBefore;
      const pending = concurrent ? mapsRef.current : null;
      const merged = pending ? mergeConcurrentEdits(outcome.maps, pending, beforeIds) : outcome.maps;

      setCurrentId(outcome.item.id);
      if (pending) {
        // 重新排队并**立即写掉**：盘上现在是「导入结果 + 并发前那版」，还差这几笔。
        // 不立刻写的话，用户在这 800ms 里关窗就丢了（关窗只是隐藏，但重新打开会 reload 盘上那份）。
        persist(merged);
        await doSave();
      } else {
        // 没有并发改动 → 导入时那一次 `saveMindMaps` 已经把 outcome.maps 完整写进盘了，
        // 不要再排一次写（那会是一次多余的 generation 抢占）。
        setMaps(outcome.maps);
        pendingSaveRef.current = null;
      }
      notifyChange("planning", projectId);

      // 多条提示合并成一句：连弹四次只会剩最后一条，前三条用户在视觉上根本不存在。
      // 提示里有需要读的内容（画布数 / 超长节点数），所以给更长停留时间。
      const notices = importNotices(outcome);
      if (notices.length > 0) {
        showToast(`已导入「${outcome.item.name}」；${notices.join("；")}`, 6000);
      } else {
        showToast(`已导入「${outcome.item.name}」`);
      }
    } catch (e) {
      // 解析失败：文案按 PRD 逐字展示（「无法解析该文件，可能已损坏或不是有效的…」）
      setError(mindmapError(e));
    } finally {
      importingRef.current = false;
      setImporting(false);
    }
  }

  function createMap() {
    const name = newName.trim() || `脑图 ${maps.length + 1}`;
    const item: MindMapItem = {
      id: crypto.randomUUID(),
      name,
      layout: newLayout,
      theme: "default",
      data: newTree(name),
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    persist([...maps, item]);
    setCurrentId(item.id);
    setCreating(false);
    setNewName("");
  }

  function renameMap(id: string) {
    const name = renameText.trim();
    setRenaming(null);
    if (!name) return;
    persist(maps.map((m) => (m.id === id ? { ...m, name, updatedAt: nowIso() } : m)));
  }

  /** 真正执行删除（确认后调用）。 */
  function removeMap(id: string) {
    const next = maps.filter((m) => m.id !== id);
    persist(next);
    if (currentId === id) setCurrentId(next[0]?.id ?? null);
  }

  function deleteMap(id: string) {
    const target = maps.find((m) => m.id === id);
    if (!target) return;
    let nodes = 0;
    walk(target.data as MindNode, 1, () => {
      nodes += 1;
    });
    ask({
      title: "删除脑图",
      message: (
        <>
          确定删除脑图「{target.name}」？删除后无法恢复。
          <span className="tw-confirm-sub">这张脑图共 {nodes} 个节点；章节正文与大纲不受影响。</span>
        </>
      ),
      confirmText: "删除",
      onConfirm: () => removeMap(id),
    });
  }

  function runSearch() {
    mindRef.current?.search?.search(findText);
  }

  function closeFind() {
    mindRef.current?.search?.endSearch();
    setShowFind(false);
    setFindInfo({ current: 0, total: 0 });
  }

  if (!loadedRef.current) {
    // 加载中也得有拖拽条：无边框窗口没有系统标题栏可抓
    return (
      <div className={windowRootClass("mm-window", maximized)}>
        <div className="mm-strip" data-tauri-drag-region>
          <span className="mm-strip-title" data-tauri-drag-region>
            TaleWeaver · 脑图
          </span>
          <span className="mm-strip-gap" data-tauri-drag-region />
          <button
            className="mm-strip-close"
            title="收起窗口（关闭只是隐藏）"
            onClick={() => void hideCurrentWindow()}
          >
            ✕
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={windowRootClass("mm-window", maximized)} onClick={() => setMenu(null)}>
      {/* 1.4.0 #9：系统标题栏已去掉。脑图窗是左右分栏、没有通栏标题条，
          所以在最上方补一条细拖拽条（可拖窗 / 双击最大化），下面保持原有布局。
          照蓝本不放三键：关闭走「收起窗口」（= 隐藏，不销毁）。
          1.7.0 #15：曾把收起按钮从右侧工具条移到本条最左端；
          1.7.4 按用户要求改回最右端（右上角），与系统窗关闭键同侧。 */}
      <div className="mm-strip" data-tauri-drag-region>
        <span className="mm-strip-title" data-tauri-drag-region>
          TaleWeaver · 脑图{current?.name ? ` · ${current.name}` : ""}
        </span>
        <span className="mm-strip-gap" data-tauri-drag-region />
        <button
          className="mm-strip-close"
          title="收起窗口（关闭只是隐藏）"
          onClick={() => void hideCurrentWindow()}
        >
          ✕
        </button>
      </div>
      <div className="mm-cols">
      {/* 左侧：脑图清单 */}
      <aside className="mm-side">
        <div className="mm-side-head">
          <span className="mm-side-title">脑图</span>
          <button className="mm-mini" title="新建脑图" onClick={() => setCreating(true)}>
            ＋
          </button>
        </div>
        {creating && (
          <div className="mm-create">
            <input
              className="mm-input"
              placeholder="脑图名称"
              value={newName}
              autoFocus
              maxLength={30}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") createMap();
                if (e.key === "Escape") setCreating(false);
              }}
            />
            <select className="mm-select" value={newLayout} onChange={(e) => setNewLayout(e.target.value)}>
              {LAYOUTS.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </select>
            <div className="mm-create-ops">
              <button className="mm-mini" onClick={createMap}>
                创建
              </button>
              <button className="mm-mini" onClick={() => setCreating(false)}>
                取消
              </button>
            </div>
          </div>
        )}
        <div className="mm-list">
          {maps.length === 0 && <div className="mm-empty">还没有脑图，点左侧「脑图」旁的「＋」新建</div>}
          {maps.map((m) => (
            <div
              key={m.id}
              className={`mm-item ${m.id === currentId ? "active" : ""}`}
              onClick={() => setCurrentId(m.id)}
            >
              {renaming === m.id ? (
                <input
                  className="mm-input"
                  value={renameText}
                  autoFocus
                  maxLength={30}
                  onChange={(e) => setRenameText(e.target.value)}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") renameMap(m.id);
                    if (e.key === "Escape") setRenaming(null);
                  }}
                  onBlur={() => renameMap(m.id)}
                />
              ) : (
                <>
                  {/* 1.8.0：导入来的脑图在名字上带一个来源标记，鼠标悬停能看到原文件名与导入时间。
                      手建脑图没有 `source`，这里整块不渲染 —— 不给它编一个「手动创建」的假来源。 */}
                  <span
                    className="mm-item-name"
                    title={
                      m.source
                        ? `${m.name} · 导入自「${m.source.name}」 ${new Date(m.source.importedAt).toLocaleString("zh-CN")}`
                        : m.name
                    }
                  >
                    {m.name}
                    {m.source && (
                      <span className="mm-item-badge mm-item-source" title="从外部文件导入">
                        导入
                      </span>
                    )}
                    {/* 1.8.0：转过一次就打标（纯标记，不影响任何写入逻辑；再转一次仍允许） */}
                    {m.convertedAt && (
                      <span className="mm-item-badge" title={`已转换 · ${new Date(m.convertedAt).toLocaleString("zh-CN")}`}>
                        已转换
                      </span>
                    )}
                  </span>
                  <span className="mm-item-ops" onClick={(e) => e.stopPropagation()}>
                    <button
                      className="mm-mini"
                      title="重命名"
                      onClick={() => {
                        setRenaming(m.id);
                        setRenameText(m.name);
                      }}
                    >
                      ✎
                    </button>
                    <button className="mm-mini" title="删除" onClick={() => deleteMap(m.id)}>
                      ×
                    </button>
                  </span>
                </>
              )}
            </div>
          ))}
        </div>
      </aside>

      {/* 右侧：画布 */}
      <section className="mm-main">
        <div className="mm-head">
          <span className="mm-title">{current?.name ?? "脑图"}</span>
          <span className="mm-sub">{projectTitle}</span>
          <span className="mm-spacer" />
          <label className="mm-field">
            展开
            <select
              className="mm-select"
              value={current?.layout ?? LAYOUTS[0].value}
              disabled={!current}
              onChange={(e) => patchCurrent({ layout: e.target.value })}
            >
              {LAYOUTS.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
          <label className="mm-field">
            主题
            <select
              className="mm-select"
              value={current?.theme ?? "default"}
              disabled={!current}
              onChange={(e) => patchCurrent({ theme: e.target.value })}
            >
              {MINDMAP_THEMES.map((t) => (
                <option key={t.key} value={t.key}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
          <div className="mm-zoom">
            <button className="mm-mini" title="适应窗口" onClick={() => mindRef.current?.view?.fit()}>
              ⤢
            </button>
            <button className="mm-mini" title="缩小" onClick={() => mindRef.current?.view?.narrow()}>
              －
            </button>
            <span className="mm-zoom-value">{scale}%</span>
            <button className="mm-mini" title="放大" onClick={() => mindRef.current?.view?.enlarge()}>
              ＋
            </button>
          </div>
          <button className="mm-mini" title="查找替换（Ctrl+F）" onClick={() => setShowFind((v) => !v)}>
            🔍
          </button>
          <button className="mm-mini" title="快捷键" onClick={() => setShowShortcuts((v) => !v)}>
            ？
          </button>
          {/* 1.8.0：从 XMind / FreeMind / OPML 导入一张新脑图（P0-01）。
              放在导出按钮之前：导入是「拿进来」，导出是「拿出去」，视觉上与同组的数据出入口放一起。
              导入期间置灰：文件选择器是系统弹窗，连点会叠开多个（真正闸门是 importingRef）。 */}
          <button
            className="mm-mini"
            title="从 XMind / FreeMind / OPML 文件导入"
            disabled={importing}
            onClick={() => void importFromFile()}
          >
            {importing ? "导入中…" : "导入"}
          </button>
          {/* 1.8.0：转为大纲 / 角色 / 设定。手建脑图同样可用（P0-07），无脑图置灰。
              先 flushMindMapSave 再开浮层，避免与转换的落盘并发。 */}
          <button
            className="mm-mini mm-convert-btn"
            title={current ? "把这张脑图转为大纲 / 角色 / 设定" : "先选中或新建一张脑图"}
            disabled={!current}
            onClick={() => void openConvert()}
          >
            转为…
          </button>
          <button className="mm-mini" title="导出 PNG" disabled={!current} onClick={() => void exportAs("png")}>
            PNG
          </button>
          <button className="mm-mini" title="导出 SVG" disabled={!current} onClick={() => void exportAs("svg")}>
            SVG
          </button>
        </div>

        <div className="mm-tip">
          脑图是构思工具，与章节结构无关：在这里增删节点不会新建或删除章节。
          {nodeCount > NODE_WARN && <span className="mm-warn">　节点较多（{nodeCount} 个），可能卡顿</span>}
        </div>

        {showFind && (
          <div className="mm-find">
            <input
              className="mm-input"
              placeholder="查找"
              value={findText}
              autoFocus
              onChange={(e) => setFindText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") runSearch();
                if (e.key === "Escape") closeFind();
              }}
            />
            <button className="mm-mini" onClick={runSearch}>
              查找
            </button>
            <span className="mm-find-count">
              {findInfo.total > 0 ? `${findInfo.current}/${findInfo.total}` : "0/0"}
            </span>
            <input
              className="mm-input"
              placeholder="替换为"
              value={replaceText}
              onChange={(e) => setReplaceText(e.target.value)}
            />
            <button className="mm-mini" onClick={() => mindRef.current?.search?.replace(replaceText, true)}>
              替换
            </button>
            <button className="mm-mini" onClick={() => mindRef.current?.search?.replaceAll(replaceText)}>
              全部替换
            </button>
            <button className="mm-mini" onClick={closeFind}>
              关闭
            </button>
          </div>
        )}

        <div className="mm-canvas" ref={containerRef} />

        {showShortcuts && (
          <div className="mm-shortcuts">
            <div className="mm-shortcuts-title">快捷键</div>
            <div>插入下级主题　Tab</div>
            <div>插入同级主题　Enter</div>
            <div>撤销　Ctrl+Z</div>
            <div>重做　Ctrl+Y / Shift+Ctrl+Z</div>
            <div>移动选框　↑ ↓ ← →</div>
            <div>编辑选框　Space / F2</div>
            <div>查找替换　Ctrl+F</div>
            <div>删除　Del / Backspace</div>
            <div className="mm-shortcuts-note">
              悬停或选中节点时会浮出「＋」：右侧＝下级主题，下方＝同级主题（时间轴 / 鱼骨布局的第一层两者互换）。
              正在输入文字时，Enter 结束输入并插入同级，Tab 结束输入并插入下级。
            </div>
          </div>
        )}

        {menu && (
          <div className="mm-menu" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
            <button disabled={!menu.hasNode} onClick={insertChild}>
              插入下级主题
            </button>
            <button disabled={!menu.hasNode} onClick={() => exec("INSERT_NODE")}>
              插入同级主题
            </button>
            <button disabled={!menu.hasNode} onClick={() => exec("INSERT_PARENT_NODE")}>
              插入上级主题
            </button>
            <div className="mm-menu-sep" />
            <button disabled={!menu.hasNode} onClick={() => exec("CUT_NODE")}>
              剪切
            </button>
            <button disabled={!menu.hasNode} onClick={() => mindRef.current?.renderer?.copy()}>
              复制
            </button>
            <button disabled={!menu.hasNode} onClick={() => exec("PASTE_NODE")}>
              粘贴
            </button>
            <button
              disabled={!menu.hasNode}
              onClick={() => {
                const mind = mindRef.current;
                const active = mind?.renderer?.activeNodeList?.[0];
                const kids = (active?.children ?? []) as unknown[];
                if (kids.length === 0) {
                  setMenu(null);
                  exec("REMOVE_NODE");
                  return;
                }
                // 1.5.0 C2：有下级时先确认。先把菜单收掉，避免确认框关掉后菜单还悬着；
                // 选中态不受影响，exec 仍作用在同一节点上。
                setMenu(null);
                ask({
                  title: "删除节点",
                  message: (
                    <>
                      该节点还有 {kids.length} 个直接下级，确定一并删除？
                      <span className="tw-confirm-sub">删除后可用 Ctrl+Z 撤销；章节正文不受影响。</span>
                    </>
                  ),
                  confirmText: "一并删除",
                  onConfirm: () => exec("REMOVE_NODE"),
                });
              }}
            >
              删除
            </button>
            <div className="mm-menu-sep" />
            <button onClick={() => exec("BACK")}>撤销</button>
            <button onClick={() => exec("FORWARD")}>重做</button>
            <button onClick={() => exec("EXPAND_ALL")}>全部展开</button>
            <button onClick={() => exec("UNEXPAND_ALL")}>全部收起</button>
            <div className="mm-menu-sep" />
            <button onClick={() => void copyAll()}>复制全文</button>
          </div>
        )}

        {error && (
          <div className="save-alert">
            <span>{error}</span>
            <button className="save-alert-link" onClick={() => setError(null)}>
              知道了
            </button>
          </div>
        )}
        {toast && <div className="toast">{toast}</div>}
        {dialog}
      </section>
      </div>

      {/* 1.8.0 转换确认页 / 结果页：窗内浮层。
          刻意盖住侧栏 + 画布但**不盖顶部 30px 拖拽条**（那是本窗唯一的拖窗手段）。
          `.mm-window` 本身是 position: relative，所以这里的 absolute 是相对窗口根元素定位，
          不受任何内部滚动容器影响；`inset: 30px 0 0` 正好让出顶部拖拽条。
          z-index 900 < .tw-modal-mask（1100），所以里面的确认弹窗 / D-1 弹窗仍稳稳盖在它上面。
          注意这里**不放进 .mm-main**：放进 section 后会被 .mm-canvas 的层级与溢出影响，
          而且浮层要同时盖住左侧脑图清单，挂在窗口根下才是它该有的语义。 */}
      {converting &&
        (() => {
          const target = maps.find((m) => m.id === converting) ?? null;
          if (!target) return null;
          return (
            <div className="mm-convert-layer">
              <MindMapConvertDialog
                projectId={projectId}
                mindmap={target}
                onClose={() => setConverting(null)}
                onConverted={() => {
                  // 打「已转换」标 + 记住时间。persist 自己会防抖落盘并广播，
                  // 不需要在这里另调 saveMindMaps（会与转换刚写的 planning 抢 generation）。
                  persist(
                    mapsRef.current.map((m) =>
                      m.id === target.id ? { ...m, convertedAt: nowIso() } : m,
                    ),
                  );
                }}
              />
            </div>
          );
        })()}

      {/* 1.8.2 P2#8：脑图窗也是无边框窗，系统缩放带只有约 2px —— 同样铺一圈 6px 热区。
          放在最后（z-index 最高），最大化时不渲染。 */}
      {!maximized && <ResizeFrame />}
    </div>
  );
}
