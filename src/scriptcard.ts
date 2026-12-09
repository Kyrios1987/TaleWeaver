// 剧本卡片（影视 / 舞台 / 短剧）—— 一场一卡，卡内分条目（用户 2026-12-06 定）
//
// 层级（文档 06 第 3 节）：影视=集→场、舞台=幕→场、短剧=集（单层）。
// 叶子节点（场 / 集）就是一张卡片。
//
// 卡片 = 结构字段（meta）+ 条目列表（items）。
// 条目 = 类型（动作 / 对白 / 画外音 / 旁白 / 转场 / 提示 …）+ 人物（可选）+ 文本。
//
// 存储：仍是一份后端文档树（与动漫分镜同一套做法）
//   { id:"meta", type:"script_meta", attrs:{...}, content:[] }
//   { id:"i1",   type:"script_item", attrs:{ kind, who }, content:[{ text }] }
// 这样导出、字数统计、版本历史都不用改存储层。
//
// 字段与条目类型取自旧文档《主需求规格》第 50–55 行「四类剧本」表。

export type ScriptKind = "film" | "stage" | "short";

export type ItemKind =
  | "action" // 动作
  | "dialogue" // 对白
  | "vo" // 画外音
  | "narration" // 旁白
  | "transition" // 转场
  | "note" // 提示 / 拍摄备注
  | "direction" // 舞台指示
  | "enter" // 上下场
  | "monologue"; // 独白

export interface ItemKindDef {
  key: ItemKind;
  label: string;
  /** 是否需要「人物」字段 */
  who: boolean;
}

export interface MetaFieldDef {
  key: string;
  label: string;
  placeholder: string;
  /** 固定选项（给出则为下拉） */
  options?: string[];
  /** 多行输入 */
  long?: boolean;
}

/** 基础格式标记（沿用 1.4.0 旧名，读时兼容） */
export type ScriptFormatMark = "bold" | "italic" | "underline";

/** 六类正文标记，与 src/marks.ts 的 Mark name 一一对应（1.5.0） */
export type ScriptSemanticMark =
  | "highlight"
  | "foreshadow"
  | "character"
  | "setting"
  | "comment"
  | "status";

export type ScriptMarkType = ScriptFormatMark | ScriptSemanticMark;

/** 一个标记 = 类型 + 属性；attrs 只放该类型认识的键，等于默认值的键不写（省体积） */
export interface ScriptMarkSpec {
  type: ScriptMarkType;
  attrs?: Record<string, unknown>;
}

/**
 * 1.4.0 的窄类型名保留为别名，只用于 B / I / U 三个工具按钮。
 * 存储层已升级为对象数组，不要再拿它当「全部标记」用。
 */
export type ScriptMark = ScriptFormatMark;

/** 一段带格式的文本片段（富文本只在编辑时可见，导出按纯文本走） */
export interface ScriptRun {
  text: string;
  /** 新格式：{type, attrs} 对象数组。旧数据读入时归一，内存里恒为新格式 */
  marks?: ScriptMarkSpec[];
}

/**
 * 允许落盘的 mark 类型：**读 / 写 / 编辑器三处共用这一份**。
 * 1.4.0 的坑就是三处白名单各写各的，加了扩展也存不进去。
 */
export const SCRIPT_MARK_TYPES: readonly ScriptMarkType[] = [
  "bold",
  "italic",
  "underline",
  "highlight",
  "foreshadow",
  "character",
  "setting",
  "comment",
  "status",
];

/** 每类语义标记允许保留的 attrs 键（基础三格式不带 attrs） */
export const SCRIPT_MARK_ATTRS: Record<ScriptSemanticMark, readonly string[]> = {
  highlight: ["key", "color"],
  foreshadow: ["id", "resolved", "recoveredDoc", "recoveredText", "recovery"],
  character: ["label", "color", "refId", "format"],
  setting: ["label", "refId", "format"],
  comment: ["text"],
  status: ["text"],
};

const MARK_TYPE_SET: ReadonlySet<string> = new Set(SCRIPT_MARK_TYPES);

/** 归一后的稳定签名用：attrs 键排序，保证「自己发出去的」与「回填的」判等成立 */
function sortedAttrs(attrs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(attrs).sort()) out[key] = attrs[key];
  return out;
}

/**
 * marks 的**唯一归一入口**（读侧 / 编辑器侧 / 判等一律走它，禁止再写第二份白名单）。
 *
 * 规则：
 *   ① 旧字符串 "bold" → {type:"bold"}；未知字符串丢弃；
 *   ② 对象 {type, attrs}：type 不在 SCRIPT_MARK_TYPES 丢弃；attrs 按 SCRIPT_MARK_ATTRS 过滤；
 *   ③ 空值裁剪："" / null / undefined / false（布尔默认值）不写回，
 *      resolved:true / recovery:true 这类非默认值必须保留；
 *   ④ 同一 run 内同 type 去重（后者覆盖前者），与 PM 的 mark 集合语义一致；
 *   ⑤ 输出按 SCRIPT_MARK_TYPES 的固定顺序排列，签名稳定。
 */
