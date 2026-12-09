// 6 类正文标记的 Tiptap Mark 扩展定义（对齐产品文档 03/04）
// 全部内嵌正文 JSON，后端 validate_document 只校验 schema/id/type，标记零后端改动
import { Mark, mergeAttributes } from "@tiptap/core";
import type { Mark as PmMark, MarkType, Node as PmNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { HIGHLIGHT_KEYS, type HighlightKey } from "./theme";

// ===== 高亮：七色 × 三套主题 =====
// 标记里只存「色槽 key」，不存具体色值 —— 渲染时用 CSS 变量 var(--hl-<key>)。
// 这样切换高亮主题 / 浅深色时，正文里已有的高亮自动跟着变，不需要重写文档。
// 旧数据里存的是内联 data-color（早期版本），没有 key 时按内联色值兜底显示。
export { HIGHLIGHT_KEYS };
export type { HighlightKey };

// 角色分类色（描边用，用户自选；此处给默认 8 色）
export const CATEGORY_COLORS = [
  "#E0567C", "#E8853A", "#D9B32A", "#6BA84F",
  "#4E8FA3", "#5B7BD9", "#8A6BD1", "#C95B7A",
];

// 设定色（固定，文档已定）
export const SETTING_COLOR = "#4E8FA3";

// 高亮：实线底色（方案 C 另带 1px 内描边）
export const Highlight = Mark.create({
  name: "highlight",
  addAttributes() {
    return {
      key: {
        default: null,
        parseHTML: (el) => el.getAttribute("data-key"),
        renderHTML: (attrs) => (attrs.key ? { "data-key": attrs.key } : {}),
      },
      // 旧数据兜底：早期版本直接把色值写进标记
      color: {
        default: null,
        parseHTML: (el) => el.getAttribute("data-color"),
        renderHTML: (attrs) => (attrs.color ? { "data-color": attrs.color } : {}),
      },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-mark='highlight']" }];
  },
  renderHTML({ HTMLAttributes }) {
    const key = HTMLAttributes["data-key"] as string | undefined;
    const color = HTMLAttributes["data-color"] as string | undefined;
    const style = key
      ? `background-color: var(--hl-${key}); box-shadow: inset 0 0 0 1px var(--hl-${key}-border);`
      : color
        ? `background-color: ${color};`
        : "";
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        "data-mark": "highlight",
        class: "mk-highlight",
        style,
      }),
      0,
    ];
  },
});

// 伏笔：下划线（未回收=虚线，已回收=实线）
// id = 配对 id（文档 04 §2.2 / 06 §4.4）；回收时按 id 找到原伏笔，写回已回收 + 回收位置
export const Foreshadow = Mark.create({
  name: "foreshadow",
  addAttributes() {
    return {
      id: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-fid") || "",
        renderHTML: (a) => (a.id ? { "data-fid": a.id } : {}),
      },
      resolved: {
        default: false,
        parseHTML: (el) => el.getAttribute("data-resolved") === "true",
        renderHTML: (attrs) => ({ "data-resolved": attrs.resolved ? "true" : "false" }),
      },
      recoveredDoc: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-recovered-doc") || "",
        renderHTML: (a) => (a.recoveredDoc ? { "data-recovered-doc": a.recoveredDoc } : {}),
      },
      recoveredText: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-recovered-text") || "",
        renderHTML: (a) => (a.recoveredText ? { "data-recovered-text": a.recoveredText } : {}),
      },
      // 1.4.0 #5：这一处是不是「填坑处」。
      // 埋坑处：resolved 由 false → true（虚线变实线），recovery 恒 false；
      // 填坑处：recovery=true + resolved=true（实线），id 与原伏笔配对。
      // 旧数据没有这个属性 → 默认 false，一律按埋坑处解读，读时兼容。
      recovery: {
        default: false,
        parseHTML: (el) => el.getAttribute("data-recovery") === "true",
        renderHTML: (attrs) => ({ "data-recovery": attrs.recovery ? "true" : "false" }),
      },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-mark='foreshadow']" }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-mark": "foreshadow", class: "mk-foreshadow" }),
      0,
    ];
  },
});

// 角色：圆角描边标签（分类色）
export const CharacterMark = Mark.create({
  name: "character",
  addAttributes() {
    return {
      label: { default: "", parseHTML: (el) => el.getAttribute("data-label") || "", renderHTML: (a) => ({ "data-label": a.label }) },
      color: { default: CATEGORY_COLORS[0], parseHTML: (el) => el.getAttribute("data-color") || null, renderHTML: (a) => ({ "data-color": a.color }) },
      // 关联的角色 id（「提及章节」据此反查；改名不影响已有标记）
      refId: { default: "", parseHTML: (el) => el.getAttribute("data-ref") || "", renderHTML: (a) => ({ "data-ref": a.refId }) },
      // 自动高亮的呈现：underline = 下划线高亮（蓝本默认）；空 = 手动标记的描边标签
      format: { default: "", parseHTML: (el) => el.getAttribute("data-hlformat") || "", renderHTML: (a) => ({ "data-hlformat": a.format }) },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-mark='character']" }];
  },
  renderHTML({ HTMLAttributes }) {
    const color = HTMLAttributes["data-color"] as string | undefined;
    const format = HTMLAttributes["data-hlformat"] as string | undefined;
    // 1.6.0 #10：兜底色与分类默认色同源（CATEGORY_COLORS[0]），不再另写一份硬编码
    const c = color ?? CATEGORY_COLORS[0];
    // 自动高亮两种呈现：underline = 下划线高亮；only = 仅高亮（只改底色）
    const style =
      format === "underline"
        ? `color:${c};border:none;padding:0;text-decoration:underline;text-underline-offset:3px;text-decoration-color:${c};`
        : format === "only"
          ? `border:none;padding:0 2px;border-radius:2px;background:var(--hl-auto-soft,#F0E3B3);`
          : color ? `border-color: ${color}` : "";
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        "data-mark": "character",
        class: "mk-character",
        style,
      }),
      0,
    ];
  },
});

