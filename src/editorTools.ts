// 一键排版：正文编辑区（views/Writer.tsx）与大纲 / 设定内容区（components/RichText.tsx）共用，
// 保证「大纲编辑区右键与正文完全一致」（用户 2026-12-07 定）。
// AI 能力不在这里：右键 AI 已移除（用户 2026-12-07 定），入口走 AI 助手面板等。
import type { Editor } from "@tiptap/react";
import { getWritingSettings } from "./writingSettings";

/**
 * 一键排版（文档 04 第 4 / 9 节）：
 * 删掉空白段落、去掉每段首尾多余空格与全角空格。不改正文文字本身。
 * 返回清理的处数（0 = 无需排版）。
 */
export function formatEditor(editor: Editor): number {
  const { stripEmptyLines, stripSpaces } = getWritingSettings();
  const ranges: [number, number][] = [];
  editor.state.doc.descendants((node, pos) => {
    if (stripEmptyLines && node.type.name === "paragraph" && node.content.size === 0) {
      ranges.push([pos, pos + node.nodeSize]);
      return;
    }
    if (!stripSpaces || !node.isTextblock) return;
    const first = node.firstChild;
    if (first?.isText) {
      const m = first.text?.match(/^[\s\u3000]+/);
      if (m) ranges.push([pos + 1, pos + 1 + m[0].length]);
    }
    const lastChild = node.lastChild;
    if (lastChild?.isText) {
      const m = lastChild.text?.match(/[\s\u3000]+$/);
      if (m) ranges.push([pos + node.nodeSize - 1 - m[0].length, pos + node.nodeSize - 1]);
    }
  });
  if (ranges.length === 0) return 0;
  // 先按起点排序并合并重叠 / 相邻区间：
  // 段落只有一个文本节点时，首尾空白会命中同一段两次，不合并就会重复删除、把位置删越界。
  const merged: [number, number][] = [];
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  // 从后往前删，位置不会串
  let tr = editor.state.tr;
  for (let i = merged.length - 1; i >= 0; i -= 1) tr = tr.delete(merged[i][0], merged[i][1]);
  editor.view.dispatch(tr);
  return merged.length;
}
