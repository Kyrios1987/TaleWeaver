// 智能提取（照蓝图）：章纲 / 角色两档，范围 = 当前章 / 自定义章，结果可编辑，保存时选覆盖或追加。
// 所有「剩余次数 / 消耗机会 / 积分」等平台文案一律不显示。
import { useMemo, useState } from "react";
import { aiChatAuto } from "../api/client";
import { useAiState } from "../api/ai";
import { errText } from "../errors";
import { cleanNode, joinedText } from "./panels/shared";
import { normalizeOutline, setOutlineBody, textToHtml } from "../outline";
import type { Character, DocumentSummary, ManuscriptGroup, Planning } from "../types";

interface Props {
  projectId: string;
  groups: ManuscriptGroup[];
  documents: DocumentSummary[];
  currentDocId?: string | null;
  planning: Planning;
  update: (next: Planning) => void;
  onClose: () => void;
}

type Tab = "outline" | "character";

export default function ExtractPanel({ projectId, groups, documents, currentDocId, planning, update, onClose }: Props) {
  const [tab, setTab] = useState<Tab>("outline");
  const [range, setRange] = useState<"current" | "custom">("current");
  const [picked, setPicked] = useState<Set<string>>(new Set(currentDocId ? [currentDocId] : []));
  const [result, setResult] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [confirm, setConfirm] = useState<"overwrite" | "append" | null>(null);
  const { available, tip } = useAiState();

  const targetId = range === "current" ? currentDocId : (documents.find((d) => picked.has(d.id))?.id ?? currentDocId);
  const targetTitle = documents.find((d) => d.id === targetId)?.title ?? "未选章节";
  const chosenIds = range === "current" ? (currentDocId ? [currentDocId] : []) : documents.filter((d) => picked.has(d.id)).map((d) => d.id);

  const currentOutline = useMemo(() => normalizeOutline(planning.outline), [planning.outline]);
  const hasTarget = tab === "outline"
    ? Boolean(targetId && (currentOutline.chapters?.[targetId] ?? "").trim())
    : (planning.characters ?? []).length > 0;

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  async function extract() {
    if (!available || busy || chosenIds.length === 0) return;
    setBusy(true);
    setMsg("");
    try {
      const context = await joinedText(projectId, chosenIds);
      if (!context.trim()) {
        setMsg("所选章节还没有正文可提取");
        return;
      }
      const prompt = tab === "outline"
        ? `请从下面内容中提取该章的章纲，每行一条，一句话概括本章核心（不要编号）。\n\n${context}`
        : `请从下面内容中提取出场角色的小传。每个角色一段：第一行写「姓名」，之后写身份、性格、动机。\n\n${context}`;
      const r = await aiChatAuto(
        [
          { role: "system", content: "你是「故事编织者」的 AI 写作助手，回答用简体中文。" },
          { role: "user", content: prompt },
        ],
        // 1.9.0：可能一次送多章，给 180s
        180_000,
      );
      setResult(r.content || "（无返回内容）");
    } catch (e) {
      setMsg(`提取失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  function save(mode: "overwrite" | "append") {
    const lines = result.split("\n").map((s) => s.trim()).filter(Boolean);
    if (lines.length === 0) return setMsg("没有可保存的内容");
    if (tab === "outline") {
      if (!targetId) return setMsg("请先选一章");
      const body = lines.map(cleanNode).filter(Boolean).join("\n");
      const old = currentOutline.chapters?.[targetId] ?? "";
      const html = mode === "overwrite" ? textToHtml(body) : `${old}${textToHtml(body)}`;
      update({ ...planning, outline: setOutlineBody(currentOutline, `c:${targetId}`, html) });
      setMsg(`已${mode === "overwrite" ? "覆盖" : "追加"}到「${targetTitle}」的章纲`);
    } else {
      // 1.4.0（R3 拍板）：智能提取的角色一律进「未分类」，不再拦截「先新建分类」
      const blocks = result.split(/\n\s*\n/).map((b) => b.split("\n").map((s) => s.trim()).filter(Boolean)).filter((b) => b.length);
      const fresh: Character[] = blocks.map((b) => {
        const name = b[0].replace(/^(?:名称|姓名|角色)\s*[：:]\s*/, "").replace(/^【[^】]*】\s*/, "").trim().slice(0, 30) || "新角色";
        return {
          id: crypto.randomUUID(),
          name,
          categoryId: undefined,
          aliases: [{ text: name, type: "本名" as const }],
          bio: b.slice(1).join("\n"),
          fields: {},
        };
      });
      update({ ...planning, characters: mode === "overwrite" ? fresh : [...(planning.characters ?? []), ...fresh] });
      setMsg(`已${mode === "overwrite" ? "覆盖" : "追加"} ${fresh.length} 个角色`);
    }
    setConfirm(null);
  }

  const grouped = groups.map((g) => ({ g, docs: documents.filter((d) => d.group_id === g.id) }));
  const loose = documents.filter((d) => !groups.some((g) => g.id === d.group_id));

  return (
    <div className="modal-mask" onMouseDown={onClose}>
      <div className="ex-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="ex-head">
          <span>智能提取</span>
          <button className="tw-icon-btn" title="关闭" onClick={onClose}>✕</button>
        </div>
        <div className="ex-body">
          <div className="ex-left">
            <div className="ex-tabs">
              <button className={tab === "outline" ? "active" : ""} onClick={() => { setTab("outline"); setResult(""); }}>章纲</button>
              <button className={tab === "character" ? "active" : ""} onClick={() => { setTab("character"); setResult(""); }}>角色</button>
            </div>
            <div className="ex-range">
              <button className={range === "current" ? "active" : ""} onClick={() => setRange("current")}>当前章</button>
              <button className={range === "custom" ? "active" : ""} onClick={() => setRange("custom")}>自定义章</button>
            </div>
            <div className="ex-range-note">
              {range === "current" ? `提取章节：${targetTitle}` : `已选 ${picked.size} 章`}
            </div>
            {range === "custom" && (
              <div className="ex-chapters">
                <div className="ex-quick">
                  <button onClick={() => setPicked(new Set(documents.slice(-5).map((d) => d.id)))}>最新5章</button>
                  <button onClick={() => setPicked(new Set(documents.slice(-10).map((d) => d.id)))}>最新10章</button>
                  <button onClick={() => setPicked(new Set(documents.map((d) => d.id)))}>全选</button>
                </div>
                {grouped.map(({ g, docs }) => (
                  <div key={g.id} className="ex-group">
                    <div className="ex-group-title">{g.title} <span>{docs.length}章</span></div>
                    {docs.map((d) => (
                      <label key={d.id} className="ex-chapter">
                        <input type="checkbox" checked={picked.has(d.id)} onChange={() => toggle(d.id)} />
                        <span>{d.title}</span>
                      </label>
                    ))}
                  </div>
                ))}
                {loose.map((d) => (
                  <label key={d.id} className="ex-chapter">
                    <input type="checkbox" checked={picked.has(d.id)} onChange={() => toggle(d.id)} />
                    <span>{d.title}</span>
                  </label>
                ))}
              </div>
            )}
            <div className="ex-left-foot">
              <button className="btn-primary" disabled={!available || busy || chosenIds.length === 0} title={available ? "提取" : tip} onClick={() => void extract()}>
                {busy ? "提取中…" : "提取"}
              </button>
            </div>
          </div>
          <div className="ex-right">
            {result ? (
              <>
                <textarea className="ex-result" value={result} onChange={(e) => setResult(e.target.value)} spellCheck={false} />
                <div className="ex-save-row">
                  <span className="ex-target">保存到：{tab === "outline" ? `「${targetTitle}」章纲` : "角色列表"}</span>
                  <button className="btn-primary" onClick={() => (hasTarget ? setConfirm("overwrite") : save("append"))}>保存</button>
                </div>
              </>
            ) : (
              <div className="ex-empty">选择范围后点左下角「提取」，结果会显示在这里。</div>
            )}
            {msg && <div className="ex-msg">{msg}</div>}
          </div>
        </div>
        {confirm && (
          <div className="ex-confirm">
            <div className="ex-confirm-box">
              <div className="ex-confirm-title">目标位置已有内容</div>
              <p>请选择「覆盖」原有内容，还是把提取结果「追加」到后面。</p>
              <div className="ex-confirm-ops">
                <button onClick={() => setConfirm(null)}>取消</button>
                <button onClick={() => save("append")}>追加</button>
                <button className="btn-primary" onClick={() => save("overwrite")}>覆盖</button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