export function normalizeMarks(raw: unknown): ScriptMarkSpec[] {
  if (!Array.isArray(raw)) return [];
  const byType = new Map<ScriptMarkType, ScriptMarkSpec>();
  for (const entry of raw) {
    let type: string | undefined;
    let attrs: Record<string, unknown> = {};
    if (typeof entry === "string") {
      type = entry;
    } else if (entry && typeof entry === "object") {
      const obj = entry as { type?: unknown; attrs?: unknown };
      if (typeof obj.type === "string") type = obj.type;
      if (obj.attrs && typeof obj.attrs === "object" && !Array.isArray(obj.attrs)) {
        attrs = obj.attrs as Record<string, unknown>;
      }
    }
    if (!type || !MARK_TYPE_SET.has(type)) continue;
    const markType = type as ScriptMarkType;
    const allowed = SCRIPT_MARK_ATTRS[markType as ScriptSemanticMark];
    const kept: Record<string, unknown> = {};
    if (allowed) {
      for (const key of allowed) {
        const value = attrs[key];
        if (value === undefined || value === null || value === "" || value === false) continue;
        kept[key] = value;
      }
    }
    byType.set(markType, Object.keys(kept).length ? { type: markType, attrs: sortedAttrs(kept) } : { type: markType });
  }
  return SCRIPT_MARK_TYPES.filter((t) => byType.has(t)).map((t) => byType.get(t)!);
}

/** runs 的稳定签名（先归一再序列化，避免键序差异导致逐键 setContent） */
export function runsKey(runs: ScriptRun[]): string {
  return JSON.stringify(
    runs.map((run) => {
      const marks = normalizeMarks(run.marks);
      return marks.length ? { text: run.text, marks } : { text: run.text };
    }),
  );
}

/** 把片段列表整体归一（marks 走 normalizeMarks，空 marks 不写字段） */
export function normalizeRunsOfScript(runs: ScriptRun[]): ScriptRun[] {
  return runs.map((run) => {
    const marks = normalizeMarks(run.marks);
    return marks.length ? { text: run.text, marks } : { text: run.text };
  });
}

export interface ScriptItem {
  id: string;
  kind: ItemKind;
  who: string;
  /** 纯文本（字数统计 / AI 上下文 / 导出用） */
  text: string;
  /** 富文本片段（加粗 / 斜体 / 下划线） */
  runs: ScriptRun[];
}

export interface ScriptCardData {
  meta: Record<string, string>;
  items: ScriptItem[];
}

// ===== 各类型的结构字段与条目类型 =====

const FILM_META: MetaFieldDef[] = [
  { key: "intExt", label: "内外景", placeholder: "内景", options: ["内景", "外景", "内外景"] },
  { key: "location", label: "地点", placeholder: "如 客厅" },
  { key: "time", label: "时间", placeholder: "如 夜" },
  { key: "note", label: "拍摄备注", placeholder: "机位 / 道具 / 调度等", long: true },
];

const STAGE_META: MetaFieldDef[] = [
  { key: "set", label: "布景", placeholder: "如 客厅一角，沙发与茶几", long: true },
  { key: "props", label: "道具", placeholder: "如 一封信、一盏台灯" },
  { key: "lighting", label: "灯光", placeholder: "如 暖色顶光，随剧情转冷" },
  { key: "music", label: "音乐", placeholder: "如 低音弦乐渐入" },
  { key: "sound", label: "音效", placeholder: "如 远处雨声" },
];

const SHORT_META: MetaFieldDef[] = [
  { key: "conflict", label: "冲突", placeholder: "本集的核心矛盾", long: true },
  { key: "reversal", label: "反转 / 爆点", placeholder: "本集的反转或爆点", long: true },
  { key: "emotion", label: "情绪节点", placeholder: "如 压抑 → 爆发 → 释然" },
  { key: "hook", label: "集尾悬念", placeholder: "留到下一集的钩子", long: true },
];

const FILM_ITEMS: ItemKindDef[] = [
  { key: "action", label: "动作", who: false },
  { key: "dialogue", label: "对白", who: true },
  { key: "vo", label: "画外音", who: true },
  { key: "narration", label: "旁白", who: false },
  { key: "transition", label: "转场", who: false },
  { key: "note", label: "提示", who: false },
];

const STAGE_ITEMS: ItemKindDef[] = [
  { key: "direction", label: "舞台指示", who: false },
  { key: "enter", label: "上下场", who: true },
  { key: "dialogue", label: "对白", who: true },
  { key: "monologue", label: "独白", who: true },
  { key: "narration", label: "旁白", who: false },
  { key: "note", label: "提示", who: false },
];

