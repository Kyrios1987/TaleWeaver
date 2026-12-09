// 剧本卡片条目里的富文本编辑器（每条一个实例）
//
// 1.4.0：只有加粗 / 斜体 / 下划线三项。
// 1.5.0：与小说正文对等 —— 六类语义标记（高亮 / 伏笔 / 角色 / 设定 / 批注 / 状态）
//        全部装进 schema，marks 以 {type, attrs} 往返，右键菜单由卡片统一挂一份。
//
// 富文本只在编辑时可见：导出与预览一律按纯文本走（后端 text_of 只取 run 的 text）。
//
// 实例开销控制（1.4.0 口径保持）：只装「段落 + 文本 + 三个格式 Mark + 六类语义 Mark +
// 硬换行 + 撤销」，不装 StarterKit（列表 / 引用 / 代码块 / 标题在剧本条目里没有意义）。
// automark 与右键菜单都**不在本组件内**，由 ScriptCard 一卡一份统一调度。

import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import type { Editor as EditorInstance } from "@tiptap/react";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import Bold from "@tiptap/extension-bold";
import Italic from "@tiptap/extension-italic";
import HardBreak from "@tiptap/extension-hard-break";
import History from "@tiptap/extension-history";
import Placeholder from "@tiptap/extension-placeholder";
import { Mark, mergeAttributes } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { MARK_EXTENSIONS } from "../marks";
import { normalizeMarks, runsKey, type ScriptFormatMark, type ScriptRun } from "../scriptcard";

// 下划线：本地没有 @tiptap/extension-underline，自己定义一个等价的 Mark（不引新依赖）
const Underline = Mark.create({
  name: "underline",
  parseHTML() {
    return [{ tag: "u" }, { style: "text-decoration=underline" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["u", mergeAttributes(HTMLAttributes), 0];
  },
  addKeyboardShortcuts() {
    return {
      "Mod-u": () => this.editor.commands.toggleMark(this.name),
      "Mod-U": () => this.editor.commands.toggleMark(this.name),
    };
  },
});

const EXTENSIONS = [
  Document,
  Paragraph,
  Text,
  Bold,
  Italic,
  Underline,
  HardBreak,
  History,
  // 1.5.0：缺这一行，setMark("highlight") 之类会静默失败（schema 里根本没这个 mark）
  ...MARK_EXTENSIONS,
];

interface PmMarkJson {
  type?: string;
  attrs?: Record<string, unknown>;
}

interface PmNode {
  type?: string;
  text?: string;
  marks?: PmMarkJson[];
  content?: PmNode[];
}

interface PmDoc {
  type?: string;
  content?: PmNode[];
}

/** 片段 → 编辑器内容（换行拆成硬换行节点）；marks 带 attrs 原样交给 Tiptap */
function toContent(runs: ScriptRun[]): PmDoc {
  const inline: PmNode[] = [];
  for (const run of runs) {
    const marks = normalizeMarks(run.marks);
    const pieces = run.text.split("\n");
    pieces.forEach((piece, i) => {
      if (i > 0) inline.push({ type: "hardBreak" });
      if (!piece) return;
      inline.push({
        type: "text",
        text: piece,
        ...(marks.length ? { marks: marks.map((m) => ({ type: m.type, ...(m.attrs ? { attrs: m.attrs } : {}) })) } : {}),
      });
    });
  }
  return { type: "doc", content: [{ type: "paragraph", content: inline }] };
}

/**
 * 编辑器内容 → 片段 + 纯文本。
 *
 * marks 走 normalizeMarks（唯一归一入口）。**不做相邻同标记合并** ——
 * PM 会因加标记把一段文字切成多个 text 节点，合并会改变节点边界，
 * 导致「外部回填判等」永远不等、逐键 setContent 光标乱跳（1.2.1 踩过的坑）。
 * 导出 / 字数只拼 text，节点切分不影响任何对外口径。
 */
export function itemFromContent(doc: PmDoc): { runs: ScriptRun[]; text: string } {
  const runs: ScriptRun[] = [];
  for (const block of doc.content ?? []) {
    for (const node of block.content ?? []) {
      if (node.type === "hardBreak") {
        runs.push({ text: "\n" });
        continue;
      }
      if (node.type !== "text" || typeof node.text !== "string") continue;
      const marks = normalizeMarks(node.marks);
      runs.push(marks.length ? { text: node.text, marks } : { text: node.text });
    }
  }
  return { runs: runs.length ? runs : [{ text: "" }], text: runs.map((r) => r.text).join("") };
}

/** 供卡片汇总落盘用：直接读实例当前内容 */
export function runsOfEditor(editor: EditorInstance): { runs: ScriptRun[]; text: string } {
  return itemFromContent(editor.getJSON() as PmDoc);
}

/**
 * 把 DOM 选区换算成 PM 位置并同步回 PM（换算失败就原样返回 PM 侧读数）。
 *
 * @returns 换算后的 {from,to,text}；DOM 选区不属于本编辑器时返回 null
 */
function selectionFromDom(
  editor: EditorInstance,
): { from: number; to: number; text: string } | null {
  try {
    const domSel = window.getSelection();
    const dom = editor.view.dom;
    if (!domSel || domSel.isCollapsed || !dom.contains(domSel.anchorNode)) return null;
    const domText = domSel.toString();
    if (!domText) return null;
    const a = editor.view.posAtDOM(domSel.anchorNode!, domSel.anchorOffset);
    const b = editor.view.posAtDOM(domSel.focusNode!, domSel.focusOffset);
    const from = Math.min(a, b);
    const to = Math.max(a, b);
    if (to <= from) return null;
    // 同步回 PM：菜单里的标记命令都作用于 PM 选区，只拿文字不够
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)));
    return { from, to, text: domText };
  } catch {
    /* 位置换算失败（DOM 与 doc 已不同步）：交回上层用 PM 侧读数 */
    return null;
  }
}

