import { useState } from "react";
import { api } from "../api/client";
import { useAiState } from "../api/ai";
import { copyText } from "../clipboard";
import { errText } from "../errors";

// 本地词库：前缀 / 词根 / 后缀，随机组合
const CATEGORIES = [
  { key: "person", label: "人名" },
  { key: "place", label: "地名" },
  { key: "animal", label: "动物名" },
  { key: "monster", label: "怪物名" },
  { key: "item", label: "道具名" },
  { key: "material", label: "材料名" },
];

const LIB: Record<string, { pre: string[]; root: string[]; suf?: string[] }> = {
  person: {
    pre: ["赵", "钱", "孙", "李", "周", "吴", "郑", "王", "冯", "陈", "褚", "卫", "蒋", "沈", "韩", "杨", "朱", "秦", "许", "何", "林", "叶", "顾", "苏", "萧", "沈", "陆", "白", "柳", "温"],
    root: ["云", "霄", "景", "泽", "辰", "宇", "轩", "宁", "婉", "清", "瑶", "瑾", "思", "语", "若", "初", "安", "然", "墨", "尘", "砚", "书", "棋", "画", "笙", "箫", "剑", "琴", "霜", "雪"],
    suf: ["", "", "", "儿", "之", "轩", "亭"],
  },
  place: {
    pre: ["青", "云", "沧", "洛", "南", "北", "东", "西", "仙", "灵", "玄", "太", "天", "幽", "寒", "炎", "紫", "金", "玉", "白"],
    root: ["山", "城", "谷", "海", "原", "州", "岭", "川", "湖", "岛", "峰", "崖", "泽", "关", "陵", "丘", "溪", "林"],
    suf: ["", "", "郡", "府", "城"],
  },
  animal: {
    pre: ["赤", "白", "玄", "青", "银", "金", "火", "冰", "雷", "风", "雪", "夜", "星", "幻"],
    root: ["狐", "狼", "虎", "狮", "蛇", "鹰", "熊", "鹿", "豹", "龟", "猿", "龙", "凤", "鹤", "雀", "鹏", "鲸", "鲨"],
    suf: ["", "", "兽", "灵", "妖", "王"],
  },
  monster: {
    pre: ["邪", "魔", "幽", "冥", "嗜", "血", "怒", "狂", "荒", "古", "噬", "暗", "炼", "堕"],
    root: ["兽", "魔", "鬼", "妖", "灵", "尸", "傀", "龙", "蛛", "蝎", "魅", "魇", "魑", "魍"],
    suf: ["", "", "王", "将", "皇", "主"],
  },
  item: {
    pre: ["玄", "天", "灵", "仙", "神", "魔", "冰", "火", "雷", "风", "金", "玉", "紫", "青", "寒", "炎", "赤", "银"],
    root: ["剑", "刀", "枪", "鞭", "弓", "盾", "镜", "炉", "鼎", "珠", "符", "印", "杖", "扇", "琴", "笛", "环", "梭"],
    suf: ["", "", "令", "戒", "佩"],
  },
  material: {
    pre: ["玄", "寒", "炎", "雷", "风", "土", "木", "金", "水", "灵", "血", "骨", "月", "日", "星", "幽"],
    root: ["铁", "铜", "石", "玉", "晶", "木", "草", "藤", "皮", "骨", "鳞", "羽", "砂", "露", "霜", "髓", "胆", "丝"],
    suf: ["", "", "精", "矿", "木", "露"],
  },
};

function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

function generate(category: string, count: number): string[] {
  const lib = LIB[category];
  if (!lib) return [];
  const out = new Set<string>();
  let guard = 0;
  while (out.size < count && guard < count * 20) {
    guard++;
    const name = pick(lib.pre) + pick(lib.root) + (lib.suf ? pick(lib.suf) : "");
    out.add(name);
  }
  return Array.from(out);
}

interface Props {
  /**
   * 1.5.0 C3：把结果一键建成角色 / 设定（复用 Writer 的 AI 回填口径）。
   * 缺省时只显示复制按钮（独立窗等无资料上下文的场景）。
   */
  onAdopt?: (names: string[], kind: "character" | "setting") => void;
}

