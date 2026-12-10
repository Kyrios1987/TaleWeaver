import { useState } from "react";
import type { RefObject } from "react";
import { api } from "../api/client";
import { useAiState } from "../api/ai";
import { errText } from "../errors";
import { scanTypos, scanSentences, scanSettingUsage } from "../proofread";
import type { ProofResult } from "../proofread";
import type { Character, Setting } from "../types";
import type { EditorHandle } from "./Editor";

interface Props {
  text: string;
  characters: Character[];
  settings: Setting[];
  editorRef: RefObject<EditorHandle>;
  aiContext: string;
}

const KIND_LABEL: Record<ProofResult["kind"], string> = {
  typo: "错别字",
  sentence: "病句",
  setting: "设定比对",
};

function replaceAll(editor: EditorHandle["editor"] | undefined, oldText: string, newText: string): number {
  if (!editor || !oldText || oldText === newText) return 0;
  const matches: { from: number; to: number }[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text) {
      let idx = node.text.indexOf(oldText);
      while (idx !== -1) {
        matches.push({ from: pos + idx, to: pos + idx + oldText.length });
        idx = node.text.indexOf(oldText, idx + oldText.length);
      }
    }
    return true;
  });
  // 1.5.0 C4：所有命中合并成一个事务 —— 原来逐处 chain().run() 会产生 N 个历史条目，
  // 用户 Ctrl+Z 一次只撤掉一处，以为「替换没生效」。
  editor
    .chain()
    .focus()
    .command(({ tr }) => {
      for (let i = matches.length - 1; i >= 0; i--) {
        const m = matches[i];
        tr.insertText(newText, m.from, m.to);
      }
      return true;
    })
    .run();
  return matches.length;
}

function runLocal(text: string, characters: Character[], settings: Setting[], checks: Set<string>): ProofResult[] {
  const results: ProofResult[] = [];
  if (checks.has("typo")) results.push(...scanTypos(text));
  if (checks.has("sentence")) results.push(...scanSentences(text));
  if (checks.has("setting")) results.push(...scanSettingUsage(text, characters, settings));
  return results;
}

