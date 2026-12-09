// 从外部文件导入脑图（1.8.0 T02）
//
// 职责边界（架构设计 §6.1 / §11.5）：
//   · 只碰 `mindmaps` 一个键 —— 走 `saveMindMaps`，`outline` / 角色 / 设定一个字不动（P0-05）。
//   · 单张脑图 = **1 次**落盘。这里绝不循环保存（调研 R2：每次落盘都是一次 generation 竞争）。
//   · 解析失败 → 不构造 item、不落盘，错误原样上抛给调用方展示（P0-20：
//     列表里不会出现半成品脑图）。
//
// 「现有脑图清单」必须**现读**，不能信调用方传进来的数组：用户在别的窗口刚建了一张图，
// 用内存里的旧数组拼出来再保存，会把那张图冲掉（这正是 `saveMerged` 要解决的并发问题，
// 这里不能反过来自己制造一次）。

import { api } from "../api/client";
import { saveMindMaps } from "../api/planning";
import type { MindMapItem, MindmapParseResult, MindmapRawNode, Planning } from "../types";
import { prepareImportedTree, type MindNode } from "./nodeText";

// ───────────────────────────── 展开方式 ─────────────────────────────

/**
 * 允许落库的展开方式。
 *
 * 必须与 `MindMapWindow.tsx` 的 `LAYOUTS` 取值集合一致 —— 画布的「展开」下拉框只认这些值，
 * 写进去一个不认识的字符串，用户会看到一个空选项、画布也可能不按预期排布。
 * 这里**故意复制**一份而不是从 MindMapWindow 导出：那会让「视图组件」变成「数据模块」的
 * 依赖方向反了（import.ts 被 MindMapWindow 引用）。代价是新增布局时要改两处，已在此注明。
 */
const IMPORT_LAYOUTS: readonly string[] = [
  "logicalStructure",
  "mindMap",
  "organizationStructure",
  "timeline",
  "fishbone",
  "catalogOrganization",
  "verticalTimeline",
];

/** 没有结构类提示（FreeMind / OPML 都没有）时用「右侧展开」，与手建脑图的默认一致 */
const DEFAULT_LAYOUT = "logicalStructure";

/**
 * XMind 的 `structureClass` → 我们的布局值。后端已映射过一次（`mindmap.rs::layout_of`），
 * 这里再兜一次是因为**后端可能给出前端不认识的类**（上游新增结构类我们会先收到）。
 * 认不出来就当没有提示，用默认布局 —— 宁可排布普通一点，也不要写一个下拉框里不存在的值。
 */
function pickLayout(hint: string | null | undefined): string {
  return typeof hint === "string" && IMPORT_LAYOUTS.includes(hint) ? hint : DEFAULT_LAYOUT;
}

// ───────────────────────────── RawNode → MindNode ─────────────────────────────

/**
 * 后端解析结果（`{text, children}`）→ 画布节点树。
 *
 * 只做形状转换，**不做**任何文字处理：截断与原文（D-4）一律交给 `nodeText.prepareImportedTree`，
 * 否则「导入的图」与「手建的图」会拿到两套不同的截断规则。
 *
 * `children` 保序（后端已按源文件顺序给出），且恒为数组 —— 库的 `copyRenderTree` 对
 * 缺失 `children` 是容错的，但恒给空数组能让落盘的 JSON 形状统一，省掉后续「有没有 children」的分支。
 */
export function toMindNode(raw: MindmapRawNode): MindNode {
  const text = typeof raw?.text === "string" ? raw.text : "";
  const children = Array.isArray(raw?.children) ? raw.children : [];
  return {
    data: { text },
    children: children.map((child) => toMindNode(child)),
  };
}

// ───────────────────────────── 文件名 ─────────────────────────────

/**
 * 从绝对路径取「文件名去扩展名」。
 *
 * 刻意**不用** node 的 `path` 模块：这段代码跑在 WebView 里，`node:path` 不存在。
 * Tauri 在 Windows 上给的是反斜杠路径，在 macOS / Linux 上是正斜杠，两种分隔符都要切。
 * `.hidden` 这种以点开头的名字不算扩展名（`dot > 0`），保留原名。
 */