export default function NamingPanel({ onAdopt }: Props = {}) {
  const [category, setCategory] = useState("person");
  const [count, setCount] = useState(10);
  const [mode, setMode] = useState<"local" | "ai">("local");
  // 1.6.0 #7：AI 模式的「风格 / 规格」自由描述。会话内记忆即可，不持久化。
  const [styleSpec, setStyleSpec] = useState("");
  const [results, setResults] = useState<string[]>([]);
  const [aiLoading, setAiLoading] = useState(false);
  const [copied, setCopied] = useState("");
  const [error, setError] = useState("");

  function runLocal() {
    setError("");
    setResults(generate(category, count));
  }

  async function runAi() {
    setAiLoading(true);
    setError("");
    const label = CATEGORIES.find((c) => c.key === category)?.label ?? "";
    // 1.6.0 #7：有描述时追加「风格与规格要求」段；空则维持原 prompt。system 不变。
    const spec = styleSpec.trim();
    const userPrompt =
      `请为我的作品生成 ${count} 个${label}，每个名字一行，不要编号、不要解释。` +
      (spec ? `\n风格与规格要求：${spec}` : "");
    try {
      const r = await api.aiChat(
        [
          { role: "system", content: "你是起名助手，回答用简体中文，只输出名字列表。" },
          { role: "user", content: userPrompt },
        ],
        // 1.9.0：起名是短请求，120s 兜底即可（此前不传 = 不设超时）
        undefined,
        undefined,
        120_000,
      );
      const names = (r.content || "")
        .split("\n")
        .map((s) => s.replace(/^[\d\.\、\s]+/, "").trim())
        .filter(Boolean);
      setResults(names.slice(0, count));
    } catch (e) {
      const msg = errText(e);
      setError(msg.includes("尚未接入") ? "请先在 AI 助手面板接入 API。" : `出错：${msg}`);
    } finally {
      setAiLoading(false);
    }
  }

  async function copy(name: string) {
    await copyText(name);
    setCopied(name);
    setTimeout(() => setCopied(""), 1500);
  }

  function copyAll() {
    copyText(results.join("\n"));
    setCopied("全部");
    setTimeout(() => setCopied(""), 1500);
  }

  // AI 插件停用 / 未接入 API：AI 模式与「AI 生成」按钮统一置灰并提示
  const { available: aiAvailable, tip: aiTip } = useAiState();

  return (
    <div className="panel-list naming">
      <div className="mode-row">
        <button className={`mode-btn ${mode === "local" ? "active" : ""}`} onClick={() => setMode("local")}>
          本地
        </button>
        <button
          className={`mode-btn ${mode === "ai" ? "active" : ""}`}
          disabled={!aiAvailable}
          title={aiAvailable ? "AI 起名" : aiTip}
          onClick={() => setMode("ai")}
        >
          ✨ AI
        </button>
      </div>

      <label>
        类别
        <select value={category} onChange={(e) => setCategory(e.target.value)}>
          {CATEGORIES.map((c) => (
            <option key={c.key} value={c.key}>
              {c.label}
            </option>
          ))}
        </select>
      </label>

      <label>
        数量
        <input
          type="number"
          min={1}
          max={50}
          value={count}
          onChange={(e) => setCount(Math.max(1, Math.min(50, Number(e.target.value) || 1)))}
        />
      </label>

      {/* 1.6.0 #7：AI 模式专属——数量与生成按钮之间的「风格 / 规格」多行输入；本地模式不显示 */}
      {mode === "ai" && (
        <label className="naming-spec">
          风格 / 规格（可空）
          <textarea
            rows={3}
            value={styleSpec}
            placeholder="如：古风仙侠，带霜雪意象，2-3 字，避免生僻字"
            onChange={(e) => setStyleSpec(e.target.value)}
          />
        </label>
      )}

      <button
        className="btn-primary"
        onClick={mode === "local" ? runLocal : runAi}
        disabled={aiLoading || (mode === "ai" && !aiAvailable)}
        title={mode === "ai" && !aiAvailable ? aiTip : undefined}
      >
        {mode === "local" ? "生成" : aiLoading ? "生成中…" : "AI 生成"}
      </button>

      {error && <div className="form-error">{error}</div>}

      {results.length > 0 && (
        <>
          <div className="name-ops">
            <button className="btn-mini" onClick={copyAll}>
              复制全部
            </button>
            {/* 1.5.0 C3：结果不止能复制，还能直接进资料库（重名自动跳过） */}
            {onAdopt && category === "person" && (
              <button className="btn-mini" onClick={() => onAdopt(results, "character")} title="把这批名字建成角色（进未分类，重名跳过）">
                全部建为角色
              </button>
            )}
            {onAdopt && category !== "person" && (
              <button className="btn-mini" onClick={() => onAdopt(results, "setting")} title="把这批名字建成设定（进未分类，重名跳过）">
                全部建为设定
              </button>
            )}
          </div>
          <div className="name-grid">
            {results.map((n, i) => (
              <span key={i} className="name-cell">
                <button className="name-chip" onClick={() => copy(n)} title="点击复制">
                  {n}
                  {copied === n && <span className="name-copied">✓</span>}
                </button>
                {onAdopt && (
                  <button
                    className="name-adopt"
                    title={category === "person" ? "建为角色" : "建为设定"}
                    onClick={() => onAdopt([n], category === "person" ? "character" : "setting")}
                  >
                    ＋
                  </button>
                )}
              </span>
            ))}
          </div>
          {onAdopt && (
            <div className="name-hint">
              点名字＝复制；点 ＋＝建成{category === "person" ? "角色" : "设定"}（进「未分类」，重名自动跳过）。
            </div>
          )}
        </>
      )}
    </div>
  );
}
