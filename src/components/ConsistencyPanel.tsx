// 一致性检查：写作页顶栏入口，点开即用浮层显示结果（AI 助手里不再放这项）
//
// 1.5.0 A10：范围可选（当前章 / 本卷 / 全书），文案如实说明「只送检开头一段」；
// 1.5.0 C3：结果可一键复制带走。
import { useCallback, useEffect, useState } from "react";
import { aiChatAuto, aiChatInProject } from "../api/client";
import { useAiState } from "../api/ai";
import { errText } from "../errors";

export type ConsistencyScope = "chapter" | "group" | "whole";

/** 单次送检的正文字数上限（超出部分不送，界面如实标注） */
export const CONSISTENCY_LIMIT = 3000;

interface Props {
  /** 兜底上下文（角色 / 设定等），范围正文由 loadContext 现取 */
  context: string;
  /** 按范围取正文；返回纯文本，本组件负责截断 */
  loadContext: (scope: ConsistencyScope, groupId: string) => Promise<string>;
  groups: { id: string; title: string }[];
  /** 当前章所属卷（打开「本卷」时默认选它） */
  currentGroupId?: string | null;
  /** 1.9.0：当前章页签——有它才走「后端补上下文」的新路由 */
  projectId?: string;
  currentDocId?: string | null;
  onClose: () => void;
}

function scopeLabel(scope: ConsistencyScope): string {
  return scope === "chapter" ? "当前章" : scope === "group" ? "本卷" : "全书";
}

export default function ConsistencyPanel({
  context, loadContext, groups, currentGroupId, projectId, currentDocId, onClose,
}: Props) {
  const [scope, setScope] = useState<ConsistencyScope>("chapter");
  const [groupId, setGroupId] = useState<string>(
    () => (currentGroupId && groups.some((g) => g.id === currentGroupId) ? currentGroupId : groups[0]?.id ?? ""),
  );
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  /** 改范围后点「重新检查」自增，触发重跑 */
  const [runId, setRunId] = useState(0);
  const { available, tip } = useAiState();

  const run = useCallback(async () => {
    if (!available) {
      setText(tip || "请先接入 API");
      setBusy(false);
      return;
    }
    setBusy(true);
    setCopied(null);
    setText("");
    try {
      const body = await loadContext(scope, groupId);
      const sliced = body.slice(0, CONSISTENCY_LIMIT);
      setTruncated(body.length > CONSISTENCY_LIMIT);
      const parts = [
        `【${scopeLabel(scope)}正文（前 ${CONSISTENCY_LIMIT} 字）】`,
        sliced || "（暂无正文）",
        context.trim() ? `【其它上下文】\n${context}` : "",
      ].filter(Boolean);
      const messages = [
        { role: "system", content: "你是「故事编织者」的一致性检查助手，用简体中文回答。" },
        {
          role: "user",
          content: `请检查下面作品内容的一致性（人名、设定、时间线、前后矛盾），列出发现的问题，没问题的部分写「无」。\n\n${parts.join("\n")}`,
        },
      ];
      // 1.9.0：检查「当前章」时由后端补这一章的角色/设定/章纲（本卷/全书仍走老路子，
      // 那时上下文不是「一章」的，硬套会给出错位的资料）
      const r =
        scope === "chapter" && projectId && currentDocId
          ? await aiChatInProject(projectId, currentDocId, messages, { timeoutMs: 180_000 })
          : await aiChatAuto(messages, 180_000);
      const note = truncated ? `（本次只送检前 ${CONSISTENCY_LIMIT} 字，结论仅覆盖这一段）\n\n` : "";
      setText(note + (r.content || "（无返回内容）"));
    } catch (e) {
      setText(`检查失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
    // loadContext / context 由父级按当前章重建，这里只在「打开 / 换范围 / 点重新检查」时跑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [available, tip, scope, groupId, runId]);

  useEffect(() => {
    void run();
  }, [run]);

  async function copyResult() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied("已复制");
    } catch {
      setCopied("复制失败，请在结果框里手动选中复制");
    }
    window.setTimeout(() => setCopied(null), 2400);
  }

  const failed = text.startsWith("检查失败") || text.startsWith("请先接入");

  return (
    <div className="modal-mask" onMouseDown={onClose}>
      <div className="cons-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="cons-head">
          <span>一致性检查</span>
          <span className="cons-note">AI 生成，仅供参考</span>
          <button className="tw-icon-btn" title="关闭" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="cons-scope">
          <label>
            范围
            <select value={scope} onChange={(e) => setScope(e.target.value as ConsistencyScope)} disabled={busy}>
              <option value="chapter">当前章</option>
              {groups.length > 0 && <option value="group">本卷 / 集 / 幕</option>}
              <option value="whole">全书</option>
            </select>
          </label>
          {scope === "group" && (
            <label>
              选择卷
              <select value={groupId} onChange={(e) => setGroupId(e.target.value)} disabled={busy}>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button className="tw-btn" disabled={busy || !available} onClick={() => setRunId((v) => v + 1)}>
            {busy ? "检查中…" : "重新检查"}
          </button>
          <span className="cons-limit">
            只送检{scopeLabel(scope)}正文的前 {CONSISTENCY_LIMIT} 字{truncated ? "（已截断）" : ""}
          </span>
        </div>

        <div className="cons-body">
          {busy ? (
            "检查中…"
          ) : (
            <textarea value={text} onChange={(e) => setText(e.target.value)} readOnly={!text || failed} />
          )}
        </div>
        <div className="cons-foot">
          {copied && <span className="cons-limit">{copied}</span>}
          <button className="tw-btn" disabled={busy || !text || failed} onClick={() => void copyResult()}>
            复制结果
          </button>
          <button className="btn-primary" onClick={onClose}>
            知道了
          </button>
        </div>
      </div>
    </div>
  );
}
