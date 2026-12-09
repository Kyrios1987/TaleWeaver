// 脑图 → 层级：AI 分批判定（1.8.0 T04，P0-12 / 7.2.2~7.2.4 / P1-06）
//
// ⚠️ **本文件是 prompt 的唯一来源**（架构设计 §8.7）。行协议与 prompt 是一对契约，
// 分开放必然漂移：改了 prompt 的分隔符却忘了改解析器，AI 会「好好地返回」，解析器会
// 一行都认不出来，而两边各自的单测都是绿的。
//
// 协议（无 JSON mode，见 §4.4）：
//   <key>|<层级>|<点名>
//   key   = 我们生成的路径式短 id（n1 / n2 / n2.1），**不是节点文字**
//           用文字当标识必然串味：脑图里遍地「第一章」，匹配错一个就把整棵子树搬进别的卷。
//   层级  = 卷 | 章 | 情节点 | 角色 | 设定 | 备注 | 忽略
//   点名  = 可选，角色 / 设定的落点名
//
// 分批（P0-12）：**一个一级分支一次调用**。全量一次调用会让 AI 在几百节点里丢行，
// 而且失败就是全量失败；按分支切碎之后，单分支失败只影响自己（P1-06 单分支重试的前提）。

import { api } from "../../api/client";
import { errText } from "../../errors";
import type { MapNode, MapPlan, NodeLevel, ProjectType } from "../../types";
import { LEVEL_LABEL } from "./model";
import { applySubtreeRule, ruleLevelAt } from "./rules";

// ── 常量（§8.1 单一来源；改动会影响 PRD 承诺的时间语义）──

/** 单分支超时。用户在转换页点「中断」后，最迟这么久不会再有写入 */
export const AI_TIMEOUT_MS = 45_000;
/** 并发分支数。2 是「够快但不至于被服务端限流」的折中 */
export const BRANCH_CONCURRENCY = 2;
/** 判定要稳（同一份脑图重判两次不该换层级），所以温度很低 */
export const JUDGE_TEMPERATURE = 0.2;
/** 整图概览上限（§4.4.2 裁剪口径） */
export const OVERVIEW_LIMIT = 1_500;
/** 本分支全量上限（§4.4.2 裁剪口径） */
export const BRANCH_LIMIT = 6_000;
/** 有效行占比低于这个值即判失败（§4.4.3 ②） */
export const MIN_VALID_RATIO = 0.5;

// ── 类型（§4.4.3）──

/** 单个节点的判定结果 */
export interface JudgeHit {
  level: NodeLevel;
  /** 角色 / 设定的落点名；缺省表示「用节点原文」 */
  name?: string;
}

export interface JudgeResult {
  /** key → 判定。**只含 `<key>` 在传入 keys 集合里的行** */
  hits: Map<string, JudgeHit>;
  /** 有效行数 */
  lines: number;
  /** 无法解析的行数（含 key 不在 keys 里的行：这是防 AI 自编 key 串味的唯一手段） */
  invalid: number;
  /** 该分支是否判为失败（任一失败判据成立） */
  failed: boolean;
}

/** 一个分支的结局，`onBranch` 逐个回调给确认页 */
export interface BranchOutcome {
  branchKey: string;
  /**
   * 该分支在 `plan.root.children` 里的下标（0 起）。
   *
   * ⚠️ **回调顺序 ≠ 分支顺序**：并发 2，谁先跑完谁先回调。
   * 确认页要按分支顺序显示进度/标记时，用 `index` 定位，不要用「第几次回调」。
   */
  index: number;
  /** 一级分支总数（= `plan.root.children.length`，每次回调都带上，省得组件自己数） */
  total: number;
  /** 该分支的全部节点 key（含分支自身），顺序为前序。给「按分支标行」用 */
  keys: string[];
  failed: boolean;
  /** 鉴权 / 额度类错误：后续分支不再发起（PRD 7.2.3） */
  fatal?: boolean;
  /** 失败原因，直接可读，给确认页的行内提示 */
  reason?: string;
  /**
   * 该分支**被中断丢弃**（用户点了「中断」）。
   *
   * 这种分支既不算成功也不算失败，所以 `judgeBranch` 返回它时**不会**回调 `onBranch` ——
   * 否则确认页会把它画成「AI 未判出」，而实际上是我们自己放弃的。
   * 只给「单分支重试」这类调用方用：看到 `cancelled` 就别自动重试。
   */
  cancelled?: boolean;
}

