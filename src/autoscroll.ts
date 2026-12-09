// 自动滚屏（蓝本口径）：输入换行 / 回车时，若光标接近可视区下缘，把编辑区往上滚一行。
//
// 只响应「换行 / 回车」两个时机（设置面板可选），不拦截滚轮、不切章
// —— 「滚动可上下切章」已按用户要求取消。
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { getWritingSettings } from "./writingSettings";

function scrollIfNeeded(view: { dom: Element; state: { selection: { from: number } }; coordsAtPos: (p: number) => { bottom: number } }) {
  requestAnimationFrame(() => {
    const w = getWritingSettings();
    const scroller = view.dom.closest(".editor-content") as HTMLElement | null;
    if (!scroller) return;
    const caret = view.coordsAtPos(view.state.selection.from);
    const box = scroller.getBoundingClientRect();
    // bottomSpace = 距底部多大比例时开始滚（蓝本默认 0.3）
    const threshold = box.top + box.height * (1 - w.bottomSpace);
    if (caret.bottom <= threshold) return;
    scroller.scrollTop += Math.max(0, caret.bottom - threshold + 8);
  });
}

export const AutoScroll = Extension.create({
  name: "autoScroll",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("autoScroll"),
        props: {
          handleKeyDown(view, event) {
            const w = getWritingSettings();
            // 回车时滚动 = 只响应 Enter；换行时滚动 = Enter 与软换行都响应
            if (event.key !== "Enter") return false;
            if (w.lineScroll === "enter" && event.shiftKey) return false;
            scrollIfNeeded(view);
            return false; // 不拦截输入
          },
          handleTextInput(view, _from, _to, _text) {
            const w = getWritingSettings();
            if (w.lineScroll !== "newline") return false;
            // 换行模式：软换行（文本把当前行撑到下一行）时也滚
            const before = view.coordsAtPos(view.state.selection.from).top;
            requestAnimationFrame(() => {
              const after = view.coordsAtPos(view.state.selection.from).top;
              if (after > before) scrollIfNeeded(view);
            });
            return false;
          },
        },
      }),
    ];
  },
});
