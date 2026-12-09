// 自动成对标点（用户 2026-12-06 定：只做引号与括号）
//
// 规则：
//   1. 输入左半（“ ‘ 「 『 （ 【 《）→ 自动补右半，光标停在中间
//   2. 有选区时输入左半 → 用这一对把选中的文字包起来，选区保持在文字上
//   3. 输入右半且光标后紧跟同一个右半 → 光标直接跳过，不重复输入
//
// 用 ProseMirror 的 handleTextInput 实现，走的是真实输入通道，
// 中文输入法上屏同样生效（不依赖 keydown）。

import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { getWritingSettings } from "./writingSettings";

// 引号 + 括号
export const PAIRS: Record<string, string> = {
  "“": "”",
  "‘": "’",
  "「": "」",
  "『": "』",
  "（": "）",
  "【": "】",
  "《": "》",
};

const CLOSERS = new Set(Object.values(PAIRS));

export const AutoPair = Extension.create({
  name: "autoPair",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("autoPair"),
        props: {
          handleTextInput(view, from, to, text) {
            if (!getWritingSettings().autoQuote) return false;
            const { state } = view;
            const open = PAIRS[text];

            if (open) {
              const tr = state.tr;
              if (from === to) {
                // 无选区：补右半，光标放中间
                tr.insertText(text + open, from, to);
                tr.setSelection(TextSelection.create(tr.doc, from + text.length));
              } else {
                // 有选区：整段包起来，选区落在被包住的文字上
                const selected = state.doc.textBetween(from, to, "\n");
                tr.insertText(text + selected + open, from, to);
                const start = from + text.length;
                tr.setSelection(TextSelection.create(tr.doc, start, start + selected.length));
              }
              view.dispatch(tr);
              return true;
            }

            if (CLOSERS.has(text)) {
              // 光标后已经是同一个右半：跳过，不重复输入
              const after = state.doc.textBetween(to, to + text.length);
              if (after === text) {
                const tr = state.tr.setSelection(
                  TextSelection.create(state.doc, to + text.length),
                );
                view.dispatch(tr);
                return true;
              }
            }

            return false;
          },
        },
      }),
    ];
  },
});

export default AutoPair;
