// 富文本正文（大纲内容区 / 设定内容用）
//
// 存 HTML：与纯文本入口是同一份数据（纯文本按行转段落，见 outline.ts 的 textToHtml）。
// 右键菜单与正文编辑区一致（用户 2026-12-07 定）。
// 一键排版在这里自带实现（与正文共用 src/editorTools.ts），面板只要把
// 角色 / 设定名单和「新建角色 / 新建设定 / 存入灵感箱」三个写 planning 的回调接上即可。
import { useEffect, useRef, useState } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import EditorMenu from "./EditorMenu";
import { MARK_EXTENSIONS } from "../marks";
import { formatEditor } from "../editorTools";
import type { CastCharacter, CastSetting } from "../roster";

interface Props {
  /** 富文本 HTML */
  value: string;
  onChange: (html: string) => void;
  placeholder?: string;
  readOnly?: boolean;
  /** 右键菜单用到的资料名单（只读编辑区不给菜单） */
  characters?: CastCharacter[];
  settings?: CastSetting[];
  /** 新建角色 / 设定：返回新条目 id（右键标记的 refId 一步到位，1.4.0 §2.5） */
  onNewCharacter?: (name: string) => string;
  onNewSetting?: (name: string) => string;
  onAddInspiration?: (text: string) => void;
  /** 1.8.5：选段投给 AI 助手 */
  onAskAi?: (text: string) => void;
}

export default function RichText({
  value,
  onChange,
  placeholder,
  readOnly,
  characters = [],
  settings = [],
  onNewCharacter,
  onNewSetting,
  onAddInspiration,
  onAskAi,
}: Props) {
  // 本地最后一次发出的内容：与 props 一致就不回写，避免打断输入
  const last = useRef(value);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);

  const notify = (text: string) => {
    setToast(text);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2000);
  };

  useEffect(
    () => () => {
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    },
    [],
  );

  const editor = useEditor({
    // 自定义 Mark 必须一起注册：右键菜单的伏笔 / 角色 / 设定 / 批注 / 状态 / 高亮都要用
    extensions: [
      StarterKit,
      Placeholder.configure({ placeholder: placeholder ?? "" }),
      ...MARK_EXTENSIONS,
    ],
    content: value || "",
    editable: !readOnly,
    onUpdate: ({ editor: ed }) => {
      const html = ed.getHTML();
      const next = html === "<p></p>" ? "" : html;
      last.current = next;
      onChange(next);
    },
  });

  useEffect(() => {
    editor?.setEditable(!readOnly);
  }, [editor, readOnly]);

  // 换了一份纲 / 别的窗口改了内容：只有与本地最后一次发出的不同才覆盖
  useEffect(() => {
    if (!editor) return;
    if (value === last.current) return;
    last.current = value;
    editor.commands.setContent(value || "", false);
  }, [editor, value]);

  function format() {
    if (!editor) return;
    const n = formatEditor(editor);
    notify(n === 0 ? "无需排版" : `排版完成，清理 ${n} 处`);
  }

  return (
    <>
      {!readOnly && (
        <EditorMenu
          editor={editor}
          target="outline"
          characters={characters}
          settings={settings}
          onNewCharacter={onNewCharacter}
          onNewSetting={onNewSetting}
          onAddInspiration={onAddInspiration}
          onAskAi={onAskAi}
          onFormat={format}
        />
      )}
      <EditorContent editor={editor} className="tw-richtext" />

      {toast && <div className="toast">{toast}</div>}
    </>
  );
}