// 设定：圆角描边标签（固定设定色）
export const SettingMark = Mark.create({
  name: "setting",
  addAttributes() {
    return {
      label: { default: "", parseHTML: (el) => el.getAttribute("data-label") || "", renderHTML: (a) => ({ "data-label": a.label }) },
      // 关联的设定 id（「提及章节」据此反查）
      refId: { default: "", parseHTML: (el) => el.getAttribute("data-ref") || "", renderHTML: (a) => ({ "data-ref": a.refId }) },
      format: { default: "", parseHTML: (el) => el.getAttribute("data-hlformat") || "", renderHTML: (a) => ({ "data-hlformat": a.format }) },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-mark='setting']" }];
  },
  renderHTML({ HTMLAttributes }) {
    const format = HTMLAttributes["data-hlformat"] as string | undefined;
    const style =
      format === "underline"
        ? "border:none;padding:0;text-decoration:underline;text-underline-offset:3px;text-decoration-color:var(--setting);"
        : format === "only"
          ? "border:none;padding:0 2px;border-radius:2px;background:var(--hl-auto-soft,#F0E3B3);"
          : "";
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-mark": "setting", class: "mk-setting", style }),
      0,
    ];
  },
});

// 批注：右上角小角标，hover 显示内容
export const CommentMark = Mark.create({
  name: "comment",
  addAttributes() {
    return {
      text: { default: "", parseHTML: (el) => el.getAttribute("data-comment") || "", renderHTML: (a) => ({ "data-comment": a.text, title: a.text }) },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-mark='comment']" }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-mark": "comment", class: "mk-comment" }),
      0,
    ];
  },
});

// 状态：短标签胶囊
export const StatusMark = Mark.create({
  name: "status",
  addAttributes() {
    return {
      text: { default: "", parseHTML: (el) => el.getAttribute("data-status") || "", renderHTML: (a) => ({ "data-status": a.text }) },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-mark='status']" }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-mark": "status", class: "mk-status" }),
      0,
    ];
  },
});

export const MARK_EXTENSIONS = [Highlight, Foreshadow, CharacterMark, SettingMark, CommentMark, StatusMark];

/**
 * 1.5.0 P0：伏笔回收必须是**一次可整体撤销**的动作。
 *
 * 缺陷现场（QA qa-undo-half-140）：填坑标记由 EditorMenu 打一笔事务、
 * 埋坑「已回收」由 Writer 再打一笔事务 → 历史里两个条目。用户撤 1 次
 * 只回退埋坑侧，填坑 recovery=true 残留 = 半截配对，还会落盘、重开幸存，
 * 连续撤销甚至把此前已完成的其它配对一起撤坏。
 *
 * 修法：两侧合并成**同一个 ProseMirror 事务**（同章），或整体
 * addToHistory:false（跨章：埋坑在别章的工作稿里，本章这笔不进历史，
 * 撤销正文时不会留下半截配对）。本函数是同章合并的唯一入口。
 */
export interface RecoverPlan {
  /** 配对 id */
  id: string;
  /** 填坑选区（右键时的快照）。from >= to 表示位置失效，只改埋坑侧 */
  from: number;
  to: number;
  /** 埋坑所在章 = 当前章 */
  recoveredDoc: string;
  /** 填坑文字，写进埋坑 attrs 供反查 */
  recoveredText: string;
}

export interface RecoverResult {
  /** 是否找到并改写了埋坑处 */
  hitBury: boolean;
  /** 是否成功打上填坑标记 */
  markedFill: boolean;
}

/**
 * 在**一个事务**里同时改写埋坑（resolved=true + 回收位置）与填坑
 * （recovery=true + resolved=true，同一配对 id）。
 *
 * 只改 recovery !== true 的那一侧，避免把刚打上的填坑标记当成原伏笔
 * 二次改写（1.4.0 #5 口径）。返回是否命中，供调用方决定提示文案。
 */
export function recoverPairInTransaction(tr: Transaction, doc: PmNode, plan: RecoverPlan): RecoverResult {
  const type: MarkType | undefined = tr.doc.type.schema.marks.foreshadow;
  if (!type) return { hitBury: false, markedFill: false };
  let hitBury = false;
  // 先按原始 doc 收集区间：addMark 会切分文本节点，边遍历边改会漏 / 重复
  const buryRanges: { from: number; to: number; mark: PmMark }[] = [];
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    for (const m of node.marks) {
      if (m.type.name !== "foreshadow") continue;
      if (m.attrs.id !== plan.id || m.attrs.recovery === true) continue;
      buryRanges.push({
        from: pos,
        to: pos + node.nodeSize,
        mark: type.create({
          ...m.attrs,
          resolved: true,
          recoveredDoc: plan.recoveredDoc,
          recoveredText: plan.recoveredText,
        }),
      });
      hitBury = true;
    }
  });
  for (const r of buryRanges) tr.addMark(r.from, r.to, r.mark);
  let markedFill = false;
  if (plan.from < plan.to && plan.to <= tr.doc.content.size) {
    tr.addMark(plan.from, plan.to, type.create({ id: plan.id, resolved: true, recovery: true }));
    markedFill = true;
  }
  // 回收是「标记态变更」，不改一个字：不进输入合并组，保证一次 Ctrl+Z 整体回退
  tr.setMeta("addToHistory", true);
  tr.setMeta("foreshadowRecover", plan.id);
  return { hitBury, markedFill };
}