export interface JudgeOptions {
  /** 每个分支结束（成功或失败）时回调一次；被中断丢弃的分支**不**回调 */
  onBranch: (r: BranchOutcome) => void;
  /** 中断开关：`stop === true` 后不再发起新分支，在途结果丢弃 */
  signal: { stop: boolean };
  /**
   * 可选：收集 AI 给出的「点名」（角色 / 设定落点名），`key → name`。
   * 不传也不影响判定 —— 落点名按 D-5 ② 用节点完整原文（零截断），AI 的点名只作记录。
   */
  names?: Map<string, string>;
  /** 可选：每次**发起**调用时打点。验收 ③「调用次数恰为分支数」靠它核对 */
  onCall?: (branchKey: string) => void;
}

// ── prompt（唯一来源）──

/**
 * system 一句。
 *
 * 刻意只说「输出判定行」，**不**说「请尽量完整」：说完整会让模型在不确定时编行，
 * 而编一行假 key 的代价比漏一行大得多（漏行由失败判据兜住，假行会串味）。
 */
export const SYSTEM_PROMPT =
  "你是小说结构编辑，负责判定脑图节点的语义层级。只输出判定行，不解释、不加序号。";

/** 作品类型的中文名（prompt 里用；与 `groupLabel` / `docUnit` 无关，别混用） */
const KIND_LABEL: Record<ProjectType, string> = {
  novel: "小说",
  film: "影视",
  stage: "舞台",
  short: "短剧",
  animation: "动漫",
};

/** 层级含义说明（prompt 段，与 `LEVEL_LABEL` 同源，避免出现「情节点」写成「剧情点」） */
function levelMeaning(): string {
  return [
    `${LEVEL_LABEL.volume}=大段落（小说卷/影视集/舞台幕）`,
    `${LEVEL_LABEL.chapter}=卷下的场次单元`,
    `${LEVEL_LABEL.plot}=情节细节`,
    `${LEVEL_LABEL.character}=人物`,
    `${LEVEL_LABEL.setting}=世界观条目`,
    `${LEVEL_LABEL.note}=不要的批注`,
    `${LEVEL_LABEL.ignore}=跳过`,
  ].join("；");
}

// ── 树的扁平化（BFS 顺序 = 截断顺序，§4.4.2）──

interface FlatEntry {
  node: MapNode;
  /** 相对起点分支的层级，1 = 分支自身 */
  relDepth: number;
}

/** 前序遍历（深度优先）：用于「取该分支全量节点」的 key 集合与回填 */
function branchKeys(top: MapNode): Set<string> {
  const keys = new Set<string>();
  const visit = (n: MapNode): void => {
    keys.add(n.key);
    for (const c of n.children) visit(c);
  };
  visit(top);
  return keys;
}

/** BFS 扁平化：截断必须按层序，否则浅层的关键节点会被深层叶子挤掉 */
function bfs(top: MapNode): FlatEntry[] {
  const out: FlatEntry[] = [];
  const queue: FlatEntry[] = [{ node: top, relDepth: 1 }];
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i];
    out.push(cur);
    for (const child of cur.node.children) {
      queue.push({ node: child, relDepth: cur.relDepth + 1 });
    }
  }
  return out;
}

/**
 * 省略行的估算长度：`\n…（其余 12345 个节点省略）` ≈ 20 字。
 * 预留这么点预算，是为了让「截断后的总长」也真的 ≤ 上限 ——
 * 省略行本身不该把 1500 变成 1526（§4.4.2 写的是上限，不是目标）。
 */
const OMIT_RESERVE = 24;

/**
 * 按字数上限渲染多行，超了按 BFS 顺序截断并追加省略提示。
 */
function renderLimited(entries: FlatEntry[], limit: number, render: (e: FlatEntry) => string): string {
  const lines: string[] = [];
  let used = 0;
  let cut = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const line = render(entries[i]);
    // +1 是换行符
    if (used + line.length + 1 > limit) {
      cut = entries.length - i;
      break;
    }
    // 已经装不下了就提前截：剩下的一律进省略行（避免只差一点却多塞一行进去）
    lines.push(line);
    used += line.length + 1;
    if (used + OMIT_RESERVE > limit && i < entries.length - 1) {
      cut = entries.length - i - 1;
      break;
    }
  }
  if (cut > 0) lines.push(`…（其余 ${cut} 个节点省略）`);
  return lines.join("\n");
}

