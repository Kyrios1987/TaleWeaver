// 搜索统一底层（文档 04 §3 / 02 §74）：查找替换的「本处往后 / 本章 / 本卷 / 全书」与
// 左栏「全书」正文搜索共用这一套匹配规则与结果结构。
//
// 两条关键设计（都是为了让「跨章命中」与「跳过去后的定位」完全对齐）：
// 1. 纯文本按 **text 节点** 顺序拼接，节点之间插一个分隔符 U+0000。
//    这样跨章的命中顺序 / 数量与编辑器里 `doc.descendants` 逐 text 节点匹配完全一致：
//    要么两边都能命中，要么两边都命中不了，绝不会「搜到了但点进去找不到」。
//    代价是不支持跨标记边界的查询（「李」「明」被自动标记切成两个节点时搜不到），宁缺勿错。
// 2. 跨章结果按章节顺序排列，limit 截断的是「书里靠前的命中」，不受读取快慢影响。
import type { Editor } from "@tiptap/react";
import { api } from "./api/client";
import type { DocumentSummary } from "./types";

export interface SearchOptions {
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
}

export const DEFAULT_SEARCH_OPTIONS: SearchOptions = {
  regex: false,
  caseSensitive: false,
  wholeWord: false,
};

export interface EditorMatch {
  from: number;
  to: number;
}

export interface BookHit {
  documentId: string;
  title: string;
  groupId: string | null;
  /** 该章内的第几处（从 0 起），跳章后据此定位 */
  nth: number;
  before: string;
  match: string;
  after: string;
}

/** text 节点分隔符：既保证顺序可比，又阻止跨节点匹配（见文件头第 1 条） */
const NODE_SEP = "\u0000";

/** 把查询串编译成正则；正则模式下语法错误返回 null */
export function buildMatcher(query: string, opts: SearchOptions): RegExp | null {
  if (!query) return null;
  try {
    if (opts.regex) return new RegExp(query, opts.caseSensitive ? "g" : "gi");
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!opts.wholeWord) return new RegExp(escaped, opts.caseSensitive ? "g" : "gi");
    // 纯 ASCII 查询（如 AI / R2）沿用 \b：英文词夹在中文里也能匹配，符合直觉。
    // 只要含非 ASCII 字符（中日文、韩文、西里尔、泰文……）就走 Unicode 断言——
    // JS 的 \b 只认 ASCII 的 \w，非 ASCII 两侧永远不是边界，勾上会一条都搜不到。
    if (/^[\x00-\x7F]*$/.test(query)) {
      return new RegExp(`\\b${escaped}\\b`, opts.caseSensitive ? "g" : "gi");
    }
    const cls = "[\\p{L}\\p{N}_]";
    return new RegExp(`(?<!${cls})${escaped}(?!${cls})`, opts.caseSensitive ? "gu" : "giu");
  } catch {
    return null;
  }
}

/** 在当前编辑器文档里找全部匹配；fromPos > 0 时只取该位置之后的（「本处往后」用） */
export function findMatchesInEditor(
  editor: Editor,
  query: string,
  opts: SearchOptions,
  fromPos = 0,
): EditorMatch[] {
  const re = buildMatcher(query, opts);
  if (!re) return [];
  const matches: EditorMatch[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(node.text)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        const from = pos + m.index;
        if (from >= fromPos) matches.push({ from, to: from + m[0].length });
      }
    }
    return true;
  });
  return matches;
}

/** 后端文档 JSON → 搜索用纯文本：逐 text 节点取出、节点之间插分隔符（段 == 一个 text 节点） */
export function searchTextOf(doc: unknown): string {
  const root = doc as { nodes?: unknown[] } | null | undefined;
  const parts: string[] = [];
  function walk(node: unknown) {
    const n = node as { type?: string; text?: string; content?: unknown[] } | null | undefined;
    if (!n) return;
    if (typeof n.text === "string") {
      if (n.text) parts.push(n.text, NODE_SEP);
      return;
    }
    if (Array.isArray(n.content)) for (const n2 of n.content) walk(n2);
  }
  for (const n of root?.nodes ?? []) walk(n);
  return parts.join("");
}

/** 按 UTF-16 安全边界截断：切点落在代理对中间时向两侧让一位，避免半个 emoji */
function safeSlice(s: string, from: number, to: number): string {
  let a = Math.max(0, from);
  let b = Math.min(s.length, to);
  const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
  const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
  if (a > 0 && isLow(s.charCodeAt(a))) a -= 1;
  if (b > 0 && b < s.length && isHigh(s.charCodeAt(b - 1))) b += 1;
  return s.slice(a, b);
}

/** 片段里去掉分隔符，还原成可读文本 */
function readable(s: string): string {
  return s.split(NODE_SEP).join(" ").replace(/\s+/g, " ");
}

const CONTEXT = 28;
const WORKERS = 3;

/**
 * 跨章搜索：逐章读工作稿，按 text 节点拼文本再匹配。
 * 不做后端接口是有意的——章节数通常在几十量级，前端并发读足够快，也不用给 Rust 加正则依赖。
 */
export async function searchBook(
  projectId: string,
  docs: DocumentSummary[],
  query: string,
  opts: SearchOptions,
  limit = 200,
): Promise<BookHit[]> {
  const built = buildMatcher(query, opts);
  if (!built || !query || docs.length === 0) return [];
  // 收窄到非空局部量，闭包里才能安全复用
  const re: RegExp = built;

  // 每章单独算、按 docs 顺序拼回去 → 顺序稳定，limit 截断的是「书里靠前」的命中
  const perDoc: BookHit[][] = docs.map(() => []);
  let next = 0;
  async function worker() {
    for (;;) {
      const at = next++;
      const d = docs[at];
      if (!d) return;
      let text = "";
      try {
        const w = await api.loadWork(projectId, d.id);
        text = searchTextOf(w.document);
      } catch {
        continue;
      }
      // 按分隔符切段后再匹配：一段 = 一个 text 节点，与编辑器逐节点匹配同源
      // （否则正则的 .* / [\s\S] 会吃掉分隔符跨节点，^ / $ 的锚点语义也不一样）
      const segs = text.split(NODE_SEP);
      let base = 0;
      let nth = 0;
      for (const seg of segs) {
        if (perDoc[at].length >= limit) break;
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(seg)) !== null) {
          if (m[0].length === 0) {
            re.lastIndex++;
            continue;
          }
          const abs = base + m.index;
          perDoc[at].push({
            documentId: d.id,
            title: d.title,
            groupId: d.group_id,
            nth,
            before: readable(safeSlice(text, abs - CONTEXT, abs)),
            match: readable(m[0]),
            after: readable(safeSlice(text, abs + m[0].length, abs + m[0].length + CONTEXT)),
          });
          nth++;
          if (perDoc[at].length >= limit) break;
        }
        base += seg.length + NODE_SEP.length;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(WORKERS, docs.length) }, () => worker()));
  return perDoc.flat().slice(0, limit);
}
