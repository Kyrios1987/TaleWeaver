// 分屏对照的右栏（文档 02 §7.2，用户 2026-12-07 定：对照栏只读）
// 只做「看」：不挂 AutoPair / AutoScroll / 占位符 / 自动标记 / 右键菜单，不产生保存。
import { useEffect, useMemo, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { api } from "../api/client";
import { fromBackend } from "../document";
import { MARK_EXTENSIONS } from "../marks";

export interface CompareChapter {
  id: string;
  title: string;
  groupName: string | null;
}

interface Props {
  projectId: string;
  docId: string;
  chapters: CompareChapter[];
  /** 当前正在写的章：下拉里禁用，避免对照自己 */
  currentId?: string | null;
  onPick: (id: string) => void;
  onClose: () => void;
}

export default function ComparePane({ projectId, docId, chapters, currentId, onPick, onClose }: Props) {
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");

  // 只读实例：editable=false，且不挂任何会影响正文的扩展
  const editor = useEditor({
    editable: false,
    extensions: [StarterKit, ...MARK_EXTENSIONS],
    content: null,
  });

  useEffect(() => {
    let alive = true;
    setState("loading");
    api
      .loadWork(projectId, docId)
      .then((w) => {
        if (!alive || !editor) return;
        // 后端读不出来时会返回 recovery=true 的临时空稿，这里按「读不出」处理，别静默显示空白
        if (w.recovery) {
          setState("failed");
          return;
        }
        // 第二个参数 false = 不派发 update，避免任何保存链路被触发。
        // fromBackend 的 TiptapNode 比 Tiptap 的 JSONContent 更宽松（marks 为 unknown[]），
        // 与 Editor.tsx 的 initialContent 同一处理方式：交给 Tiptap 自己按 schema 解析。
        editor.commands.setContent(fromBackend(w.document) as never, false);
        setState("ready");
      })
      .catch(() => {
        if (alive) setState("failed");
      });
    return () => {
      alive = false;
    };
  }, [projectId, docId, editor]);

  // 按卷分组做 optgroup；没有卷的归到「未归属」
  const groups = useMemo(() => {
    const order: string[] = [];
    const bucket = new Map<string, CompareChapter[]>();
    for (const c of chapters) {
      const label = c.groupName ?? "未归属";
      if (!bucket.has(label)) {
        bucket.set(label, []);
        order.push(label);
      }
      bucket.get(label)!.push(c);
    }
    return order.map((label) => ({ label, items: bucket.get(label)! }));
  }, [chapters]);

  return (
    <aside className="compare-pane">
      <div className="cp-head">
        <span className="cp-label">对照</span>
        <select value={docId} onChange={(e) => onPick(e.target.value)} title="选择对照哪一章">
          {groups.map((g) => (
            <optgroup key={g.label} label={g.label}>
              {g.items.map((c) => (
                <option key={c.id} value={c.id} disabled={c.id === currentId}>
                  {c.title}
                  {c.id === currentId ? "（正在写）" : ""}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <button className="cp-close" title="关闭对照栏" onClick={onClose}>
          ✕
        </button>
      </div>
      <div className="cp-body editor-content">
        {state === "ready" ? (
          <EditorContent editor={editor} />
        ) : (
          <div className="cp-tip">{state === "loading" ? "加载中…" : "读不出这一章"}</div>
        )}
      </div>
    </aside>
  );
}