/**
 * 事件当帧抓选区快照：DOM 优先、PM 兜底。
 *
 * 与 EditorMenu.readSelection 同口径：PM 选区可能与 DOM 不同步（不只是折叠，
 * 还可能停在别处）。DOM 有非折叠选区时以 DOM 为准。
 * 必须在 contextmenu 的同一宏任务里调用 —— 下一帧 PM 就会把 DOM 选区收回。
 */
function snapshotSelection(editor: EditorInstance | null): { from: number; to: number; text: string } {
  if (!editor || editor.isDestroyed) return { from: 0, to: 0, text: "" };
  const fromDom = selectionFromDom(editor);
  if (fromDom) return fromDom;
  const { from, to } = editor.state.selection;
  return { from, to, text: from === to ? "" : editor.state.doc.textBetween(from, to, "\n") };
}

/** 「最近一次有效选区」的可信时长：足够覆盖一次右键往返，又不会跨到下一次编辑 */
const SELECTION_MEMORY_MS = 1500;

/** 记录一次有效（非折叠）选区，供右键时兜底。选区被收掉时不清空，只靠时效判断。 */
function rememberSelection(
  editor: EditorInstance,
  slot: { current: { from: number; to: number; text: string; at: number } | null },
): void {
  const { from, to } = editor.state.selection;
  if (to <= from) return;
  const text = editor.state.doc.textBetween(from, to, "\n");
  if (!text) return;
  slot.current = { from, to, text, at: Date.now() };
}

/**
 * 右键当帧取选区：DOM → PM 现读 → 近期记忆，三级兜底。
 *
 * 用记忆兜底时把选区**恢复**回 PM（菜单命令都作用于 PM 选区），
 * 位置越界（内容已变）就放弃兜底，宁可空选区也不能打错地方。
 */
function resolveContextSelection(
  editor: EditorInstance | null,
  slot: { current: { from: number; to: number; text: string; at: number } | null },
): { from: number; to: number; text: string } {
  const empty = { from: 0, to: 0, text: "" };
  if (!editor || editor.isDestroyed) return empty;
  const live = snapshotSelection(editor);
  if (live.to > live.from) {
    rememberSelection(editor, slot);
    return live;
  }
  const memo = slot.current;
  if (!memo || Date.now() - memo.at > SELECTION_MEMORY_MS) return live;
  if (memo.to > editor.state.doc.content.size) return live;
  try {
    if (editor.state.doc.textBetween(memo.from, memo.to, "\n") !== memo.text) return live;
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, memo.from, memo.to)),
    );
    return { from: memo.from, to: memo.to, text: memo.text };
  } catch {
    return live;
  }
}

export interface ItemEditorHandle {
  editor: EditorInstance | null;
}

interface Props {
  runs: ScriptRun[];
  placeholder: string;
  onChange: (next: { runs: ScriptRun[]; text: string }) => void;
  /** 焦点上报（卡片据此记「当前条目」，blur 不清空，保留最后焦点语义） */
  onFocusItem?: () => void;
  /**
   * 右键上报（只交坐标 + **当帧选区快照**，不读剪贴板）。
   * 卡片一卡一份 EditorMenu，靠 openRequest 受控打开，保证首次右键必弹。
   *
   * 快照必须在这里抓：EditorMenu 的受控初始化 effect 在下一个宏任务才跑，
   * 那时 PM 已把 DOM 选区收回，现读会是空选区（色行 / 剪切 / 复制全消失）。
   */
  onContextMenu?: (point: {
    x: number;
    y: number;
    selection: { from: number; to: number; text: string };
  }) => void;
}