/** 整图概览：**只放前两层**，够 AI 判断「这个分支在整本书里处于什么位置」 */
function renderOverview(plan: MapPlan): string {
  const entries = bfs(plan.root).filter((e) => e.relDepth <= 2);
  return renderLimited(entries, OVERVIEW_LIMIT, ({ node, relDepth }) => {
    const indent = "  ".repeat(relDepth - 1);
    return `- ${indent}${node.key} ${node.text}`;
  });
}

/** 本分支全量：该分支的每一个节点（含自身），层级缩进帮 AI 看清从属关系 */
function renderBranch(top: MapNode): string {
  return renderLimited(bfs(top), BRANCH_LIMIT, ({ node, relDepth }) => {
    return `${"  ".repeat(relDepth - 1)}${node.key} ${node.text}`;
  });
}

/**
 * 组装 user 段（system 段见 `SYSTEM_PROMPT`）。
 *
 * 骨架严格照 §4.4.2：作品类型 / 层级含义 / 整图概览 / 本次只判这一个一级分支 /
 * 本分支全量 / 输出格式 + 示例。分段的【】标题是给模型的分段信号，不要改。
 *
 * @param branchKey 一级分支的 key（`plan.root.children[i].key`）
 * @returns 可直接作为 `messages[1].content` 的字符串（即 `messages[0]` 是 system）
 */
export function buildPrompt(plan: MapPlan, branchKey: string, kind: ProjectType): string {
  const index = plan.root.children.findIndex((c) => c.key === branchKey);
  const top = index >= 0 ? plan.root.children[index] : null;
  const total = plan.root.children.length;
  const nth = index >= 0 ? index + 1 : 0;

  const branchText = top ? renderBranch(top) : "（该分支不存在）";
  // 示例用**真实 key**：模型照抄格式的准确率远高于给它抽象的 n1/n2
  const sample = top ? bfs(top).slice(0, 3) : [];
  const sampleLines = sample
    .map((e) => `${e.node.key}|${LEVEL_LABEL[ruleLevelAt(e.relDepth)]}`)
    .join("\n");

  return [
    `【作品】类型：${KIND_LABEL[kind]}`,
    `【层级含义】${levelMeaning()}`,
    "【整图概览】（仅供判断上下文，不要输出这些节点）",
    renderOverview(plan),
    top
      ? `【本次只判定这一个一级分支（共 ${total} 个，这是第 ${nth} 个）：${top.key} ${top.text}】`
      : `【本次只判定这一个一级分支（共 ${total} 个，这是第 ${nth} 个）：${branchKey}】`,
    branchText,
    "【输出格式】每个节点一行：编号|层级|点名（点名仅角色/设定需要，可省略）",
    "示例：",
    sampleLines,
    "只输出上面这一段里出现过的编号；不要输出其它分支的节点，不要输出【整图概览】里的节点。",
    "不要输出【】里的说明，不要重复节点原文以外的内容。",
  ].join("\n");
}

/** 一次调用的 messages（system + user）。抽出来是为了让测试能只校验结构不打网络 */
export function buildMessages(
  plan: MapPlan,
  branchKey: string,
  kind: ProjectType,
): { role: string; content: string }[] {
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: buildPrompt(plan, branchKey, kind) },
  ];
}

// ── 行协议解析（容错，§4.4.3）──

/**
 * 层级同义词归一化表（§4.4.3 归一化表 + 常见变体）。
 *
 * 为什么要容错到这种程度：模型没有 JSON mode，输出格式全凭 prompt 约束，
 * 实测会混入「1. 」编号、```` ``` ```` 围栏、全角竖线、以及「分卷/卷一/volume」这类同义词。
 * 一行认不出来就让整支 200 章的分支回落规则，代价太大 —— 所以宁可多认几种写法。
 */
