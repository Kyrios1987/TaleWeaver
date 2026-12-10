// 一致性检查：写作页顶栏入口，点开即用浮层显示结果（AI 助手里不再放这项）
//
// 1.5.0 A10：范围可选（当前章 / 本卷 / 全书），文案如实说明「只送检开头一段」；
// 1.5.0 C3：结果可一键复制带走。
import { useCallback, useState } from "react";
import { aiChatAuto, aiChatInProject } from "../api/client";
import { useAiState } from "../api/ai";
import { errText } from "../errors";

export type ConsistencyScope = "chapter" | "group" | "whole";

/** 单次送检的正文字数上限（超出部分不送，界面如实标注） */
/**
 * 单段送检上限（字）。注意这是「每一段」的上限，不是整章的——
 * 以前是整章只送前 3000 字、后面直接扔掉（用户 2026-12-11 反馈：这样根本盖不住整章）。
 * 现在按段落切段，逐段请求，结果按段拼回去。
 */
export const CONSISTENCY_CHUNK = 3000;

/** 按段落切分正文，每段尽量不超过 limit；单段本身超限时才硬切。 */
export function splitForConsistency(body: string, limit = CONSISTENCY_CHUNK): string[] {
  const text = body.trim();
  if (!text) return [];
  const out: string[] = [];
  let buf = "";
  for (const raw of text.split(/\n+/)) {
    const piece = raw.trim();
    if (!piece) continue;
    if (piece.length > limit) {
      if (buf) {
        out.push(buf);
        buf = "";
      }
      for (let i = 0; i < piece.length; i += limit) out.push(piece.slice(i, i + limit));
      continue;
    }
    if (buf && buf.length + piece.length + 1 > limit) {
      out.push(buf);
      buf = piece;
    } else {
      buf = buf ? `${buf}\n${piece}` : piece;
    }
  }
  if (buf) out.push(buf);
  return out;
}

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
  const [copied, setCopied] = useState<string | null>(null);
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
      const chunks = splitForConsistency(body);
      if (!chunks.length) {
        setText("（暂无正文）");
        return;
      }
      // 逐段送检：段数多时先把进度写进结果框，用户知道在跑而不是卡住。
      // 某一段失败不影响其它段——把失败原因写在它自己那一节里，别整篇报废。
      const system = "你是「故事编织者」的一致性检查助手，用简体中文回答。";
      const sections: string[] = [];
      for (let i = 0; i < chunks.length; i++) {
        setText(`正在检查：第 ${i + 1}/${chunks.length} 段（全文 ${body.length} 字）…`);
        const head =
          `【${scopeLabel(scope)}正文 第 ${i + 1}/${chunks.length} 段】` +
          (chunks.length > 1 ? "（这是分段的其中一段，只就本段内容回答）" : "");
        const parts = [
          head,
          chunks[i],
          context.trim() ? `【其它上下文】\n${context}` : "",
        ].filter(Boolean);
        const messages = [
          { role: "system", content: system },
          {
            role: "user",
            content: `请检查下面作品内容的一致性（人名、设定、时间线、前后矛盾），列出发现的问题，没问题的部分写「无」。\n\n${parts.join("\n")}`,
          },
        ];
        try {
          // 1.9.0：检查「当前章」时由后端补这一章的角色/设定/章纲（本卷/全书仍走老路子，
          // 那时上下文不是「一章」的，硬套会给出错位的资料）
          const r =
            scope === "chapter" && projectId && currentDocId
              ? await aiChatInProject(projectId, currentDocId, messages, { timeoutMs: 180_000 })
              : await aiChatAuto(messages, 180_000);
          const text = (r.content || "（无返回内容）").trim();
          sections.push(chunks.length > 1 ? `— 第 ${i + 1}/${chunks.length} 段 —\n${text}` : text);
        } catch (e) {
          const why = errText(e);
          sections.push(
            chunks.length > 1
              ? `— 第 ${i + 1}/${chunks.length} 段 —\n（本段检查失败：${why}）`
              : `检查失败：${why}`,
          );
        }
      }
      setText(sections.join("\n\n"));
    } catch (e) {
      setText(`检查失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
    // loadContext / context 由父级按当前章重建；这里只由「开始检查」按钮显式触发，
    // 不在打开面板或切范围时自动跑（用户 2026-12-11 反馈：切一下范围就开跑，很吵）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [available, tip, scope, groupId]);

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
          <button className="tw-btn" disabled={busy || !available} onClick={() => void run()}>
            {busy ? "检查中…" : text ? "重新检查" : "开始检查"}
          </button>
          <span className="cons-limit">
            只送检{scopeLabel(scope)}正文（按段落切段，每段不超过 {CONSISTENCY_CHUNK} 字）
          </span>
        </div>

        <div className="cons-body">
          {busy ? (
            "检查中…"
          ) : (
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              readOnly={!text || failed}
              placeholder="选好检查范围后点「开始检查」。"
            />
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