const ItemEditor = forwardRef<ItemEditorHandle, Props>(function ItemEditor(
  { runs, placeholder, onChange, onFocusItem, onContextMenu },
  ref,
) {
  const initial = useMemo(() => toContent(runs), []);
  const lastEmitted = useRef(runsKey(runs));
  const [focused, setFocused] = useState(false);
  const [, forceTick] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  // 回调放 ref：避免每次父组件渲染都重建 Tiptap 的 onUpdate 闭包依赖
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onFocusRef = useRef(onFocusItem);
  onFocusRef.current = onFocusItem;
  const onContextRef = useRef(onContextMenu);
  onContextRef.current = onContextMenu;
  // 实例放 ref：contextmenu 监听只挂一次，不因实例重建而反复解绑 / 绑定
  const editorRef = useRef<EditorInstance | null>(null);
  /**
   * 「最近一次有效选区」记忆（只在本文档仍有焦点时可信）。
   *
   * 右键的 mousedown 会先把 PM 选区落到指针处，浏览器也可能在 contextmenu 之前
   * 把 DOM 选区收掉（WebView2 上实测会）。此刻现读是空的，但用户刚才明明选着字，
   * 于是七色行 / 剪切 / 复制全消失。留一份 1.5 秒内的有效选区做兜底，语义与
   * 浏览器「右键不改变已有选区」一致。
   */
  const lastSelRef = useRef<{ from: number; to: number; text: string; at: number } | null>(null);

  const editor = useEditor({
    extensions: [...EXTENSIONS, Placeholder.configure({ placeholder })],
    content: initial as never,
    editorProps: {
      attributes: { class: "sc-rich-body" },
      /**
       * 右键 mousedown：PM 只 setSelectionOrigin，不会把浏览器选区读进 state，
       * 而 DOM 选区可能在 contextmenu 到达前被收掉。这里当帧先抓一次，
       * 抓不到就沿用「最近有效选区」（与浏览器右键不改选区的语义一致）。
       */
      handleDOMEvents: {
        mousedown: (view, event) => {
          if ((event as MouseEvent).button !== 2) return false;
          const ed = editorRef.current;
          if (ed && !ed.isDestroyed) {
            const fromDom = selectionFromDom(ed);
            if (fromDom) rememberSelection(ed, lastSelRef);
            else if (view.hasFocus()) rememberSelection(ed, lastSelRef);
          }
          return false;
        },
      },
    },
    onUpdate: ({ editor: ed }) => {
      const next = itemFromContent(ed.getJSON() as PmDoc);
      lastEmitted.current = runsKey(next.runs);
      onChangeRef.current(next);
    },
    onSelectionUpdate: ({ editor: ed }) => {
      rememberSelection(ed, lastSelRef);
      forceTick((n) => n + 1);
    },
    onFocus: () => {
      setFocused(true);
      onFocusRef.current?.();
    },
    onBlur: () => setFocused(false),
  });

  editorRef.current = editor;
  useImperativeHandle(ref, () => ({ editor }), [editor]);

  // 右键：只上报坐标，菜单由卡片统一渲染（一卡一份，见 ScriptCard）
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const onContext = (e: MouseEvent) => {
      // 吞掉系统菜单：本组件的监听在冒泡链上早于 EditorMenu（挂在更内层的 PM DOM），
      // 不吞的话首次右键会闪一下浏览器默认菜单
      e.preventDefault();
      onFocusRef.current?.();
      onContextRef.current?.({
        x: e.clientX,
        y: e.clientY,
        selection: resolveContextSelection(editorRef.current, lastSelRef),
      });
    };
    el.addEventListener("contextmenu", onContext);
    return () => el.removeEventListener("contextmenu", onContext);
  }, []);

  // 外部内容变了（撤销 / 恢复历史版本 / 切换场次）才回填；自己刚发出去的不回填，避免打断输入。
  // 判等前双方都经 normalizeMarks 归一（runsKey），键序与裁剪一致才不会逐键 setContent。
  useEffect(() => {
    if (!editor) return;
    const key = runsKey(runs);
    if (key === lastEmitted.current) return;
    lastEmitted.current = key;
    editor.commands.setContent(toContent(runs) as never, false);
  }, [editor, runs]);

  const toggle = (mark: ScriptFormatMark) => {
    if (!editor) return;
    // 统一走 toggleMark：自定义的 underline 没有官方命令类型，toggleMark 对三种都成立
    editor.chain().focus().toggleMark(mark).run();
    forceTick((n) => n + 1);
  };

  const active = (mark: ScriptFormatMark) => (editor ? editor.isActive(mark) : false);

  return (
    <div className={focused ? "sc-rich is-focused" : "sc-rich"} ref={boxRef}>
      <div className="sc-rich-tools">
        <button
          type="button"
          className={active("bold") ? "sc-fmt on" : "sc-fmt"}
          title="加粗（Ctrl+B）"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => toggle("bold")}
        >
          <b>B</b>
        </button>
        <button
          type="button"
          className={active("italic") ? "sc-fmt on" : "sc-fmt"}
          title="斜体（Ctrl+I）"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => toggle("italic")}
        >
          <i>I</i>
        </button>
        <button
          type="button"
          className={active("underline") ? "sc-fmt on" : "sc-fmt"}
          title="下划线（Ctrl+U）"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => toggle("underline")}
        >
          <u>U</u>
        </button>
        <span className="sc-rich-tip">右键可高亮 / 伏笔 / 角色 / 设定 / 批注 / 状态</span>
      </div>
      <EditorContent editor={editor} />
    </div>
  );
});

export default ItemEditor;