function baseNameOf(path: string): string {
  const segment = path.split(/[\\/]/).pop() ?? "";
  const dot = segment.lastIndexOf(".");
  const stem = dot > 0 ? segment.slice(0, dot) : segment;
  return stem.trim() || "导入的脑图";
}

// ───────────────────────────── 导入主流程 ─────────────────────────────

/** 一次导入的全部产出：调用方要的 item + 落盘后的完整清单 + 给用户看的统计 */
export interface MindmapImportOutcome {
  /** 新建的脑图（已落盘） */
  item: MindMapItem;
  /**
   * 落盘后的**完整**脑图清单（含 `item`）。
   * 调用方直接 `setMaps(outcome.maps)` 即可 —— 不必再读一次盘，也不会漏掉其它窗口刚建的图。
   */
  maps: MindMapItem[];
  /** 后端统计（`multiCanvas` / `textsOver20` / `truncatedDepth` 用于提示） */
  stats: MindmapParseResult["stats"];
  /** true = 源文件里有未转义的 `&`，后端按原样读了（不是我们改坏的） */
  lenientXml: boolean;
  /** 嗅探出的源格式（xmind / freemind / opml），仅作信息来源展示 */
  format: MindmapParseResult["format"];
}

/**
 * 把外部脑图文件导入为当前作品的一张脑图并落盘。
 *
 * 顺序是刻意的：**先解析成功，才构造 item，才落盘**。
 * 任何一步失败都不会留下半成品（P0-20）。
 *
 * @param projectId 目标作品
 * @param path 用户在文件选择器里选中的绝对路径
 * @throws 解析失败时抛出后端原始错误（调用方用 `mindmapError()` 展示）
 */
export async function importMindmap(projectId: string, path: string): Promise<MindmapImportOutcome> {
  const parsed = await api.parseMindmap(path);

  // 逐节点补 uid + 写 `_fullText`（D-4）。补 uid 是「导入后立刻能转为…」的前提：
  // 不补的话要等用户第一次编辑节点、库才生成 uid，在那之前落盘的节点没有稳定标识。
  const tree = prepareImportedTree(toMindNode(parsed.root));

  const name = baseNameOf(path);
  const now = new Date().toISOString();
  const item: MindMapItem = {
    id: crypto.randomUUID(),
    name,
    layout: pickLayout(parsed.layoutHint),
    theme: "default",
    data: tree,
    createdAt: now,
    updatedAt: now,
    source: { name, importedAt: now },
  };

  // 现读最新清单再拼：别的窗口刚建的脑图不能被我们这份旧数组冲掉。
  const latest = await api.loadPlanning(projectId);
  const content = (latest?.content as Planning | undefined) ?? {};
  const existing = content.mindmaps ?? [];
  const maps = [...existing, item];

  // 唯一一次落盘（`saveMindMaps` 只提交 mindmaps 一个键，冲突时内部重读重试）
  const saved = await saveMindMaps(projectId, maps);

  // ⭐ 以**盘上实际写进去的那份**为准，而不是上面算出来的 `maps`。
  //
  // 为什么：`saveMerged` 撞到 generation 冲突时会重读再试，而本次提交的 patch 是
  // `{ mindmaps: maps }` —— 整个数组覆盖。万一另一个窗口恰在这一刻新建了脑图，
  // 重试用的 still 是 `maps`（不含对方那张），对方那张就会被覆盖掉。
  // 这是 `saveMerged` 对「整数组键」的固有局限，`planning.ts` 已冻结、不能在这里改。
  //
  // 我们至少能保证**不出第二类问题**：窗内清单与盘上一致。若拿 `maps` 去 setState，
  // 用户会看到一张盘上其实不存在的图（关窗重开就消失），比少一张更难解释。
  // 残余风险（对方那张被覆盖）已在交付说明里报给 lead 裁决。
  const onDisk = (saved?.content as Planning | undefined)?.mindmaps;
  const stored = onDisk && onDisk.some((m) => m.id === item.id) ? onDisk : maps;

  return {
    item: stored.find((m) => m.id === item.id) ?? item,
    maps: stored,
    stats: parsed.stats,
    lenientXml: parsed.lenientXml === true,
    format: parsed.format,
  };
}

// ───────────────────────────── 并发编辑合并 ─────────────────────────────

