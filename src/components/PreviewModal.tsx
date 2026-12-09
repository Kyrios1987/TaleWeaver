// 成稿预览：按导出格式渲染（与后端导出共用同一份剧本排版行）
// 剧本作品：场次标题 / 结构字段 / 动作 / 人物名居中 / 台词缩进 / 转场右对齐 / 提示
// 小说与动漫：正文段落

import { useEffect, useState } from "react";
import { api } from "../api/client";
import { errText } from "../errors";

export type PreviewScope = "chapter" | "group" | "whole";

interface Line {
  role: "heading" | "meta" | "action" | "character" | "dialogue" | "transition" | "note";
  text: string;
}

interface Section {
  group: string | null;
  title: string;
  lines: Line[];
}

interface Props {
  projectId: string;
  currentDoc: string | null;
  groups: { id: string; title: string }[];
  scope?: PreviewScope;
  /** 打开时预选的卷（1.5.0 C5：导出弹窗里选了哪一卷，预览就跟着那一卷） */
  initialGroupId?: string;
  onClose: () => void;
}

export default function PreviewModal({ projectId, currentDoc, groups, scope, initialGroupId, onClose }: Props) {
  const [granularity, setGranularity] = useState<PreviewScope>(scope ?? "chapter");
  const [groupId, setGroupId] = useState(
    () => (initialGroupId && groups.some((g) => g.id === initialGroupId) ? initialGroupId : groups[0]?.id ?? ""),
  );
  const [sections, setSections] = useState<Section[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const target =
      granularity === "chapter" ? currentDoc ?? undefined : granularity === "group" ? groupId : undefined;
    api
      .preview(projectId, granularity, target)
      .then((r) => {
        if (cancelled) return;
        setSections((r.sections ?? []) as Section[]);
        setLoading(false);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(errText(e));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, granularity, groupId, currentDoc]);

  return (
    // 1.5.0 A8：预览是叠在导出弹窗之上的第二层，点预览遮罩只关预览，
    // 事件不能再冒到下层导出弹窗的遮罩上（否则连带把导出也关了）。
    <div
      className="modal-mask"
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
    >
      <div className="modal pv-modal" onClick={(e) => e.stopPropagation()}>
        <h2>成稿预览</h2>

        <div className="pv-scope">
          <label>
            范围
            <select
              value={granularity}
              onChange={(e) => setGranularity(e.target.value as PreviewScope)}
            >
              <option value="chapter">当前场 / 章 / 集</option>
              {groups.length > 0 && <option value="group">按卷 / 集 / 幕</option>}
              <option value="whole">整本</option>
            </select>
          </label>
          {granularity === "group" && (
            <label>
              选择卷 / 集 / 幕
              <select value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.title}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        <div className="pv-paper">
          {loading && <div className="pv-hint">生成中…</div>}
          {error && <div className="form-error">{error}</div>}
          {!loading && !error && sections && sections.length === 0 && (
            <div className="pv-hint">没有可预览的内容</div>
          )}
          {!loading &&
            !error &&
            sections?.map((section, si) => (
              <div key={si} className="pv-section">
                {section.group && <div className="pv-group">{section.group}</div>}
                {section.lines.length === 0 ? (
                  <div className="pv-hint">（这一场还没有内容）</div>
                ) : (
                  section.lines.map((line, li) => (
                    <div key={li} className={`pv-line pv-${line.role}`}>
                      {line.role === "note" ? `（${line.text}）` : line.text}
                    </div>
                  ))
                )}
              </div>
            ))}
        </div>

        <div className="modal-actions">
          <button className="btn-primary" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