const LEVEL_SYNONYM: Record<string, NodeLevel> = {
  // 卷
  卷: "volume",
  分卷: "volume",
  卷级: "volume",
  volume: "volume",
  vol: "volume",
  // 章
  章: "chapter",
  章节: "chapter",
  章级: "chapter",
  chapter: "chapter",
  chap: "chapter",
  // 情节点
  情节点: "plot",
  情节: "plot",
  剧情: "plot",
  细节: "plot",
  plot: "plot",
  point: "plot",
  // 角色
  角色: "character",
  人物: "character",
  人物卡: "character",
  character: "character",
  characters: "character",
  people: "character",
  person: "character",
  char: "character",
  // 设定
  设定: "setting",
  世界观: "setting",
  背景设定: "setting",
  setting: "setting",
  settings: "setting",
  worldbuilding: "setting",
  // 备注
  备注: "note",
  批注: "note",
  注释: "note",
  note: "note",
  notes: "note",
  comment: "note",
  // 忽略
  忽略: "ignore",
  跳过: "ignore",
  不转换: "ignore",
  ignore: "ignore",
  skipped: "ignore",
  skip: "ignore",
  none: "ignore",
  null: "ignore",
};

/**
 * 查同义词表。
 *
 * 必须走 `hasOwnProperty`：这张表是普通对象字面量，直接 `TABLE[s]` 会让
 * `constructor` / `toString` / `__proto__` 这类模型可能吐出来的词命中
 * `Object.prototype`，返回一个**函数**而不是层级，回填后 `level` 变成函数，
 * 下游 `countPlan` 的 switch 全落 default，整棵树静默变成「不参与」。
 */
function lookupLevel(word: string): NodeLevel | null {
  return Object.prototype.hasOwnProperty.call(LEVEL_SYNONYM, word) ? LEVEL_SYNONYM[word] : null;
}

/** 去掉层级字段上的修饰：空白、括号、「层/级」后缀、尾部标点 */
function normalizeLevelToken(raw: string): NodeLevel | null {
  let s = raw.trim().toLowerCase();
  // 去掉「（章）」这类括号包裹
  s = s.replace(/^[（(【[]+/, "").replace(/[）)】\]]+$/, "");
  // 去掉结尾标点
  s = s.replace(/[。．.、,，;；:：!！?？]+$/g, "");
  s = s.trim();
  if (!s) return null;
  const direct = lookupLevel(s);
  if (direct) return direct;
  // 「卷一」「卷二」…「卷十」→ 卷；「第 3 章」「第三章」→ 章
  if (/^第?\s*[0-9一二三四五六七八九十百零两]+\s*[卷集幕]$/.test(s) || /^卷[0-9一二三四五六七八九十]+$/.test(s)) {
    return "volume";
  }
  if (/^第?\s*[0-9一二三四五六七八九十百零两]+\s*(章|节|场|回)$/.test(s)) return "chapter";
  // 去掉结尾的「层 / 级」再试一次（「章层」「plot级」）
  const stripped = s.replace(/[层级]$/, "");
  if (stripped !== s) {
    const again = lookupLevel(stripped);
    if (again) return again;
  }
  return null;
}

/** 行首列表符号：`- ` / `* ` / `• ` / `1. ` / `2) ` / `（3）` / `3、` */
const LIST_PREFIX = /^(?:[-*•·]+|\d{1,3}[.)．、]|[（(]\d{1,3}[）)])\s*/;

/** 分隔符候选，按「出现即用」的优先级排列 */
const DELIMITERS: RegExp[] = [/[|｜]/, /\t/, /：/];

/**
 * 容错解析 AI 判定行。
 *
 * 能吃的写法（每一条都是 T04 验收项）：
 *   ① `1. n2|卷`  行首编号前缀
 *   ② 整段被 ```` ``` ```` / ```` ```text ```` 围栏包着
 *   ③ `n2｜卷`   全角竖线
 *   ④ `n2\t卷`   tab 分隔
 *   ⑤ `n2|分卷` / `n2|人物` / `n2|世界观`  层级同义词
 *   ⑥ 夹杂「判定结果如下：」这类解释行 → 记 invalid，不崩、不误判
 *   ⑦ `x9|卷`     key 不在 keys 集合 → 记 invalid（**防 AI 自编 key 串味的唯一手段**）
 *
 * @param raw 模型返回的原文
 * @param keys **允许的 key 集合**。传某个一级分支的全量 key（不含其它分支），
 *             这样「AI 顺手把别的分支也判了」的行会被全部丢掉，不会串味。
 */