/**
 * 导入期间用户又编辑了画布 —— 把那些改动合并进「导入后的清单」。
 *
 * 场景（不是假想，是系统行为）：文件选择器关掉那一刻画布就是活的，而解析一个几 MB 的
 * `.xmind` 要几百毫秒。用户在这段时间里敲的字会走 `onDataChange → patchCurrent → persist`，
 * 而 `persist` 拿的是**导入前**的清单（`mapsRef.current`）。若放任它落盘，就会把刚写进盘的
 * 「新导入脑图」整个抹掉 —— 列表里凭空少一张图，而用户的操作完全无辜。
 *
 * 放在这一层（纯数据、无 React）而不是组件里：这是纯函数、有确定的真值表，
 * 值得被单测钉住；留在 `MindMapWindow.tsx` 里就永远只能靠实机点。
 *
 * 合并规则（`pending` = 并发期间最后一次本地清单，`beforeIds` = 导入前就存在的 id 集合）：
 *
 * | pending | imported | beforeIds | 处理 |
 * |---|---|---|---|
 * | 有 | 有 | 有（老图） | 用 `pending` —— 并发改过，它更新 |
 * | 有 | 有 | 无（本次导入） | 用 `imported` —— 只有它带 `source` |
 * | 有 | 无 | 无 | **追加**到末尾 —— 并发期间用户新建的图，不能丢 |
 * | 有 | 无 | 有 | **丢弃** —— 并发期间被删掉了，不能复活 |
 * | 无 | 有 | 有 | 丢弃（同上，删除） |
 * | 无 | 有 | 无 | 保留 `imported` |
 *
 * 顺序：老图与本次导入的图都以 `imported` 的顺序为准（新图落在末尾），
 * 并发新建的追加在其后 —— 用户刚建的图不会因为一次改名跳到别处。
 */
export function mergeConcurrentEdits(
  imported: MindMapItem[],
  pending: MindMapItem[],
  beforeIds: ReadonlySet<string>,
): MindMapItem[] {
  const importedIds = new Set(imported.map((m) => m.id));
  const merged: MindMapItem[] = [];

  for (const m of imported) {
    if (!beforeIds.has(m.id)) {
      merged.push(m); // 本次导入新增
      continue;
    }
    const edited = pending.find((p) => p.id === m.id);
    if (edited) merged.push(edited); // 老图且并发改过 → 用新版本
    // 老图且 pending 里没有 → 并发期间被删了，不复活
  }

  // 并发期间新建的图（pending 有、imported 没有、导入前也不存在）→ 追加，别丢
  for (const p of pending) {
    if (!importedIds.has(p.id) && !beforeIds.has(p.id)) merged.push(p);
  }

  return merged;
}

// ───────────────────────────── 导入提示文案 ─────────────────────────────

/**
 * 把一次导入的「需要告诉用户的事」拼成若干条短句（空数组 = 一切正常）。
 *
 * 三条纪律：
 *  ① 一次导入**只弹一个** toast，多条提示合并成一句（连弹三条会被后一条顶掉，用户只看得到最后一条）。
 *  ② `textsOver20` 的计数口径是 UTF-16 code unit（后端 `count_long_texts` 与前端 `plain.length`
 *     同一个口径），一个 emoji 记 2 个字符。所以文案里必须带「（表情按 2 个字符计）」——
 *     不带的话，用户数着屏幕上 11 个表情却被告知「12 个节点原文超过 20 字」时无法自证。
 *  ③ 措辞就是验收项（T02 验收第 ⑪⑬ 条），改文案等于改验收标准。
 */
export function importNotices(outcome: MindmapImportOutcome): string[] {
  const notices: string[] = [];
  const { multiCanvas, textsOver20, truncatedDepth } = outcome.stats;

  if (multiCanvas > 1) {
    notices.push(`源文件有 ${multiCanvas} 个画布，本次只导入第一个`);
  }
  if (textsOver20 > 0) {
    notices.push(`有 ${textsOver20} 个节点原文超过 20 字（表情按 2 个字符计），已保留完整原文`);
  }
  if (outcome.lenientXml) {
    notices.push("文件里有未转义的 &，已按原样读取");
  }
  if (truncatedDepth > 0) {
    notices.push(`有 ${truncatedDepth} 个超深节点未能读取`);
  }
  return notices;
}