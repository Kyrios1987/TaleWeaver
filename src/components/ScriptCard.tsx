// 剧本卡片（影视 / 舞台 / 短剧）—— 一场一卡，卡内分条目（用户 2026-12-06 定）
//
// 卡片上半 = 结构字段（影视：内外景 / 地点 / 时间 / 拍摄备注；舞台：布景 / 道具 / 灯光 / 音乐 / 音效；
//           短剧：冲突 / 反转 / 情绪节点 / 集尾悬念）
// 卡片下半 = 条目列表（动作 / 对白 / 画外音 / 旁白 / 转场 / 提示 …），可增删、可拖拽 / ↑↓ 排序
//
// 1.5.0：条目正文与小说正文对等 —— 六类标记 + 右键菜单 + 自动高亮 + 查找替换。
// 性能红线（架构师约定）：**一卡一份 EditorMenu、一卡一个 automark 定时器、一卡一份 targets**。
// 「首次出现」的作用域 = 整张卡（跨条目共享 seen），这是与小说唯一有意的口径差异。

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Editor as EditorInstance } from "@tiptap/react";
import {
  metaFields,
  itemKinds,
  castList,
  runsKey,
  type ItemKind,
  type ScriptCardData,
  type ScriptItem,
  type ScriptKind,
} from "../scriptcard";
import {
  AUTO_MARK_MAX_CHARS,
  AUTO_MARK_MAX_TARGETS,
  addExclusion,
  collectTargets,
  loadExclusions,
  refreshAutoMarks,
  type AutoMarkExclusion,
} from "../automark";
import { subscribeWritingSettings } from "../writingSettings";
import { formatEditor } from "../editorTools";
import { findMatchesInEditor, type SearchOptions } from "../search";
import type { CastCharacter, CastSetting } from "../roster";
import ItemEditor, { runsOfEditor, type ItemEditorHandle } from "./ItemEditor";
import EditorMenu, { type ForeshadowOption } from "./EditorMenu";
import ScriptFindReplace from "./ScriptFindReplace";
import { useConfirm } from "./panels/PanelKit";

/** 与小说同值：比自动保存 400ms 略短，保证「停手即高亮」 */
const AUTO_MARK_DEBOUNCE_MS = 350;

interface Props {
  kind: ScriptKind;
  card: ScriptCardData;
  onChange: (next: ScriptCardData) => void;
  /** 自动标记名单（Writer 的 castCharacters / castSettings） */
  characters: CastCharacter[];
  settings: CastSetting[];
  /** 「本处不再自动标」排除名单的归属（按章持久化，与小说同口径） */
  excludeScope?: { projectId: string; documentId: string | null };
  onNewCharacter?: (name: string) => string;
  onNewSetting?: (name: string) => string;
  onAddInspiration?: (text: string) => void;
  /** 1.8.5：选段投给 AI 助手 */
  onAskAi?: (text: string) => void;
  foreshadows?: ForeshadowOption[];
  onRecoverForeshadow?: (
    id: string,
    documentId: string,
    recoveredText: string,
    range: { from: number; to: number },
  ) => void;
  /** 顶栏「查找」开关（由 Writer 持有，剧本与小说共用同一个快捷键） */
  showFind?: boolean;
  onCloseFind?: () => void;
  /** 轻提示（排版结果等）；不传则静默 */
  onNotice?: (text: string) => void;
}

/** 供 Writer 顶栏 / 定位 / 伏笔回收使用的句柄（1.5.0 A9 真修） */
export interface ScriptCardHandle {
  /** 当前焦点条目（无焦点时为最后交互过的一条；都没有则 null） */
  activeEditor(): EditorInstance | null;
  activeItemId(): string | null;
  /** 按显示顺序的全部存活实例 */
  allEditors(): { id: string; editor: EditorInstance }[];
  /** 聚焦并选中某条的指定区间 */
  locate(itemId: string, from: number, to: number): boolean;
  /** 对当前焦点条目一键排版，返回清理处数 */
  formatActive(): number;
  /** 对整场全部条目一键排版，返回清理处数（R2：顶栏 = 整场） */
  formatAll(): number;
  /**
   * 把各条目实例的当前内容汇总回卡片（并触发一次保存排程）。
   * Writer 在「直接改了实例、随后要立刻 flushSave」的路径上调用（伏笔回收）。
   */
  syncFromEditors(): void;
}