export function parseJudgeLines(raw: string, keys: Set<string>): JudgeResult {
  const hits = new Map<string, JudgeHit>();
  let lines = 0;
  let invalid = 0;

  const text = typeof raw === "string" ? raw : "";
  for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
    let line = rawLine.trim();
    if (!line) continue;
    // ② 围栏行本身不是内容
    if (/^```/.test(line)) continue;
    // 去掉行内残留的围栏反引号（如 `n2|卷 ` 后面的 ```）
    line = line.replace(/`+/g, "").trim();
    if (!line) continue;
    // ① 行首列表符号
    line = line.replace(LIST_PREFIX, "").trim();
    if (!line) continue;

    const delim = DELIMITERS.find((re) => re.test(line));
    if (!delim) {
      // ⑥ 没有分隔符的解释行
      invalid += 1;
      continue;
    }
    const fields = line.split(delim).map((f) => f.trim());
    const key = fields[0];
    // ⑦ key 不在允许集合里：可能是解释行的第一段，也可能是 AI 自编的 key
    if (!key || !keys.has(key)) {
      invalid += 1;
      continue;
    }
    const level = normalizeLevelToken(fields[1] ?? "");
    if (!level) {
      invalid += 1;
      continue;
    }
    const name = fields[2] && fields[2].length > 0 ? fields[2] : undefined;
    lines += 1;
    // 同一 key 出现多次时后者覆盖前者（模型偶尔会先写一版再纠正）
    hits.set(key, name ? { level, name } : { level });
  }

  // 失败判据：① 有效行数 = 0；② 有效行占比 < 50%。
  // ③「有效 key 全部不在本分支内」由上面的 `keys.has(key)` 前置拦掉 ——
  //   不在这里再判一次，是因为过滤之后 hits 的 key 必然全在 keys 里，重判是死代码。
  //
  // ⚠️ 占比的分子必须是 `hits.size`（**判出了几个不同节点**），不是 `lines`（**几行**）。
  // 模型偶尔会把同一个 key 写两遍（先写「章」再改「卷」），行数会虚高。
  // 用行数算占比的话，一个 20 节点分支只要模型把某个 key 重复写 10 遍就能骗过 50% 判据，
  // 结果是 19 个节点按「未判定」兜底成规则层级、却挂着 source="ai" 的假成功分支。
  const total = keys.size;
  const failed = lines === 0 || total === 0 || hits.size / total < MIN_VALID_RATIO;

  return { hits, lines, invalid, failed };
}

// ── 鉴权 / 额度类错误（PRD 7.2.3：终止后续调用）──

/**
 * 这几句是「再调一百次也一样失败」的错误，必须**终止后续分支**，
 * 否则 40 个分支会连着打 40 次 401，用户等 3 分钟才看到一条「鉴权失败」。
 *
 * 匹配的是后端 `ai.rs` 的实际文案（含三段壳的中间段）：
 *   「尚未接入 API，请在设置里填写 API Key」
 *   「尚未配置模型，请到 设置 → AI 接入 添加模型」
 *   「API 返回错误（401）…」/「API 返回错误（402）…」
 *   「余额不足」类
 */
export function isFatalAiError(message: string): boolean {
  const m = message ?? "";
  const needles = [
    "尚未接入 API",
    "尚未配置模型",
    "API 返回错误（401",
    "API 返回错误（403",
    "API 返回错误（402",
    "余额",
    "额度",
    "unauthorized",
    "invalid api key",
    "insufficient",
  ];
  const lower = m.toLowerCase();
  return needles.some((n) => m.includes(n) || lower.includes(n.toLowerCase()));
}

// ── 回填 / 兜底 ──

/**
 * 成功分支：把 hits 落到节点上。未判定的节点（被 6000 字截断的那些）按规则兜底。
 *
 * 无论命中还是兜底，都清掉 `fellBack` / `needsManual` —— 这个分支这次**判成功了**，
 * 上次失败留下的「本分支已回落规则 / 需手动指定」标必须消失，否则单分支重试成功后
 * 用户会看到一个已经判定完成、却仍写着「已回落规则」的分支（P1-06）。
 */
function applyHits(top: MapNode, hits: Map<string, JudgeHit>, names?: Map<string, string>): void {
  const visit = (n: MapNode, relDepth: number): void => {
    // 用户已表达过这一支：连同子树一律不覆盖。只跳本节点会产出「父=忽略、子=卷」这种不可能结构
    if (n.touched) return;
    const hit = hits.get(n.key);
    if (hit) {
      n.level = hit.level;
      n.source = "ai";
      if (hit.name && names) names.set(n.key, hit.name);
    } else {
      // §4.4.2 裁剪口径：被截断/漏判的节点按「未判定」处理 → 回落规则
      n.level = ruleLevelAt(relDepth);
      n.source = "rule";
    }
    delete n.fellBack;
    delete n.needsManual;
    for (const child of n.children) visit(child, relDepth + 1);
  };
  visit(top, 1);
}

/** 剧本四类失败：不回落，全部标备注 + 需手动指定（§4.4.3 兜底表） */
function markNeedsManual(top: MapNode): void {
  const visit = (n: MapNode): void => {
    // 同上：用户手改过的子树不重判（否则他指定的层级被抹成 note 并反挂「请手动指定」）
    if (n.touched) return;
    n.level = "note";
    n.source = "rule";
    n.needsManual = true;
    delete n.fellBack;
    for (const child of n.children) visit(child);
  };
  visit(top);
}

/**
 * 「这一支根本没判过」：`toMapPlan` 的初值就是 `level="note", source="rule"`，
 * 所以非小说类型下「停在初值」这件事，外观和 `markNeedsManual` 跑过一模一样。
 *
 * 为什么必须给它们也打 `needsManual`（而不是只让 UI 标个虚线圈）：
 * 剧本四类的语义是**不回落、必须人工指定才能转换**（§4.4.3 兜底表 / PRD 6 节
 * 「宁可拦截，不静默出错」）。确认页的可执行性判断数的是 `needsManual` 的节点数
 * （`manualGate`）；如果这一支的节点没有这个标，`manualGate` 就是 0 → **按钮可点**，
 * 于是用一套「备注」静默产出空结构 —— 正是 PRD 明令禁止的那件事。
 *
 * 只对**剧本四类**打：小说失败走的是 `applySubtreeRule(…, true)` 打 `fellBack`，
 * 那条路径用户能继续转换（有用规则铺出来的卷章），不该被拦。
 *
 * @returns 是否真的改动了节点（一支 0 节点的分支不该算「有未判定」）
 */
function markUntouchedAsManual(top: MapNode): boolean {
  let changed = false;
  const visit = (n: MapNode): void => {
    // 用户手改过的 / 已经判定过的，一律不覆盖：这个函数的职责只是「补标」，不是重判
    if (!n.needsManual && !n.touched && n.level === "note") {
      n.needsManual = true;
      changed = true;
    }
    for (const child of n.children) visit(child);
  };
  visit(top);
  return changed;
}

/**
 * 收尾：把「从未判定过」的分支按类型补齐语义。
 *
 * 触发场景（都是**已经不会再有结果**的路径）：
 *  · 中断（`signal.stop`）→ 剩余分支再也不发请求；
 *  · fatal（鉴权 / 额度）→ 剩余分支被终止；
 *  · 分支数到头的正常收尾（此时所有分支都回调过，本函数是 no-op）。
 *
 * 小说：不动（未判的分支保持初值，由确认页显示成「未判定」；用户可继续转换，
 *       因为这些节点按 note 处理只是「不参与」，不会产出错结构）。
 * 剧本：全部补 `needsManual`（见 `markUntouchedAsManual` 的注释）。
 */
function sealUnjudgedBranches(plan: MapPlan, kind: ProjectType, judged: Set<string>): void {
  if (kind === "novel") return;
  for (const top of plan.root.children) {
    if (judged.has(top.key)) continue;
    markUntouchedAsManual(top);
  }
}

/** 单分支失败后的兜底，按作品类型分叉（小说回落规则 / 剧本标需手动） */
function fallbackBranch(plan: MapPlan, kind: ProjectType, top: MapNode): void {
  if (kind === "novel") {
    applySubtreeRule(plan, top.key, true);
  } else {
    markNeedsManual(top);
  }
}

// ── 编排（并发 2，恰好 N 次调用，支持中断与 fatal 终止）──

/**
 * 判**一个**一级分支并回填。`judgeByBranches` 的内部单元，同时对外导出给
 * **P1-06 单分支重试**用（确认页某行失败后点「重试」，只重跑那一支，不动其它已成功的分支）。
 *
 * 返回该分支的结局，并**恰好回调一次 `opts.onBranch`** —— 唯一例外见下。
 *
 * 两种情况不回调 `onBranch`（因为都不该在页面上留下「AI 判定的结果」）：
 *   · `signal.stop` 已为 true → 返回 `{ cancelled: true }`，不发起调用、不回填；
 *   · `branchKey` 不在 `plan.root.children` 里 → 返回 `{ failed: true, reason: "该分支不存在" }`，
 *     这属于调用方的编程错误，不是 AI 失败。
 *
 * 副作用只有两个：**原地**回填 `plan.byKey` 里的节点（不返回新 plan）；回调 `opts.onBranch`。
 *
 * @param branchKey 一级分支的 key（必须是 `plan.root.children` 里某一项的 key）
 */
export async function judgeBranch(
  plan: MapPlan,
  kind: ProjectType,
  branchKey: string,
  opts: JudgeOptions,
): Promise<BranchOutcome> {
  const index = plan.root.children.findIndex((c) => c.key === branchKey);
  const total = plan.root.children.length;
  if (index < 0) return { branchKey, index, total, keys: [], failed: true, reason: "该分支不存在" };
  const top = plan.root.children[index];
  const keys = branchKeys(top);
  // 三件「每个 outcome 都要带」的东西在这里一次算好，避免四个分支点重复拼
  const base = { branchKey, index, total, keys: [...keys] };

  if (opts.signal.stop) {
    // 已被中断：不发起调用、不回填、**不**回调（确认页不该把它画成「AI 未判出」）
    return { ...base, failed: false, cancelled: true, reason: "已中断" };
  }

  if (opts.onCall) opts.onCall(top.key);
  let content = "";
  /** 上游把这次回答截断了（输出上限），下面判失败时要用不同的话说清楚 */
  let truncated = false;
  try {
    const res = await api.aiChat(
      buildMessages(plan, top.key, kind),
      undefined,
      JUDGE_TEMPERATURE,
      AI_TIMEOUT_MS,
    );
    content = typeof res?.content === "string" ? res.content : "";
    truncated = res?.finishReason === "length";
  } catch (e) {
    const message = errText(e);
    // 在途结果丢弃：用户已经点了中断，这次失败也不该在页面上留下痕迹
    if (opts.signal.stop) return { ...base, failed: false, cancelled: true, reason: "已中断" };
    fallbackBranch(plan, kind, top);
    const fatal = isFatalAiError(message);
    const outcome: BranchOutcome = {
      ...base,
      failed: true,
      ...(fatal ? { fatal: true } : {}),
      reason: message,
    };
    opts.onBranch(outcome);
    return outcome;
  }

  // 中断后回来：结果丢弃（不回填、不回调）
  if (opts.signal.stop) return { ...base, failed: false, cancelled: true, reason: "已中断" };

  const parsed = parseJudgeLines(content, keys);
  if (parsed.failed) {
    fallbackBranch(plan, kind, top);
    const outcome: BranchOutcome = {
      ...base,
      failed: true,
      // 文案必须同时给出「行数」和「节点数」，让用户能自己看懂为什么判失败。
      // 只写行数会自相矛盾：模型把同一个 key 重复写 10 遍时 lines=10、keys.size=20，
      // 用户算 10/20=50% 会认为该判成功，而我们判了失败（判据是 hits.size/keys.size）——
      // 用户据此只会认定是我们的 bug。
      //
      // 截断要单独说：`finish_reason=length` 时模型话没说完，原因在我们给的输出预算
      // （推理模型的思考 token 与回答共用一份），不在模型能力。混成「无法解析」会让用户
      // 去换模型、换 Key，换完还是一样。
      reason: truncated
        ? `模型输出被截断（达到输出上限）：本分支共 ${keys.size} 个节点，只解析到 ${parsed.hits.size} 个。请减少单个一级分支的节点数，或在设置里换用非推理模型再试`
        : `判定结果无法解析（有效 ${parsed.lines} 行，判出 ${parsed.hits.size} 个节点 / 本分支共 ${keys.size} 个，${parsed.invalid} 行无效）`,
    };
    opts.onBranch(outcome);
    return outcome;
  }

  applyHits(top, parsed.hits, opts.names);
  const outcome: BranchOutcome = { ...base, failed: false };
  opts.onBranch(outcome);
  return outcome;
}

/**
 * 逐个一级分支调 AI 判定，结果直接回填进 `plan`（`byKey` 里的节点是同一批对象）。
 *
 * **调用次数恰等于一级分支数**（P0-12 ① / 验收 ③）：`cursor` 每取一个分支只前进一次，
 * 没有重试循环、没有批内拆分、没有「失败换一种问法再问一次」。
 * 想核对次数就用 `opts.onCall`（每发起一次调用回调一次），别数 `onBranch` ——
 * 被中断丢弃的分支不会回调 `onBranch`，会让计数偏小。
 *
 * 中断语义（§4.4.1）：`signal.stop = true` 后不再发起新分支，**在途结果丢弃**（不回填、
 * 且**不**回调 `onBranch`）。Tauri 的 invoke 没有 AbortSignal，在途 HTTP 只能靠
 * `AI_TIMEOUT_MS` 释放，所以「中断后最迟 45s 内不再有写入」。
 *
 * 失败处理：小说回落规则并标 `fellBack`；剧本四类标 `needsManual` 不回落（PRD 6 节：
 * 宁可拦截，不静默出错）。鉴权 / 额度类错误额外置 `fatal` 并终止后续分支（保留已完成结果）。
 *
 * **收尾**（`sealUnjudgedBranches`）：中断 / fatal 之后必然有分支「一次都没判过」，
 * 它们的节点还停在 `toMapPlan` 的初值（`level="note", source="rule"`）。剧本四类必须补
 * `needsManual`，否则确认页数不到「需人工指定」的节点、按钮可点，静默产出空结构。
 */
export async function judgeByBranches(
  plan: MapPlan,
  kind: ProjectType,
  opts: JudgeOptions,
): Promise<void> {
  const branches = [...plan.root.children];
  if (branches.length === 0) return;

  let cursor = 0;
  let fatal = false;
  /** 真的回调过 `onBranch` 的分支（= 有过确定结局）。中断丢弃的那支不算 */
  const judged = new Set<string>();

  /**
   * 包一层调用方传进来的 `onBranch`，把「已判定」登记**抢在回调之前**。
   *
   * 为什么不能等 `judgeBranch` 返回再登记：`opts.onBranch(outcome)` 在 `judgeBranch`
   * 的 `return` **之前**执行，回调抛错时 `judgeBranch` 直接抛出去、永远不返回，
   * 于是 `judged` 里没有这支 —— seal 会把它当成「从未判过」补 `needsManual`。
   * 那一支的 level 明明已经回填好了（AI 说它是「备注」时 level 就是 `note`，
   * `markUntouchedAsManual` 的 `level !== "note"` 守卫挡不住这种），结果是**误拦**。
   *
   * `onBranch` 是调用方代码（组件里是 setState），它抛错不该改写判定事实。
   */
  const recordThenForward = (r: BranchOutcome): void => {
    if (!r.cancelled) judged.add(r.branchKey);
    opts.onBranch(r);
  };
  const innerOpts: JudgeOptions = { ...opts, onBranch: recordThenForward };

  const runOne = async (top: MapNode): Promise<void> => {
    const outcome = await judgeBranch(plan, kind, top.key, innerOpts);
    if (outcome.fatal) fatal = true;
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      // fatal / 中断都在「取下一个分支之前」检查：在途的那次跑完就收工，不再发起新的
      if (fatal || opts.signal.stop) return;
      const index = cursor;
      cursor += 1;
      const top = branches[index];
      if (!top) return;
      await runOne(top);
    }
  };

  const pool = Array.from({ length: Math.min(BRANCH_CONCURRENCY, branches.length) }, () => worker());
  // 用 allSettled 而不是 all：`opts.onBranch` 是调用方的代码（组件里是 setState），
  // 它抛错时 `Promise.all` 会在**第一个 reject 的瞬间**就往下走，此刻另一个 worker 还在飞，
  // 于是 seal 会和「即将回填的结果」抢节点。allSettled 等所有 worker 收敛，消除这个竞争。
  const settled = await Promise.allSettled(pool);
  // seal 无论如何都要跑：中断 / fatal / 组件侧异常都会留下「一次都没判过」的分支，
  // 剧本四类必须给它们补 `needsManual`，否则确认页数不到「需人工指定」→ 按钮可点 →
  // 静默产出空结构，正好绕过 PRD 6 的拦截。
  sealUnjudgedBranches(plan, kind, judged);
  // 但异常不许被吞：调用方（确认页）靠 reject 走 `.catch(setError)` 显示错误
  const firstError = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
  if (firstError) throw firstError.reason;
}