export default function ProofreadPanel({ text, characters, settings, editorRef, aiContext }: Props) {
  const [mode, setMode] = useState<"local" | "ai">("local");
  const [checks, setChecks] = useState<Set<string>>(new Set(["typo", "sentence", "setting"]));
  const [results, setResults] = useState<ProofResult[] | null>(null);
  const [toast, setToast] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiText, setAiText] = useState("");

  function toggleCheck(k: string) {
    setChecks((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  }

  function runLocalCheck() {
    // 1.5.0 C4：一项都没勾时不能装作「未发现问题」，那会让人以为正文很干净
    if (checks.size === 0) {
      setResults(null);
      setToast("请至少勾选一项检查内容");
      return;
    }
    setResults(runLocal(text, characters, settings, checks));
    setToast("");
  }

  function apply(r: ProofResult) {
    const editor = editorRef.current?.editor;
    const n = replaceAll(editor, r.text, r.suggest);
    setToast(n > 0 ? `已替换 ${n} 处` : "未找到可替换内容");
    // 用编辑器当前文本重新扫描，保持结果实时
    const fresh = editor?.getText() ?? text;
    setResults(runLocal(fresh, characters, settings, checks));
  }

  async function runAi() {
    // 1.5.0 C4：同本地模式，未勾选任何检查项先提示，不发请求
    if (checks.size === 0) {
      setAiText("");
      setToast("请至少勾选一项检查内容");
      return;
    }
    setAiLoading(true);
    setAiText("");
    setToast("");
    // 1.5.0 B4：提示词按勾选裁剪 —— 原来固定三段，勾掉也照查，勾选框形同虚设
    const tasks: string[] = [];
    if (checks.has("typo")) tasks.push(`${tasks.length + 1}. 错别字：格式「错误词 → 正确词」。`);
    if (checks.has("sentence")) tasks.push(`${tasks.length + 1}. 病句：格式「原句摘录：问题 + 改写建议」。`);
    if (checks.has("setting")) tasks.push(`${tasks.length + 1}. 设定集比对：正文与设定集不一致、写错名、设定冲突之处。`);
    const prompt = [
      `你是小说校对助手。请对下面正文做校对，只检查以下 ${tasks.length} 项，分条列出（没有问题的项写「无」）：`,
      ...tasks,
      "不要检查未列出的方面。只报告确有把握的问题，不要为了凑数硬挑。",
      "",
      aiContext,
    ].join("\n");
    try {
      const r = await api.aiChat(
        [
          { role: "system", content: "你是专业的中文小说校对助手，回答用简体中文。" },
          { role: "user", content: prompt },
        ],
        // 1.9.0：校对常整章送检，180s（此前不传 = 不设超时）
        undefined,
        undefined,
        180_000,
      );
      setAiText(r.content || "（无返回内容）");
    } catch (e) {
      const msg = errText(e);
      setAiText(msg.includes("尚未接入") ? "请先在 AI 助手面板接入 API。" : `出错：${msg}`);
    } finally {
      setAiLoading(false);
    }
  }

  // AI 插件停用 / 未接入 API：AI 模式与「AI 校对」按钮统一置灰并提示
  const { available: aiAvailable, tip: aiTip } = useAiState();

  const CHECK_ITEMS = [
    { key: "typo", label: "错别字" },
    { key: "sentence", label: "病句" },
    { key: "setting", label: "设定比对" },
  ];

  return (
    <div className="panel-list proofread">
      <div className="mode-row">
        <button className={`mode-btn ${mode === "local" ? "active" : ""}`} onClick={() => setMode("local")}>
          本地
        </button>
        <button
          className={`mode-btn ${mode === "ai" ? "active" : ""}`}
          disabled={!aiAvailable}
          title={aiAvailable ? "AI 校对" : aiTip}
          onClick={() => setMode("ai")}
        >
          ✨ AI
        </button>
      </div>

      <div className="check-row">
        {CHECK_ITEMS.map((c) => (
          <label key={c.key} className="check-inline">
            <input type="checkbox" checked={checks.has(c.key)} onChange={() => toggleCheck(c.key)} />
            {c.label}
          </label>
        ))}
      </div>
      {/* 1.5.0 C4 / B4：勾选对两种模式都生效，明说一句免得用户以为 AI 不受勾选约束 */}
      <div className="proof-check-hint">
        {checks.size === 0 ? "未勾选任何检查项" : `本次只检查：${CHECK_ITEMS.filter((c) => checks.has(c.key)).map((c) => c.label).join("、")}（本地与 AI 都按此裁剪）`}
      </div>

      {mode === "local" ? (
        <>
          <button className="btn-primary" onClick={runLocalCheck}>
            开始校对
          </button>
          {results !== null && results.length === 0 && (
            <div className="empty-mini">未发现明显问题（本地规则有限，AI 校对更全面）</div>
          )}
          {results !== null &&
            results.map((r, i) => (
              <div key={i} className={`proof-item ${r.kind}`}>
                <div className="proof-head">
                  <span className="proof-kind">{KIND_LABEL[r.kind]}</span>
                  {r.note && <span className="proof-note">{r.note}</span>}
                </div>
                <div className="proof-text">
                  <span className="proof-from">{r.text}</span>
                  <span className="proof-arrow">→</span>
                  <span className="proof-to">{r.suggest}</span>
                </div>
                {r.kind === "typo" && (
                  <button className="proof-apply" onClick={() => apply(r)}>
                    替换
                  </button>
                )}
              </div>
            ))}
        </>
      ) : (
        <>
          <button
            className="btn-primary"
            onClick={runAi}
            disabled={aiLoading || !aiAvailable}
            title={aiAvailable ? "AI 校对" : aiTip}
          >
            {aiLoading ? "AI 校对中…" : "AI 校对"}
          </button>
          {aiText && <pre className="ai-proof-text">{aiText}</pre>}
        </>
      )}

      {toast && <div className="proof-toast">{toast}</div>}
    </div>
  );
}
