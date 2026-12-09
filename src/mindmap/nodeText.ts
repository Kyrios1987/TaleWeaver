// 脑图节点文字的唯一口径（1.8.0 D-4）
//
// 背景：画布为了防卡，节点显示文字被硬截在 20 字（照蓝本的约束，不放松）。
// 但「转为卷章 / 角色 / 设定」时用的是节点的**完整原文** —— 一个 40 字的章名
// 如果拿画布上的 20 字去建，用户会得到半个标题，而且画布上看不出任何异常。
//
// 所以：原文单独存在 `node.data._fullText` 上。本文件是它**唯一**的读写点，
// 其它地方一律走 `plainTextOf` / `fullTextOf`，不要自己写 `.replace(/<[^>]*>/g, "")`。
//
// ⚠️ 下划线前缀是刻意的，不是命名风格。脑图库把 `node.data` 上任何**未知键**当成
// 自定义样式键（`checkIsNodeStyleDataKey`），后果是：
//   ① 节点会误显示「已自定义样式」类 UI；
//   ② 用户执行「去除自定义样式」时，`_handleRemoveCustomStyles` 会把我们的字段 delete 掉。
// 而该函数对 `_` 开头的键返回 false（库预留的「用户自定义字段」逃生口）。
// 改成 `fullText` 之类无前缀的名字，原文会在某次样式操作后**静默消失**。

import type { MindMapItem } from "../types";

/** 与 `MindMapWindow.tsx` 的 MAX_TEXT 同一个值；放这里是为了让导入侧也能引用 */
export const MAX_TEXT = 20;

/** 与 `MindMapWindow` 内部的 `MindNode` 结构一致，仅补 D-4 字段 */
export interface MindNode {
  data: {
    /** 画布显示文字：纯文字时是纯文字，富文本节点时是 HTML（如 `<p>…</p>`） */
    text?: string;
    uid?: string;
    richText?: boolean;
    expand?: boolean;
    /**
     * ⭐ D-4：完整原文。**仅当纯文字超过 20 字时存在**。
     * 不要在外面直接读它，用 `fullTextOf()`（它会正确回落到当前显示文字）。
     */
    _fullText?: string;
    [key: string]: unknown;
  };
  children?: MindNode[];
}

/** 去掉 HTML 标签后的纯文字（画布上实际看到的那份） */
export function plainTextOf(n: MindNode): string {
  return (n.data?.text ?? "").replace(/<[^>]*>/g, "");
}

/**
 * ⭐ 要「节点的真实文字」时一律用它，**绝不直接用 `data.text`**。
 * 老数据没有 `_fullText`，天然回落到显示文字，不需要迁移。
 */
export function fullTextOf(n: MindNode): string {
  const full = n.data?._fullText;
  return typeof full === "string" && full.length > 0 ? full : plainTextOf(n);
}

/**
 * 规整单个节点的显示文字与原文，返回是否发生了「显示截断」（用于 toast）。
 *
 * 两条规则（都幂等，可重复调用 —— `onDataChange` 每次数据变化都会跑一遍）：
 *
 *  A. `plain.length > 20` → `_fullText = plain`，`text` 截到 20 字（富文本包 `<p>`）。
 *
 *  B. `plain.length <= 20` → **仅当**「已有 `_fullText`，且它以当前 plain 开头、且更长」时保留。
 *     否则删除 `_fullText`（用户把文字改短了 → 当前文字就是原文）。
 *
 * 规则 B 精确排除了「原文 40 字 → 用户重写成另外 20 字」这一格：
 * 此时旧原文不以新文字为前缀 → 删除，不会把旧原文当成新文字的原文。
 * 反过来说，用户把 40 字的「第一卷 潮汐涨落的那个雨夜」删成「第一卷 潮汐涨落的那个雨」
 * （仍是前 20 字）时，我们会认为他只是在画布上缩了显示，原文继续保留 —— 这是对的，
 * 因为那种改法在画布上本来就看不出「我是想改短还是只想看得清」。
 */
export function withFullText(n: MindNode): boolean {
  const plain = plainTextOf(n);
  const existing = n.data?._fullText;

  if (plain.length > MAX_TEXT) {
    n.data._fullText = plain;
    const cut = plain.slice(0, MAX_TEXT);
    n.data.text = n.data?.richText ? `<p>${cut}</p>` : cut;
    return true;
  }

  if (typeof existing === "string" && existing.length > plain.length && existing.startsWith(plain)) {
    // 画面显示的是原文的前缀，用户没改语义 → 保留原文
    return false;
  }
  if (existing !== undefined) delete n.data._fullText;
  return false;
}

/** 遍历整棵树（前序），回调里可以改节点 */
export function walkMindTree(
  node: MindNode,
  visit: (n: MindNode, depth: number) => void,
  depth = 1,
): void {
  visit(node, depth);
  for (const child of node.children ?? []) walkMindTree(child, visit, depth + 1);
}

/**
 * 规整整棵树的文字与原文。返回被截断显示的节点数。
 * `onDataChange` 用它替代原来那段内联的「超 20 字就截断」逻辑 —— 原来那段只截断、
 * 不保存原文，正是 1.8.0 之前 D-4 缺的那一环。
 */
export function applyFullTextToTree(tree: MindNode): number {
  let trimmed = 0;
  walkMindTree(tree, (n) => {
    if (withFullText(n)) trimmed += 1;
  });
  return trimmed;
}

/**
 * 导入侧：给整棵树一次性写原文 + 补 uid。
 *
 * 为什么必须**显式补 uid**：不补的话要等用户第一次编辑节点、库才生成 uid，
 * 在那之前落盘的 `planning` 里节点没有稳定标识（调研 R11）。而「转为…」要靠 key 定位节点，
 * 补 uid 是让导入后立刻就能转换的前提。
 *
 * 纯函数：不修改入参，返回新树。
 */
export function prepareImportedTree(tree: MindNode): MindNode {
  const clone = structuredClone(tree);
  walkMindTree(clone, (n) => {
    if (!n.data.uid) n.data.uid = crypto.randomUUID();
    withFullText(n);
  });
  return clone;
}

/** 统计整棵树里有几个节点带原文（结果页 / 提示用，不做业务判断） */
export function countKeptFullText(tree: MindNode): number {
  let total = 0;
  walkMindTree(tree, (n) => {
    if (typeof n.data?._fullText === "string" && n.data._fullText.length > 0) total += 1;
  });
  return total;
}

/** 从 `MindMapItem.data`（unknown）取出根节点，形状不对时给一个空根 */
export function rootOf(item: MindMapItem): MindNode {
  const data = item.data as MindNode | null | undefined;
  if (!data || typeof data !== "object" || !("data" in data)) {
    return { data: { text: item.name }, children: [] };
  }
  return data;
}