function newId(): string {
  return `i${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

const ScriptCard = forwardRef<ScriptCardHandle, Props>(function ScriptCard(
  {
    kind,
    card,
    onChange,
    characters,
    settings,
    excludeScope,
    onNewCharacter,
    onNewSetting,
    onAddInspiration,
  onAskAi,
    foreshadows,
    onRecoverForeshadow,
    showFind = false,
    onCloseFind,
    onNotice,
  },
  ref,
) {
  const fields = metaFields(kind);
  const kinds = itemKinds(kind);
  const cast = castList(card);
  // 1.5.0 C1：删除条目前二次确认
  const { ask, dialog } = useConfirm();
  // 1.5.0 C11：条目拖拽排序（只有手柄可拖，落点 = 插到目标条目前）
  const [dragItem, setDragItem] = useState<string | null>(null);
  const [dropItem, setDropItem] = useState<string | null>(null);
  const [dropTail, setDropTail] = useState(false);

  // ===== 实例注册表（一卡一份）=====
  const handlesRef = useRef<Map<string, ItemEditorHandle>>(new Map());
  /** 最后交互过的条目：顶栏按钮点击时焦点已离开编辑器，靠它兜住「当前条目」语义 */
  const activeItemRef = useRef<string | null>(null);
  const [activeItemId, setActiveItemId] = useState<string | null>(null);
  /** 实例就绪计数：驱动「条目渲染完成」后的首次重标与菜单挂载 */
  const [readyTick, setReadyTick] = useState(0);
  /** 当前登记的实例数：ref 回调的 setState 在布局阶段会被推迟一帧，
   *  用它保证「最后一条注册完」这一帧就能挂出右键菜单（首次右键必弹） */
  const registeredRef = useRef(0);

  // ===== 右键菜单（一卡一份）=====
  const [menuItemId, setMenuItemId] = useState<string | null>(null);
  const [openRequest, setOpenRequest] = useState<{
    x: number;
    y: number;
    seq: number;
    selection: { from: number; to: number; text: string };
  } | null>(null);
  const menuSeq = useRef(0);

  // ===== 自动标记调度（一卡一个定时器 / 一份 targets / 一份 seen）=====
  const cardRef = useRef(card);
  cardRef.current = card;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [writingRev, setWritingRev] = useState(0);
  useEffect(() => subscribeWritingSettings(() => setWritingRev((n) => n + 1)), []);

  const targets = useMemo(
    () => collectTargets(characters, settings),
    // writingRev 变化时名单里的开关 / 呈现也要重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [characters, settings, writingRev],
  );
  const targetsRef = useRef(targets);
  targetsRef.current = targets;

  const exclusionsRef = useRef<AutoMarkExclusion[]>([]);
  const scopeProject = excludeScope?.projectId;
  const scopeDoc = excludeScope?.documentId ?? null;
  useEffect(() => {
    exclusionsRef.current = loadExclusions(scopeProject, scopeDoc);
  }, [scopeProject, scopeDoc]);

  /** 按显示顺序取全部存活实例 */
  const allEditors = useCallback((): { id: string; editor: EditorInstance }[] => {
    const list: { id: string; editor: EditorInstance }[] = [];
    for (const item of cardRef.current.items) {
      const ed = handlesRef.current.get(item.id)?.editor;
      if (ed && !ed.isDestroyed) list.push({ id: item.id, editor: ed });
    }
    return list;
  }, []);

  /**
   * 整卡重标（架构师 §2.2.3）。
   *
   * · targets 一卡一份，seen 一卡一份 → 「首次出现」作用域 = 整场；
   * · 护栏按**卡片 Σ doc.size** 判，不逐条判（逐条判永远触发不了）；
   * · refreshAutoMarks 无增删时不 dispatch，不会引起 N 次重渲染；
   * · 末尾显式汇总落盘（R1-a 所见即所存）：不依赖 automark 的 tr 是否触发
   *   onUpdate，两条路径都成立；空推由 Writer 的底稿判等抑制。
   *
   * @param fromRoster true = 名单 / 设置 / 挂载 / 排序变化（可越护栏重标一次）
   */
  const runCardAutoMark = useCallback(
    (fromRoster: boolean) => {
      const editors = allEditors();
      if (editors.length === 0) return;
      const names = targetsRef.current;
      if (!fromRoster && names.length > AUTO_MARK_MAX_TARGETS) return;
      if (!fromRoster) {
        let total = 0;
        for (const { editor } of editors) {
          try {
            total += editor.state.doc.content.size;
          } catch {
            // 结构异常保守退化：本轮不重扫，名单变化时仍会重标一次
            return;
          }
        }
        if (total > AUTO_MARK_MAX_CHARS) return;
      }
      const seen = new Set<string>();
      let touched = false;
      for (const { editor } of editors) {
        try {
          const before = editor.state.doc;
          refreshAutoMarks(editor, names, { seen, exclusions: exclusionsRef.current });
          if (editor.state.doc !== before) touched = true;
        } catch {
          /* 单条失败不影响其余条目 */
        }
      }
      // 无增删就不汇总（refreshAutoMarks 本身也不 dispatch）：避免打开场次即空推保存
      if (!touched) return;
      // 汇总落盘：只把「自动标记真的变了」的条目写回，一次 onChange = 一次整卡写入。
      // **文字不一致时一律跳过**：那是用户正在输入 / 输入法合成中的内容，
      // 由 ItemEditor 自己的 onChange 负责，这里写回会把用户刚打的字盖掉。
      const current = cardRef.current;
      let changed = false;
      const items = current.items.map((item) => {
        const ed = handlesRef.current.get(item.id)?.editor;
        if (!ed || ed.isDestroyed) return item;
        const next = runsOfEditor(ed);
        if (next.text !== item.text) return item;
        if (runsKey(next.runs) === runsKey(item.runs)) return item;
        changed = true;
        return { ...item, runs: next.runs };
      });
      if (changed) onChangeRef.current({ ...current, items });
    },
    [allEditors],
  );

  const runRef = useRef(runCardAutoMark);
  runRef.current = runCardAutoMark;


  // 名单 / 设置变化：立即整卡重标
  useEffect(() => {
    runRef.current(true);
  }, [targets, writingRev]);

  // 条目集合 / 顺序变化（挂载、切场、增删、拖拽排序）：等实例注册完成后整卡重标一次
  const orderKey = card.items.map((i) => i.id).join("|");
  useEffect(() => {
    const t = setTimeout(() => runRef.current(true), 0);
    return () => clearTimeout(t);
    // 只在「条目集合 / 顺序」变化时跑：readyTick 每次注册都会变，
    // 挂进依赖会让用户每敲一个字都触发一次整卡重标（绕过 350ms 防抖）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderKey]);

  // 首次挂载兜底：条目实例可能晚于上面那个 0ms 定时器才注册好（useEditor 异步建实例），
  // 300ms 后再整卡重标一次，保证「打开一场戏立刻看到自动高亮」。
  useEffect(() => {
    const t = setTimeout(() => runRef.current(true), 300);
    return () => clearTimeout(t);
  }, []);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  /** 用户编辑 / 打标记后的防抖重标（一卡一个定时器） */
  const scheduleAutoMark = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      runRef.current(false);
    }, AUTO_MARK_DEBOUNCE_MS);
  }, []);

  // ===== 卡片数据改动 =====

  function setMeta(key: string, value: string) {
    onChange({ ...card, meta: { ...card.meta, [key]: value } });
  }

  function setItem(id: string, patch: Partial<ScriptItem>) {
    onChange({
      ...card,
      items: card.items.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    });
  }

  function addItem(afterId?: string) {
    const fresh: ScriptItem = {
      id: newId(),
      kind: "action",
      who: "",
      text: "",
      runs: [{ text: "" }],
    };
    if (!afterId) {
      onChange({ ...card, items: [...card.items, fresh] });
      return;
    }
    const at = card.items.findIndex((i) => i.id === afterId);
    const next = [...card.items];
    next.splice(at + 1, 0, fresh);
    onChange({ ...card, items: next });
  }

  function removeItem(id: string) {
    const at = card.items.findIndex((i) => i.id === id);
    if (at < 0) return;
    const item = card.items[at];
    const label = kinds.find((k) => k.key === item.kind)?.label ?? "条目";
    const body = (item.text ?? "").trim();
    const preview = body.length > 40 ? `${body.slice(0, 40)}…` : body;
    ask({
      title: "删除条目",
      message: (
        <>
          确定删除第 {at + 1} 条（{label}）？删除后无法恢复。
          {preview && <span className="tw-confirm-sub">{preview}</span>}
        </>
      ),
      onConfirm: () => {
        handlesRef.current.delete(id);
        if (menuItemId === id) setMenuItemId(null);
        if (activeItemRef.current === id) activeItemRef.current = null;
        onChange({ ...card, items: card.items.filter((i) => i.id !== id) });
      },
    });
  }

  /** 统一落位：把 fromId 插到 beforeId 之前；beforeId = null 表示追加到末尾 */
  function moveTo(fromId: string, beforeId: string | null) {
    if (!fromId || fromId === beforeId) return;
    const from = card.items.findIndex((i) => i.id === fromId);
    if (from < 0) return;
    const next = [...card.items];
    const [picked] = next.splice(from, 1);
    const to = beforeId ? next.findIndex((i) => i.id === beforeId) : -1;
    next.splice(to < 0 ? next.length : to, 0, picked);
    onChange({ ...card, items: next });
    // 顺序变了 → 「首次出现」可能换条目，必须整卡重标一次（orderKey effect 也会兜一次）
    runRef.current(true);
  }

  function move(id: string, delta: number) {
    const at = card.items.findIndex((i) => i.id === id);
    const to = at + delta;
    if (at < 0 || to < 0 || to >= card.items.length) return;
    const beforeId = delta < 0 ? card.items[to].id : (card.items[to + 1]?.id ?? null);
    moveTo(id, beforeId);
  }

  // ===== 焦点 / 右键上报 =====

  const focusItem = useCallback((id: string) => {
    activeItemRef.current = id;
    setActiveItemId((prev) => (prev === id ? prev : id));
  }, []);

  const openMenuFor = useCallback(
    (id: string, point: { x: number; y: number; selection: { from: number; to: number; text: string } }) => {
      focusItem(id);
      menuSeq.current += 1;
      setMenuItemId(id);
      // 选区快照随请求一起传：菜单的初始化 effect 在下一帧才跑，那时 PM 选区已被收回
      setOpenRequest({ x: point.x, y: point.y, seq: menuSeq.current, selection: point.selection });
    },
    [focusItem],
  );

  const onMarksCleared = useCallback(
    (entries: AutoMarkExclusion[]) => {
      exclusionsRef.current = [...exclusionsRef.current, ...entries].slice(-500);
      for (const e of entries) addExclusion(scopeProject, scopeDoc, e);
      // 排除名单已更新：立刻重标一次，让「清除」当场生效（不等 350ms）
      runRef.current(true);
    },
    [scopeProject, scopeDoc],
  );

  // ===== 句柄 =====

  const activeEditor = useCallback((): EditorInstance | null => {
    const id = activeItemRef.current;
    const byId = id ? handlesRef.current.get(id)?.editor : null;
    if (byId && !byId.isDestroyed) return byId;
    return allEditors()[0]?.editor ?? null;
  }, [allEditors]);

  const formatActive = useCallback((): number => {
    const ed = activeEditor();
    if (!ed) return 0;
    const n = formatEditor(ed);
    scheduleAutoMark();
    return n;
  }, [activeEditor, scheduleAutoMark]);

  const formatAll = useCallback((): number => {
    let n = 0;
    for (const { editor } of allEditors()) {
      try {
        n += formatEditor(editor);
      } catch {
        /* 单条失败不影响其余 */
      }
    }
    scheduleAutoMark();
    return n;
  }, [allEditors, scheduleAutoMark]);

  /**
   * 汇总各实例当前内容 → 一次整卡 onChange。
   * 用于「外部直接改了 PM（伏笔回收）后必须立刻落盘」的路径：
   * automark 的 350ms 汇总来不及，flushSave 会读到旧稿。
   */
  const syncFromEditors = useCallback(() => {
    const current = cardRef.current;
    let changed = false;
    const items = current.items.map((item) => {
      const ed = handlesRef.current.get(item.id)?.editor;
      if (!ed || ed.isDestroyed) return item;
      const next = runsOfEditor(ed);
      if (runsKey(next.runs) === runsKey(item.runs) && next.text === item.text) return item;
      changed = true;
      return { ...item, runs: next.runs, text: next.text };
    });
    if (changed) onChangeRef.current({ ...current, items });
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      activeEditor,
      activeItemId: () => activeItemRef.current,
      allEditors,
      locate: (itemId: string, from: number, to: number) => {
        const ed = handlesRef.current.get(itemId)?.editor;
        if (!ed || ed.isDestroyed) return false;
        try {
          ed.chain().focus().setTextSelection({ from, to }).scrollIntoView().run();
          focusItem(itemId);
          return true;
        } catch {
          return false;
        }
      },
      formatActive,
      formatAll,
      syncFromEditors,
    }),
    [activeEditor, allEditors, focusItem, formatActive, formatAll, syncFromEditors],
  );

  // ===== 渲染 =====

  // readyTick / registeredRef 参与读取：保证实例注册完成后这一帧就能拿到 editor
  void readyTick;
  void registeredRef.current;
  const menuEditor = menuItemId ? (handlesRef.current.get(menuItemId)?.editor ?? null) : null;
  const findEntries = showFind ? allEditors() : [];

  /**
   * ItemEditor 的 ref 回调（**每条一个稳定函数**）。
   *
   * 两个必须同时成立的条件，少一个就死循环（React #185 Maximum update depth）：
   * 1. 回调身份必须稳定：内联箭头每次渲染都是新函数，React 会先传 null 再重挂，
   *    于是「渲染 → ref 重挂 → setState → 渲染」自激；
   * 2. 只有登记内容真的变了才 setState：同一实例重复挂载必须静默返回。
   */
  const refCallbacksRef = useRef<Map<string, (handle: ItemEditorHandle | null) => void>>(new Map());
  const registerHandle = useCallback((id: string): ((handle: ItemEditorHandle | null) => void) => {
    const cached = refCallbacksRef.current.get(id);
    if (cached) return cached;
    const cb = (handle: ItemEditorHandle | null) => {
      const prev = handlesRef.current.get(id) ?? null;
      if (handle) handlesRef.current.set(id, handle);
      else handlesRef.current.delete(id);
      registeredRef.current = handlesRef.current.size;
      const next = handlesRef.current.get(id) ?? null;
      if (prev === next) return;
      setReadyTick((n) => n + 1);
    };
    refCallbacksRef.current.set(id, cb);
    return cb;
  }, []);

  // 条目删除后回收缓存的回调，避免长会话里无限增长
  useEffect(() => {
    const alive = new Set(card.items.map((i) => i.id));
    for (const id of [...refCallbacksRef.current.keys()]) {
      if (!alive.has(id)) refCallbacksRef.current.delete(id);
    }
  }, [card.items]);

  // 条目被删 / 切场后，菜单指向的条目可能已不存在：收掉菜单，避免挂在空实例上
  useEffect(() => {
    if (menuItemId && !card.items.some((i) => i.id === menuItemId)) setMenuItemId(null);
  }, [card.items, menuItemId]);

  return (
    <div className="sc-card">
      {showFind && (
        <ScriptFindReplace
          entries={findEntries}
          activeItemId={activeItemRef.current ?? activeItemId}
          onClose={() => onCloseFind?.()}
        />
      )}

      {/* 上半：结构字段 */}
      <section className="sc-section">
        <div className="sc-label">场次信息</div>
        <div className="sc-meta">
          {fields.map((field) => (
            <label key={field.key} className={field.long ? "sc-field sc-field-long" : "sc-field"}>
              <span className="sc-field-name">{field.label}</span>
              {field.options ? (
                <select
                  value={card.meta[field.key] ?? ""}
                  onChange={(e) => setMeta(field.key, e.target.value)}
                >
                  <option value="">未填</option>
                  {field.options.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              ) : field.long ? (
                <textarea
                  rows={2}
                  value={card.meta[field.key] ?? ""}
                  placeholder={field.placeholder}
                  onChange={(e) => setMeta(field.key, e.target.value)}
                />
              ) : (
                <input
                  value={card.meta[field.key] ?? ""}
                  placeholder={field.placeholder}
                  onChange={(e) => setMeta(field.key, e.target.value)}
                />
              )}
            </label>
          ))}
        </div>
        {/* 出场清单：只汇总条目「人物」字段（用户 2026-12-06 定），不因自动高亮而变 */}
        <div className="sc-cast">
          <span className="sc-cast-label">出场</span>
          {cast.length === 0 ? (
            <span className="sc-cast-empty">还没有出场人物（在条目里填「人物」后自动汇总）</span>
          ) : (
            cast.map((name) => (
              <span key={name} className="sc-cast-chip">
                {name}
              </span>
            ))
          )}
        </div>
      </section>

      {/* 下半：条目列表 */}
      <section className="sc-section">
        <div className="sc-label">内容条目</div>
        {card.items.length === 0 ? (
          <div className="sc-empty">还没有条目，点下面的「＋ 添加条目」开始写</div>
        ) : (
          <div className="sc-items">
            {card.items.map((item, index) => {
              const def = kinds.find((k) => k.key === item.kind);
              return (
                <div
                  key={item.id}
                  data-item-id={item.id}
                  className={`sc-item${dropItem === item.id ? " sc-item-drop" : ""}${
                    dragItem === item.id ? " dragging" : ""
                  }`}
                  onDragOver={(e) => {
                    if (!dragItem || dragItem === item.id) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (dropItem !== item.id) setDropItem(item.id);
                    if (dropTail) setDropTail(false);
                  }}
                  onDragLeave={() => setDropItem((v) => (v === item.id ? null : v))}
                  onDrop={(e) => {
                    e.preventDefault();
                    const from = dragItem ?? e.dataTransfer.getData("text/plain");
                    setDragItem(null);
                    setDropItem(null);
                    setDropTail(false);
                    moveTo(from, item.id);
                  }}
                >
                  <div className="sc-item-head">
                    {/* 只有手柄可拖：整块 draggable 会毁掉条目内的文本选择 */}
                    <span
                      className="sc-grip"
                      draggable
                      title="拖动调整条目顺序"
                      onDragStart={(e) => {
                        setDragItem(item.id);
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", item.id);
                      }}
                      onDragEnd={() => {
                        setDragItem(null);
                        setDropItem(null);
                        setDropTail(false);
                      }}
                    >
                      ⠿
                    </span>
                    <span className="sc-item-no">{index + 1}</span>
                    <select
                      className="sc-kind"
                      value={item.kind}
                      onChange={(e) => setItem(item.id, { kind: e.target.value as ItemKind })}
                    >
                      {kinds.map((k) => (
                        <option key={k.key} value={k.key}>
                          {k.label}
                        </option>
                      ))}
                    </select>
                    {def?.who && (
                      <input
                        className="sc-who"
                        value={item.who}
                        placeholder="人物"
                        onChange={(e) => setItem(item.id, { who: e.target.value })}
                      />
                    )}
                    <span className="sc-item-ops">
                      <button
                        className="btn-mini"
                        title="上移"
                        disabled={index === 0}
                        onClick={() => move(item.id, -1)}
                      >
                        ↑
                      </button>
                      <button
                        className="btn-mini"
                        title="下移"
                        disabled={index === card.items.length - 1}
                        onClick={() => move(item.id, 1)}
                      >
                        ↓
                      </button>
                      <button
                        className="btn-mini"
                        title="在下面插入一条"
                        onClick={() => addItem(item.id)}
                      >
                        ＋
                      </button>
                      <button
                        className="btn-mini sc-del"
                        title="删除这一条"
                        onClick={() => removeItem(item.id)}
                      >
                        ×
                      </button>
                    </span>
                  </div>
                  <ItemEditor
                    ref={registerHandle(item.id)}
                    runs={item.runs}
                    placeholder={
                      item.kind === "dialogue" || item.kind === "vo" || item.kind === "monologue"
                        ? "台词"
                        : item.kind === "transition"
                          ? "如 切至 / 叠化"
                          : item.kind === "note"
                            ? "提示或备注"
                            : "动作与场景描述"
                    }
                    onFocusItem={() => focusItem(item.id)}
                    onContextMenu={(point) => openMenuFor(item.id, point)}
                    onChange={(next) => {
                      setItem(item.id, { runs: next.runs, text: next.text });
                      scheduleAutoMark();
                    }}
                  />
                </div>
              );
            })}
            {/* 末尾落点：解决「拖到最后一条之后」无处可放（仅拖拽中显示） */}
            {dragItem && (
              <div
                className={`sc-drop-tail${dropTail ? " is-over" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (!dropTail) setDropTail(true);
                  if (dropItem) setDropItem(null);
                }}
                onDragLeave={() => setDropTail(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  const from = dragItem ?? e.dataTransfer.getData("text/plain");
                  setDragItem(null);
                  setDropItem(null);
                  setDropTail(false);
                  moveTo(from, null);
                }}
              >
                放到最后
              </div>
            )}
          </div>
        )}
        <div className="sc-actions">
          <button className="btn-mini" onClick={() => addItem()}>
            ＋ 添加条目
          </button>
          <span className="sc-hint">拖动条目左侧的 ⠿ 可调整顺序，也可用 ↑ ↓；条目正文右键可打标记</span>
        </div>
      </section>

      {/* 一卡一份右键菜单：只给右键的那一条挂实例，其余条目只有编辑器 */}
      {menuEditor && (
        <EditorMenu
          key={menuItemId ?? "menu"}
          editor={menuEditor}
          target="script"
          openRequest={openRequest}
          characters={characters}
          settings={settings}
          onNewCharacter={onNewCharacter}
          onNewSetting={onNewSetting}
          onAddInspiration={onAddInspiration}
          onAskAi={onAskAi}
          onMarksCleared={onMarksCleared}
          foreshadows={foreshadows}
          onRecoverForeshadow={onRecoverForeshadow}
          onFormat={() => {
            const n = formatActive();
            onNotice?.(n === 0 ? "本条无需排版" : `本条排版完成，清理 ${n} 处`);
          }}
        />
      )}
      {dialog}
    </div>
  );
});

export default ScriptCard;

/** 供 Writer 的全书搜索定位使用：在整卡里按顺序找第 nth 处命中 */
export function locateInCard(
  editors: { id: string; editor: EditorInstance }[],
  query: string,
  nth: number,
  opts: SearchOptions,
): { itemId: string; from: number; to: number } | null {
  let count = 0;
  for (const { id, editor } of editors) {
    if (editor.isDestroyed) continue;
    let ms: { from: number; to: number }[] = [];
    try {
      ms = findMatchesInEditor(editor, query, opts);
    } catch {
      continue;
    }
    if (count + ms.length > nth) {
      const m = ms[nth - count];
      return { itemId: id, from: m.from, to: m.to };
    }
    count += ms.length;
  }
  return null;
}