const SHORT_ITEMS: ItemKindDef[] = [
  { key: "action", label: "动作", who: false },
  { key: "dialogue", label: "对白", who: true },
  { key: "vo", label: "画外音", who: true },
  { key: "narration", label: "旁白", who: false },
  { key: "transition", label: "转场", who: false },
  { key: "note", label: "提示", who: false },
];

export function metaFields(kind: ScriptKind): MetaFieldDef[] {
  if (kind === "film") return FILM_META;
  if (kind === "stage") return STAGE_META;
  return SHORT_META;
}

export function itemKinds(kind: ScriptKind): ItemKindDef[] {
  if (kind === "film") return FILM_ITEMS;
  if (kind === "stage") return STAGE_ITEMS;
  return SHORT_ITEMS;
}

/** 该类型是否走卡片式（影视 / 舞台 / 短剧） */
export function isScriptKind(type: string | undefined | null): type is ScriptKind {
  return type === "film" || type === "stage" || type === "short";
}

export function itemKindLabel(kind: ScriptKind, item: ItemKind): string {
  return itemKinds(kind).find((k) => k.key === item)?.label ?? "动作";
}

// ===== 与后端文档树互转 =====

const META = "script_meta";
const ITEM = "script_item";

/** 后端 run：marks 是自由 JSON，旧字符串 / 新对象都可能出现，一律交给 normalizeMarks */
interface BackendRun {
  text?: unknown;
  marks?: unknown;
}

interface BackendNode {
  id?: string;
  type?: string;
  attrs?: Record<string, unknown>;
  content?: unknown;
}

function nodesOf(doc: unknown): BackendNode[] {
  const nodes = (doc as { nodes?: unknown })?.nodes;
  if (!Array.isArray(nodes)) return [];
  return nodes.filter((n): n is BackendNode => !!n && typeof n === "object");
}

/** 节点的 run 列表：content 不是数组（畸形稿）时按空处理，绝不抛穿 */
function contentOf(node: BackendNode): BackendRun[] {
  if (!Array.isArray(node.content)) return [];
  return node.content.filter((r): r is BackendRun => !!r && typeof r === "object");
}

function textOf(node: BackendNode): string {
  return contentOf(node)
    .map((r) => (typeof r.text === "string" ? r.text : ""))
    .join("");
}

function runsOf(node: BackendNode): ScriptRun[] {
  const runs: ScriptRun[] = [];
  for (const run of contentOf(node)) {
    const text = typeof run.text === "string" ? run.text : "";
    if (!text) continue;
    const marks = normalizeMarks(run.marks);
    runs.push(marks.length ? { text, marks } : { text });
  }
  return runs.length ? runs : [{ text: "" }];
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** 后端文档 → 卡片数据 */
export function readScriptCard(doc: unknown, kind: ScriptKind): ScriptCardData {
  const meta: Record<string, string> = {};
  const items: ScriptItem[] = [];
  const allowed = new Set(itemKinds(kind).map((k) => k.key));
  for (const node of nodesOf(doc)) {
    if (node.type === META) {
      for (const field of metaFields(kind)) {
        meta[field.key] = str(node.attrs?.[field.key]);
      }
    } else if (node.type === ITEM) {
      const raw = str(node.attrs?.kind) as ItemKind;
      items.push({
        id: str(node.id) || `i${items.length + 1}`,
        kind: allowed.has(raw) ? raw : "action",
        who: str(node.attrs?.who),
        text: textOf(node),
        runs: runsOf(node),
      });
    }
  }
  return { meta, items };
}

/** 卡片数据 → 后端文档 */
export function writeScriptCard(documentId: string, card: ScriptCardData): unknown {
  const attrs: Record<string, string> = {};
  for (const [key, value] of Object.entries(card.meta)) attrs[key] = value;
  return {
    schema_version: 1,
    document_id: documentId,
    nodes: [
      { id: "meta", type: META, attrs, content: [] },
      ...card.items.map((item, i) => ({
        id: item.id || `i${i + 1}`,
        type: ITEM,
        attrs: { kind: item.kind, who: item.who },
        content: (item.runs.length ? item.runs : [{ text: item.text }]).map((run) => {
          // 写侧同样走 normalizeMarks：与小说 run 完全同构（{type, attrs}），
          // 后端 markers() 直接可读，无需任何后端改动。
          const marks = normalizeMarks(run.marks);
          return marks.length ? { text: run.text, marks } : { text: run.text };
        }),
      })),
    ],
  };
}

/** 卡片里所有文本（字数统计 / AI 上下文用） */
export function cardText(card: ScriptCardData): string {
  return card.items
    .map((item) => {
      const label = item.who ? `${item.who}：${item.text}` : item.text;
      return label.trim();
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * 出场清单：汇总本场条目「人物」字段（用户 2026-12-06 定：只算人物字段，不扫正文里的名字）。
 * 按首次出现顺序去重；空名字不计。
 */
export function castList(card: ScriptCardData): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const item of card.items) {
    const who = item.who.trim();
    if (!who || seen.has(who)) continue;
    seen.add(who);
    list.push(who);
  }
  return list;
}
