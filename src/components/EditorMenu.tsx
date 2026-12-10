// 编辑区右键菜单（正文编辑区 / 大纲编辑区共用）
//
// 照蓝本 EditorMenu 的结构与顺序，功能按项目文档：
//   · 蓝图原项：已选字数行 / 颜色行 / 剪切 / 复制 / 粘贴 / 全选 / 新建伏笔 / 新建角色 / 新建设定
//   · 蓝图平台项全砍：语音优化、未能识别错别字反馈、插图、从此段读（都依赖平台与墨水）
//   · 蓝图「新建便签」→ 换成「存入灵感箱」（文档 02 第 7.5 节）
//   · 我们有而蓝图没有的（用户 2026-12-07 定，全部加进来）：
//     七色高亮 + 每色自定义命名、伏笔回收、新建批注、新建状态、清除标记、一键排版
//   · 全书搜索 / AI 能力已从右键移除（用户 2026-12-07 定）：搜索用左栏搜索框与顶栏查找，
//     AI 走右侧「AI 助手」面板与「起名助手」等入口。
//
// 菜单用 onMouseDown preventDefault 保持正文选区不丢。
import { useCallback, useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/react";
import { DOMSerializer } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { CATEGORY_COLORS, HIGHLIGHT_KEYS, type HighlightKey } from "../marks";
import { blockTextAt } from "../automark";
import ForeshadowPicker from "./ForeshadowPicker";
import {
  getAppearance,
  highlightColorOf,
  subscribeAppearance,
  type Appearance,
} from "../theme";
import { getWritingSettings, subscribeWritingSettings } from "../writingSettings";
import type { CastCharacter, CastSetting } from "../roster";

/** 待回收伏笔（全书未回收，供「伏笔回收」选对应节点） */
export interface ForeshadowOption {
  id: string;
  documentId: string;
  documentTitle: string;
  text: string;
}

interface Props {
  editor: Editor | null;
  /**
   * editor = 小说正文；outline = 大纲 / 设定内容区；script = 剧本条目（1.5.0）。
   * script 的菜单项 = editor 全套 + 一键排版（右键作用于本条，顶栏作用于整场）。
   */
  target: "editor" | "outline" | "script";
  /**
   * 受控打开（1.5.0 剧本一卡一份菜单）。
   *
   * 卡片只给「右键的那一条」挂 EditorMenu，挂载发生在 contextmenu 事件之后，
   * 内部监听赶不上本次事件 → 第一次右键不弹。卡片改为在条目容器上先记下
   * 坐标并递增 seq，本组件收到新的 seq 就走与内部 onContext 完全相同的初始化。
   * seq 去重保证内部监听随后触发时不会重复初始化。
   */
  openRequest?: {
    x: number;
    y: number;
    seq: number;
    /**
     * 事件当帧抓好的选区快照。**受控路径必须带**：本组件的初始化 effect
     * 在下一个宏任务才跑，那时 PM 已把 DOM 选区收回（hasFocus 判定），
     * 现读会拿到空选区 → 色行 / 剪切 / 复制全部消失（1.5.0 实机取证）。
     */
    selection?: { from: number; to: number; text: string };
  } | null;
  characters: CastCharacter[];
  settings: CastSetting[];
  /** 新建角色 / 设定：返回新条目 id（先建条目再打 mark，refId 一步到位，1.4.0 §2.5） */
  onNewCharacter?: (name: string) => string;
  onNewSetting?: (name: string) => string;
  onAddInspiration?: (text: string) => void;
  /** 1.8.5：把选段投给 AI 助手（跨窗口事件，见 api/sync.ts 的 requestAskAi） */
  onAskAi?: (text: string) => void;
  onFormat?: () => void;
  /**
   * 「清除标记」的后处理（1.5.0 B3）：把被清掉的角色 / 设定名登记进
   * 「本处不再自动标」名单，否则 350ms 后自动重标会原样加回来。
   */
  onMarksCleared?: (entries: { text: string; from: number; to: number; blockText: string }[]) => void;
  foreshadows?: ForeshadowOption[];
  /**
   * 回收：id = 配对 id，documentId = 原伏笔所在章，recoveredText = 当前选中的填坑文字，
   * range = 填坑选区快照。
   *
   * 1.5.0 P0：**本组件不再自己打填坑标记**。同章时 Writer 把埋坑 + 填坑
   * 合并成一个事务（否则 Ctrl+Z 只回退一半，留半截配对并落盘）。
   * range 传出去让 Writer 能在同一事务里定位填坑区间。
   */
  onRecoverForeshadow?: (
    id: string,
    documentId: string,
    recoveredText: string,
    range: { from: number; to: number },
  ) => void;
}

const MOD = navigator.platform.includes("Mac") ? "⌘" : "Ctrl";

export default function EditorMenu({
  editor,
  target,
  openRequest,
  characters,
  settings,
  onNewCharacter,
  onNewSetting,
  onAddInspiration,
  onAskAi,
  onFormat,
  onMarksCleared,
  foreshadows,
  onRecoverForeshadow,
}: Props) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const [selText, setSelText] = useState("");
  const [selCount, setSelCount] = useState(0);
  /** 1.5.0 B2：粘贴失败 / 剪贴板为空的行内提示（不再据此置灰按钮） */
  const [pasteNote, setPasteNote] = useState("");
  const [promptFor, setPromptFor] = useState<"comment" | "status" | null>(null);
  /**
   * 1.4.0 #5：伏笔回收弹窗要用的选区快照。
   * 右键菜单关掉后编辑器会重新拿焦点，选区一般仍在，但用户可能在弹窗
   * 开着时点了别处；把 from/to 记下来，确认时按快照恢复选区再打标记。
   */
  const [pickRange, setPickRange] = useState<{ from: number; to: number; text: string } | null>(null);
  /**
   * 右键那一刻的选区位置快照（与菜单显示的「已选 N 字」同源）。
   * 菜单开着时焦点 / 自动高亮刷新都可能挪动 PM 选区，所以点「伏笔回收」时
   * 优先用这份快照，而不是重新读当前选区（1.4.0 #5 实机踩坑：标记打错位置）。
   */
  const contextRange = useRef<{ from: number; to: number; text: string } | null>(null);
  const [promptText, setPromptText] = useState("");
  const [appearance, setAppearance] = useState<Appearance>(getAppearance);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => subscribeAppearance(setAppearance), []);
  // 复制格式开关已移到「设置 → 写作 → 复制粘贴」；此处只读全局值
  const [copyWithFormat, setCopyWithFormat] = useState(() => getWritingSettings().copyWithFormat);
  useEffect(() => subscribeWritingSettings((s) => setCopyWithFormat(s.copyWithFormat)), []);

  const close = useCallback(() => {
    setOpen(false);
    setPromptFor(null);
    setPromptText("");
  }, []);

  // 菜单打开后按实际尺寸夹在视口内
  useEffect(() => {
    if (!open) return;
    const el = boxRef.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    setPos((p) => ({
      x: Math.max(4, Math.min(p.x, window.innerWidth - w - 4)),
      y: Math.max(4, Math.min(p.y, window.innerHeight - h - 4)),
    }));
  }, [open, selText, promptFor]);

  /** 已处理过的受控打开序号：内部监听随后触发时据此跳过，保证只初始化一次 */
  const handledSeq = useRef(0);

  /**
   * 读取当前选区快照（PM ↔ DOM 兜底），并把 DOM 选区同步回 PM。
   *
   * 兜底必要性：ProseMirror 选区可能与 DOM 选区不同步——不只是 collapsed，
   * 还可能停在**别的位置**（右键合成事件 / 焦点切换后 PM 把选区落回旧处，
   * 1.4.0 #5 实机踩坑：快照落回原伏笔 span，回收标记打错地方）。
   * 只要 DOM 有非折叠选区且与 PM 文字不一致，就以 DOM 为准同步回 PM。
   */
  const readSelection = useCallback((): { from: number; to: number; text: string } => {
    if (!editor) return { from: 0, to: 0, text: "" };
    const dom = editor.view.dom;
    let { from, to } = editor.state.selection;
    let text = from === to ? "" : editor.state.doc.textBetween(from, to, "\n");
    const domSel = window.getSelection();
    if (domSel && !domSel.isCollapsed && dom.contains(domSel.anchorNode)) {
      const domText = domSel.toString();
      if (domText && domText !== text) {
        text = domText;
        try {
          const a = editor.view.posAtDOM(domSel.anchorNode!, domSel.anchorOffset);
          const b = editor.view.posAtDOM(domSel.focusNode!, domSel.focusOffset);
          from = Math.min(a, b);
          to = Math.max(a, b);
          editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)));
        } catch {
          /* 位置换算失败就只用文字，不强行改选区 */
        }
      }
    }
    return { from, to, text };
  }, [editor]);

  /**
   * 打开菜单的唯一初始化流程：选区快照 + 已选字数 + 坐标。
   * 内部 contextmenu 与受控 openRequest 都走它，行为逐字节一致。
   *
   * @param snapshot 事件同一宏任务里抓好的选区快照（受控路径必传，见下）
   */
  const openAt = useCallback(
    (x: number, y: number, snapshot?: { from: number; to: number; text: string }) => {
      if (!editor) return;
      const range = snapshot ?? readSelection();
      // 受控路径（剧本）：快照在事件当帧抓的，此刻 PM 选区可能已被收回，按快照恢复
      if (snapshot && snapshot.to > snapshot.from) {
        const cur = editor.state.selection;
        if (cur.from !== snapshot.from || cur.to !== snapshot.to) {
          try {
            editor.view.dispatch(
              editor.state.tr.setSelection(TextSelection.create(editor.state.doc, snapshot.from, snapshot.to)),
            );
          } catch {
            /* 位置越界（内容已变）就只用快照文字，不强行改选区 */
          }
        }
      }
      // 记下与菜单文字同源的位置，供「伏笔回收」快照使用
      contextRange.current = range;
      setSelText(range.text);
      setSelCount(range.text.replace(/\s/g, "").length);
      setPromptFor(null);
      setPromptText("");
      setPos({ x, y });
      setOpen(true);
      setPasteNote("");
    },
    [editor, readSelection],
  );

  // 右键：接管浏览器默认菜单
  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom;
    const onContext = (e: MouseEvent) => {
      e.preventDefault();
      // 受控路径（剧本）已经初始化过本次右键：只吞掉默认菜单，不重复初始化
      if (openRequest && openRequest.seq === handledSeq.current) return;
      openAt(e.clientX, e.clientY);
    };
    dom.addEventListener("contextmenu", onContext);
    return () => dom.removeEventListener("contextmenu", onContext);
  }, [editor, openAt, openRequest]);

  // 受控打开：seq 变化即按同一流程初始化（解决受控挂载首次右键不弹）
  useEffect(() => {
    if (!editor || !openRequest) return;
    if (openRequest.seq === handledSeq.current) return;
    handledSeq.current = openRequest.seq;
    openAt(openRequest.x, openRequest.y, openRequest.selection);
  }, [editor, openRequest, openAt]);

  // 点外面 / Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, close]);

  /**
   * 1.4.0 #5：弹窗里选定一条伏笔 → 回收。
   * 1.5.0 P0：**打标交给 Writer 一处做**（同章合并单事务，跨章 addToHistory:false）。
   *
   * 这里只负责把「配对 id + 埋坑所在章 + 填坑文字 + 填坑选区快照」交出去。
   * 原来本组件先 chain().setMark 打一笔、Writer 再打一笔 → 两个历史条目，
   * Ctrl+Z 只回退一半（QA qa-undo-half-140 取证）。
   *
   * 选区按打开弹窗时的快照传出：弹窗开着时用户可能点过别处。
   */
  const pickForeshadow = (item: ForeshadowOption) => {
    const range = pickRange;
    setPickRange(null);
    if (!editor || !range) return;
    onRecoverForeshadow?.(item.id, item.documentId, range.text, { from: range.from, to: range.to });
  };

  // 回收弹窗独立于右键菜单渲染：菜单已关，弹窗还在
  if (!editor) return null;
  if (pickRange) {
    return (
      <ForeshadowPicker
        items={foreshadows ?? []}
        recoveredText={pickRange.text}
        onPick={pickForeshadow}
        onClose={() => setPickRange(null)}
      />
    );
  }
  if (!open) return null;

  const hasSel = selCount > 0;
  const chain = () => editor.chain().focus();
  const selected = selText.trim();

  /**
   * 1.5.0 A2：只把**选中片段**序列化成 HTML。
   * 此前「含格式复制」写的是 `editor.getHTML()`——整章内容，粘到别处会把整章带过去。
   * 用 PM 的 doc.slice(from,to) + DOMSerializer，跨段落也能正确保留结构与 mark。
   * 选区为空 / 序列化失败时返回空串，调用方退回纯文本。
   */
  const selectionHtml = (): string => {
    const { from, to } = editor.state.selection;
    if (from >= to) return "";
    try {
      const slice = editor.state.doc.slice(from, to);
      const box = document.createElement("div");
      box.appendChild(DOMSerializer.fromSchema(editor.schema).serializeFragment(slice.content));
      return box.innerHTML;
    } catch {
      return "";
    }
  };

  const writeClipboard = async (text: string) => {
    if (copyWithFormat) {
      const html = selectionHtml();
      if (html) {
        try {
          await navigator.clipboard.write([
            new ClipboardItem({
              "text/html": new Blob([html], { type: "text/html" }),
              "text/plain": new Blob([text], { type: "text/plain" }),
            }),
          ]);
          return;
        } catch {
          /* 回退纯文本 */
        }
      }
    }
    await navigator.clipboard.writeText(text);
  };
  const doCut = () => {
    void writeClipboard(selText).catch(() => {});
    chain().deleteSelection().run();
  };
  const doCopy = async () => {
    try {
      const html = copyWithFormat ? selectionHtml() : "";
      if (html) {
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/html": new Blob([html], { type: "text/html" }),
            "text/plain": new Blob([selText], { type: "text/plain" }),
          }),
        ]);
      } else {
        await navigator.clipboard.writeText(selText);
      }
    } catch {
      document.execCommand("copy");
    }
  };
  /**
   * 1.5.0 B2：粘贴不再靠「打开菜单时预读剪贴板」决定可用性。
   * 某些环境 clipboard-read 未授权 / 读取被拒，预读失败会把按钮永久置灰，
   * 用户明明能 Ctrl+V 却点不了菜单。改为**点击时再读**，失败给行内提示，
   * 并保留 execCommand('paste') 兜底。
   */
  const doPaste = async () => {
    setPasteNote("");
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        setPasteNote("剪贴板是空的");
        return;
      }
      chain().insertContent(text).run();
      close();
      return;
    } catch {
      /* 读权限被拒：走系统粘贴兜底 */
    }
    try {
      editor.commands.focus();
      if (document.execCommand("paste")) {
        close();
        return;
      }
    } catch {
      /* 兜底也不行，给提示 */
    }
    setPasteNote("读不到剪贴板，请用 Ctrl+V 粘贴");
  };

  /**
   * 1.5.0 B3：清除标记要**真的清得掉**。
   *
   * 原实现只 unsetAllMarks，350ms 后 refreshAutoMarks 把角色 / 设定描边原样加回。
   * 这里先按选区快照收集「本次被清掉的自动标记名字 + 位置」，清完交给外面
   * 登记进排除名单（automark.addExclusion），下一轮重标就会跳过这几处。
   * 用户改了这几个字，排除自动失效。
   */
  const clearMarksHere = () => {
    if (!editor) return;
    const range = contextRange.current ?? {
      from: editor.state.selection.from,
      to: editor.state.selection.to,
      text: "",
    };
    const { from, to } = range;
    if (from >= to) return;
    const entries: { text: string; from: number; to: number; blockText: string }[] = [];
    const claimed = new Set<string>();
    editor.state.doc.nodesBetween(from, to, (node, pos) => {
      if (!node.isText || !node.text) return;
      for (const m of node.marks) {
        const name = m.type.name;
        if (name !== "character" && name !== "setting") continue;
        const label = String(m.attrs?.label ?? "");
        if (!label) continue;
        const start = Math.max(from, pos);
        const end = Math.min(to, pos + node.nodeSize);
        const key = `${label}:${start}:${end}`;
        if (claimed.has(key)) continue;
        claimed.add(key);
        // 段落签名：整段改写后排除自动失效（B3 边界加固，与 automark.isExcluded 同口径）
        entries.push({ text: label, from: start, to: end, blockText: blockTextAt(editor.state.doc, start) });
      }
    });
    try {
      editor.chain().focus().setTextSelection({ from, to }).unsetAllMarks().run();
    } catch {
      chain().unsetAllMarks().run();
    }
    if (entries.length > 0) onMarksCleared?.(entries);
  };

  const newCharacter = () => {
    if (!selected) return;
    const c = characters.find((x) => x.name === selected);
    // 1.4.0 修复：先建条目拿到 id、再打 mark —— 不再产生空 refId 的手动标记
    const refId = c?.id ?? onNewCharacter?.(selected) ?? "";
    // 1.6.0 #10：兜底色收编——与分类默认色 CATEGORY_COLORS[0] 同源（同值 #E0567C）
    chain().setMark("character", { label: selected, color: c?.resolvedColor ?? CATEGORY_COLORS[0], refId }).run();
  };
  const newSetting = () => {
    if (!selected) return;
    const s = settings.find((x) => x.name === selected);
    const refId = s?.id ?? onNewSetting?.(selected) ?? "";
    chain().setMark("setting", { label: selected, refId }).run();
  };
  const applyPrompt = () => {
    const v = promptText.trim();
    if (!v) return;
    if (promptFor === "comment") chain().setMark("comment", { text: v }).run();
    if (promptFor === "status") chain().setMark("status", { text: v }).run();
    close();
  };

  return (
    <div
      className="em-menu"
      ref={boxRef}
      style={{ left: pos.x, top: pos.y }}
      onContextMenu={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
    >
      {hasSel && <div className="em-status">已选：{selCount} 字</div>}

      {/* 颜色行：不高亮 + 七色（蓝本 6 色，我们多粉；色名可自定义） */}
      {hasSel && (
        <div className="em-colors">
          <button
            className="em-color em-color-none"
            title="不高亮"
            onClick={() => {
              chain().unsetMark("highlight").run();
              close();
            }}
          >
            <svg width="14" height="14" viewBox="0 0 18 18" aria-hidden="true">
              <path d="M17.15 0.35L0.35 17.15" stroke="currentColor" strokeWidth="1.6" />
            </svg>
          </button>
          {HIGHLIGHT_KEYS.map((key: HighlightKey) => {
            const c = highlightColorOf(key, appearance.mode);
            return (
              <button
                key={key}
                className="em-color"
                title={appearance.highlightNames[key]}
                style={{
                  background: c.bg,
                  boxShadow: c.border ? `inset 0 0 0 1px ${c.border}` : undefined,
                }}
                onClick={() => {
                  chain().setMark("highlight", { key, color: null }).run();
                  close();
                }}
              />
            );
          })}
        </div>
      )}

      <div className="em-line" />
      <button className="em-item" disabled={!hasSel} onClick={doCut}>
        <span>剪切</span>
        <span className="em-key">{MOD}+X</span>
      </button>
      <button className="em-item" disabled={!hasSel} onClick={() => void doCopy()}>
        <span>复制</span>
        <span className="em-key">{MOD}+C</span>
      </button>
      <button className="em-item" onClick={() => void doPaste()} title="粘贴（读不到剪贴板时会提示改用 Ctrl+V）">
        <span>粘贴</span>
        <span className="em-key">{MOD}+V</span>
      </button>
      {pasteNote && <div className="em-note">{pasteNote}</div>}
      <button
        className="em-item"
        onClick={() => {
          editor.commands.selectAll();
          close();
        }}
      >
        <span>全选</span>
        <span className="em-key">{MOD}+A</span>
      </button>

      <div className="em-line" />
      <button
        className="em-item"
        disabled={!hasSel}
        onClick={() => {
          // 埋坑：生成配对 id，之后「伏笔回收」据此找到这条原伏笔
          chain().setMark("foreshadow", { id: crypto.randomUUID(), resolved: false }).run();
          close();
        }}
      >
        <span>新建伏笔</span>
      </button>
      <button
        className="em-item"
        disabled={!hasSel || !onRecoverForeshadow}
        title={
          (foreshadows ?? []).length === 0
            ? "还没有待回收的伏笔"
            : "选中填坑文字后，在弹窗里搜索并选择对应的未回收伏笔"
        }
        onClick={() => {
          // 1.4.0 #5：改为弹窗选择。先记下选区位置再关菜单。
          // 快照必须与右键时菜单显示的「已选文字」同源：PM 选区可能在菜单
          // 打开后被焦点变化 / 自动高亮刷新挪走（实机踩坑：快照落回原伏笔
          // span，确认后把埋坑处误标成填坑处）。因此优先用右键那一刻记下的
          // contextRange，只在它失效时才退回当前 PM / DOM 选区。
          const size = editor.state.doc.content.size;
          const snap = contextRange.current;
          let from = 0;
          let to = 0;
          if (
            snap &&
            snap.text.trim() === selected &&
            snap.from < snap.to &&
            snap.to <= size &&
            editor.state.doc.textBetween(snap.from, snap.to, "\n").trim() === selected
          ) {
            ({ from, to } = snap);
          } else {
            ({ from, to } = editor.state.selection);
            const pmText = from < to ? editor.state.doc.textBetween(from, to, "\n").trim() : "";
            if (pmText !== selected && selText) {
              const domSel = window.getSelection();
              if (domSel && !domSel.isCollapsed && editor.view.dom.contains(domSel.anchorNode)) {
                try {
                  const a = editor.view.posAtDOM(domSel.anchorNode!, domSel.anchorOffset);
                  const b = editor.view.posAtDOM(domSel.focusNode!, domSel.focusOffset);
                  from = Math.min(a, b);
                  to = Math.max(a, b);
                } catch {
                  /* 位置换算失败：按原选区快照走，确认时跳过本地标记但保留配对 */
                }
              }
            }
          }
          setPickRange({ from, to, text: selected });
          close();
        }}
      >
        <span>伏笔回收</span>
      </button>
      {/* 大纲正文右键只保留伏笔 / 回收 / 批注：角色、设定、状态在章节正文与剧本条目右键
          （用户 2026-12-07 定；1.5.0 剧本条目与小说正文对等） */}
      {target !== "outline" && (
        <>
          <button className="em-item" disabled={!hasSel} onClick={newCharacter}>
            <span>新建角色</span>
          </button>
          <button className="em-item" disabled={!hasSel} onClick={newSetting}>
            <span>新建设定</span>
          </button>
        </>
      )}
      {promptFor ? (
        <div className="em-prompt">
          <input
            autoFocus
            value={promptText}
            placeholder={promptFor === "comment" ? "批注内容" : "状态标签"}
            onChange={(e) => setPromptText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") applyPrompt();
              if (e.key === "Escape") setPromptFor(null);
            }}
            onMouseDown={(e) => e.stopPropagation()}
          />
          <button onClick={applyPrompt}>✓</button>
        </div>
      ) : (
        <>
          <button className="em-item" disabled={!hasSel} onClick={() => setPromptFor("comment")}>
            <span>新建批注</span>
          </button>
          {target !== "outline" && (
            <button className="em-item" disabled={!hasSel} onClick={() => setPromptFor("status")}>
              <span>新建状态</span>
            </button>
          )}
        </>
      )}
      <button
        className="em-item"
        disabled={!hasSel}
        title="清除选区内的全部标记；被清掉的角色 / 设定名不会再自动标回来"
        onClick={() => {
          clearMarksHere();
          close();
        }}
      >
        <span>清除标记</span>
      </button>

      <div className="em-line" />
      <button
        className="em-item"
        disabled={!hasSel || !onAddInspiration}
        onClick={() => {
          onAddInspiration?.(selected);
          close();
        }}
      >
        <span>存入灵感箱</span>
      </button>
      {/* 1.8.5：把选中的正文投给 AI 助手面板（跨窗口也通），面板收下先挂成引用，不直接发 */}
      <button
        className="em-item"
        disabled={!hasSel || !onAskAi}
        title="把选中的这段交给 AI 助手当引用，问它这段写得怎么样"
        onClick={() => {
          onAskAi?.(selected);
          close();
        }}
      >
        <span>发给 AI 助手</span>
      </button>
      {/* 一键排版在小说正文已移到顶栏按钮（用户 2026-12-07 定）；
          大纲 / 设定内容区没有顶栏，右键里仍然保留。
          1.5.0 R4：剧本条目右键保留一键排版（作用于本条；顶栏那个作用于整场） */}
      {target !== "editor" && onFormat && (
        <button
          className="em-item"
          onClick={() => {
            close();
            onFormat();
          }}
        >
          <span>一键排版</span>
          <span className="em-key">{MOD}+K</span>
        </button>
      )}

    </div>
  );
}
