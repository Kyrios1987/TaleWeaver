// 大纲正文（富文本 HTML）的工具函数
//
// 大纲 = 目录树（总纲 → 卷纲 → 章纲，结构由作品层级决定）+ 每纲一段富文本正文。
// 正文存 HTML：纯文本入口（新建卷弹窗）按行转成段落，与富文本是同一份数据（文档 06 第 4.2 节）。
import type { OutlineBody, OutlineData, OutlineMark, OutlineNode, OutlineTreeNode } from "./types";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** 纯文本（每行一段）→ 富文本 HTML */
export function textToHtml(text: string): OutlineBody {
  const lines = (text ?? "").replace(/\r\n?/g, "\n").split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) return "";
  return lines.map((l) => `<p>${esc(l)}</p>`).join("");
}

/** 旧版节点树 → 富文本 HTML（迁移用）：层级用嵌套列表表达 */
export function nodesToHtml(nodes: OutlineNode[]): OutlineBody {
  if (!Array.isArray(nodes) || nodes.length === 0) return "";
  const render = (list: OutlineNode[]): string =>
    `<ul>${list
      .map((n) => `<li><p>${esc(n?.text ?? "")}</p>${n?.children?.length ? render(n.children) : ""}</li>`)
      .join("")}</ul>`;
  return render(nodes);
}

/** 读到的 planning.outline 可能是旧版节点树，统一成富文本 HTML */
export function normalizeOutline(raw: unknown): OutlineData {
  const src = (raw ?? {}) as Record<string, unknown>;
  const body = (v: unknown): OutlineBody => {
    if (typeof v === "string") return v.includes("<") ? v : textToHtml(v);
    if (Array.isArray(v)) return nodesToHtml(v as OutlineNode[]);
    return "";
  };
  const map = (v: unknown): Record<string, OutlineBody> => {
    const out: Record<string, OutlineBody> = {};
    for (const [k, val] of Object.entries((v ?? {}) as Record<string, unknown>)) out[k] = body(val);
    return out;
  };
  const trees: Record<string, OutlineTreeNode[]> = {};
  for (const [k, v] of Object.entries((src.trees ?? {}) as Record<string, unknown>)) {
    if (Array.isArray(v)) trees[k] = sanitizeTree(v as OutlineTreeNode[]);
  }
  return { total: body(src.total), groups: map(src.groups), chapters: map(src.chapters), trees };
}

// ===== 导图树（树为主数据，文本模式是它的视图）=====

export const OUTLINE_MAX_DEPTH = 5; // 根 + 5 层 = 6 层
const newId = () => (globalThis.crypto?.randomUUID?.() ?? `n${Date.now()}${Math.random().toString(36).slice(2)}`);

function sanitizeTree(nodes: OutlineTreeNode[], depth = 1): OutlineTreeNode[] {
  if (depth > OUTLINE_MAX_DEPTH) return [];
  return nodes
    .filter((n) => n && typeof n === "object")
    .slice(0, 500)
    .map((n) => ({
      id: typeof n.id === "string" && n.id ? n.id : newId(),
      text: typeof n.text === "string" ? n.text : "",
      children: sanitizeTree(Array.isArray(n.children) ? n.children : [], depth + 1),
      marks: Array.isArray(n.marks) ? n.marks.filter((m) => m && ["foreshadow", "comment", "status"].includes(m.type)) : [],
    }));
}

/** 旧纯文字章纲迁移：每一行都归到最底层（5 级），直接挂根下 */
export function treeFromHtml(html: OutlineBody): OutlineTreeNode[] {
  const lines = htmlToText(html).split("\n").filter(Boolean);
  return lines.map((text) => ({ id: newId(), text, children: [], marks: [] }));
}

/** 树 → 纯文本行（前序遍历；空节点不占正文） */
export function treeToLines(nodes: OutlineTreeNode[]): string[] {
  const lines: string[] = [];
  const walk = (list: OutlineTreeNode[]) => {
    for (const n of list) {
      if (n.text.trim()) lines.push(n.text);
      walk(n.children ?? []);
    }
  };
  walk(nodes);
  return lines;
}

/** 树 → 富文本正文（导图和右栏大纲面板共用同一份数据） */
export function treeToHtml(nodes: OutlineTreeNode[]): OutlineBody {
  return textToHtml(treeToLines(nodes).join("\n"));
}

/**
 * 右栏大纲面板仍用富文本编辑：正文改字时尽量保留已有树层级。
 * 按行文字顺序匹配节点，匹配不到的新行挂到 5 级；空节点保留。
 */
export function syncTreeFromHtml(nodes: OutlineTreeNode[], html: OutlineBody): OutlineTreeNode[] {
  const lines = htmlToText(html).split("\n").filter(Boolean);
  const out: OutlineTreeNode[] = [];
  let li = 0;
  for (const n of nodes) {
    if (!n.text.trim()) {
      out.push(n); // 导图里的「空」节点不对应正文行，保留
      continue;
    }
    if (li < lines.length && lines[li] === n.text) {
      out.push(n); // 文字没变：整棵子树原样保留
      li++;
    }
    // 对不上的节点先跳过，下面用剩余行按原位置改写，尽量保住层级
  }
  // 文字被改过的行：用剩余行按顺序改写未匹配节点，剩下的新增为 5 级
  const rest = nodes.filter((n) => n.text.trim() && !out.includes(n));
  for (const n of rest) {
    if (li < lines.length) {
      out.push({ ...n, text: lines[li] });
      li++;
    }
  }
  for (; li < lines.length; li++) out.push({ id: newId(), text: lines[li], children: [], marks: [] });
  return sanitizeTree(out);
}

/** 写树时同步正文；写正文时同步树（幂等） */
export function setOutlineTree(outline: OutlineData, key: string, nodes: OutlineTreeNode[]): OutlineData {
  const next = { ...outline, trees: { ...(outline.trees ?? {}), [key]: sanitizeTree(nodes) } };
  return setOutlineBody(next, key, treeToHtml(nodes), true);
}

export function setOutlineBody(outline: OutlineData, key: string, html: OutlineBody, treeAlreadyWritten = false): OutlineData {
  const next = { ...outline };
  if (key === "total") next.total = html;
  else if (key.startsWith("g:")) next.groups = { ...(next.groups ?? {}), [key.slice(2)]: html };
  else next.chapters = { ...(next.chapters ?? {}), [key.slice(2)]: html };
  if (!treeAlreadyWritten && next.trees?.[key]) {
    next.trees = { ...next.trees, [key]: syncTreeFromHtml(next.trees[key], html) };
  }
  return next;
}

/**
 * 取某份纲的树；没有就从现有正文迁移。
 * 兜底树按 key + 正文缓存：调用方在 useMemo 里用，planning 每次更新都会重算；
 * 若每次现造新 id，导图会以为数据变了而反复 setData（独立窗导图闪烁根因之一）。
 */
const fallbackTrees = new Map<string, { body: OutlineBody; nodes: OutlineTreeNode[] }>();
export function treeOf(outline: OutlineData, key: string, body: OutlineBody): OutlineTreeNode[] {
  const hit = outline.trees?.[key];
  if (hit?.length) return hit;
  const cached = fallbackTrees.get(key);
  if (cached && cached.body === body) return cached.nodes;
  const migrated = treeFromHtml(body);
  const nodes = migrated.length ? migrated : [{ id: newId(), text: "", children: [], marks: [] }];
  fallbackTrees.set(key, { body, nodes });
  return nodes;
}

export function findOutlineNode(nodes: OutlineTreeNode[], id: string): OutlineTreeNode | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    const hit = findOutlineNode(n.children ?? [], id);
    if (hit) return hit;
  }
  return null;
}

function mapTree(nodes: OutlineTreeNode[], fn: (n: OutlineTreeNode) => OutlineTreeNode): OutlineTreeNode[] {
  return nodes.map((n) => {
    const next = fn(n);
    return { ...next, children: mapTree(next.children ?? [], fn) };
  });
}

/** 改节点文字 */
export function editOutlineNode(nodes: OutlineTreeNode[], id: string, text: string): OutlineTreeNode[] {
  return mapTree(nodes, (n) => (n.id === id ? { ...n, text } : n));
}

/** 加子节点（parentId 为空 = 根下一级），返回新树 */
export function addOutlineNode(nodes: OutlineTreeNode[], parentId: string | null, text = ""): OutlineTreeNode[] {
  const node: OutlineTreeNode = { id: newId(), text, children: [], marks: [] };
  if (!parentId) return [...nodes, node];
  return mapTree(nodes, (n) =>
    n.id === parentId && (n.children?.length ?? 0) < 500
      ? { ...n, children: [...(n.children ?? []), node] }
      : n,
  );
}

/** 删节点（连同子树） */
export function removeOutlineNode(nodes: OutlineTreeNode[], id: string): OutlineTreeNode[] {
  const drop = (list: OutlineTreeNode[]): OutlineTreeNode[] =>
    list.filter((n) => n.id !== id).map((n) => ({ ...n, children: drop(n.children ?? []) }));
  return drop(nodes);
}

function depthOf(nodes: OutlineTreeNode[], id: string, depth = 1): number {
  for (const n of nodes) {
    if (n.id === id) return depth;
    if (depth < OUTLINE_MAX_DEPTH) {
      const hit = depthOf(n.children ?? [], id, depth + 1);
      if (hit > 0) return hit;
    }
  }
  return 0;
}

/** 拖放移动：target 上作为子级 / 前 / 后；不允许跨章由调用方保证（各自一棵树） */
export function moveOutlineNode(
  nodes: OutlineTreeNode[],
  dragId: string,
  targetId: string,
  mode: "child" | "before" | "after",
): OutlineTreeNode[] {
  if (!dragId || dragId === targetId) return nodes;
  const drag = findOutlineNode(nodes, dragId);
  if (!drag) return nodes;
  const targetDepth = depthOf(nodes, targetId);
  if (!targetDepth) return nodes;
  const subtreeHeight = (() => {
    let max = 0;
    const walk = (n: OutlineTreeNode, d: number) => {
      max = Math.max(max, d);
      for (const c of n.children ?? []) walk(c, d + 1);
    };
    walk(drag, 1);
    return max;
  })();
  const newDepth = mode === "child" ? targetDepth + 1 : targetDepth;
  if (newDepth < 1 || newDepth + subtreeHeight - 1 > OUTLINE_MAX_DEPTH) return nodes;
  // 不能拖进自己的子树
  if (findOutlineNode(drag.children ?? [], targetId)) return nodes;

  const detach = (list: OutlineTreeNode[]): OutlineTreeNode[] =>
    list.filter((n) => n.id !== dragId).map((n) => ({ ...n, children: detach(n.children ?? []) }));
  const base = detach(nodes);
  const insert = (list: OutlineTreeNode[]): OutlineTreeNode[] => {
    const out: OutlineTreeNode[] = [];
    for (const n of list) {
      if (mode === "before" && n.id === targetId) out.push(drag);
      out.push({ ...n, children: insert(n.children ?? []) });
      if (mode === "after" && n.id === targetId) out.push(drag);
      if (mode === "child" && n.id === targetId) {
        out[out.length - 1] = { ...n, children: [...(n.children ?? []), drag] };
      }
    }
    return out;
  };
  return insert(base);
}

/** 升降级：把节点移到父节点的兄弟层（升级）或变成前一个兄弟的子节点（降级） */
export function shiftOutlineNode(nodes: OutlineTreeNode[], id: string, dir: -1 | 1): OutlineTreeNode[] {
  if (dir === 1) {
    const index = nodes.findIndex((n) => n.id === id);
    if (index > 0) {
      const prev = nodes[index - 1];
      if ((prev.children?.length ?? 0) >= 500) return nodes;
      const node = nodes[index];
      const next = [...nodes];
      next.splice(index, 1);
      next[index - 1] = { ...prev, children: [...(prev.children ?? []), node] };
      return next;
    }
  }
  const walk = (list: OutlineTreeNode[]): OutlineTreeNode[] => {
    const out: OutlineTreeNode[] = [];
    for (const n of list) {
      const kids = n.children ?? [];
      const hit = kids.findIndex((k) => k.id === id);
      if (hit >= 0 && dir === -1) {
        // 升一级：把子节点挪到父节点后面，不改动原对象
        out.push(kids[hit], ...kids.slice(0, hit), ...kids.slice(hit + 1));
        continue;
      }
      if (hit >= 0) {
        // dir=1 且上面没有同级可降级：不处理
      }
      out.push({ ...n, children: walk(kids) });
    }
    return out;
  };
  return walk(nodes);
}

/** 节点标记：同类型覆盖，伏笔回收保留配对信息 */
export function setOutlineMark(nodes: OutlineTreeNode[], id: string, mark: OutlineMark): OutlineTreeNode[] {
  return mapTree(nodes, (n) =>
    n.id === id
      ? { ...n, marks: [...(n.marks ?? []).filter((m) => m.type !== mark.type), mark] }
      : n,
  );
}

/**
 * 清除节点的全部标记（1.5.0 A3）。
 * 导图右键「清除标记」此前误调 setOutlineMark(foreshadow)，等于反过来打了个伏笔标记。
 * 只动目标节点，子节点的标记保留（与「删节点」不同，这里不连带）。
 */
export function clearOutlineMarks(nodes: OutlineTreeNode[], id: string): OutlineTreeNode[] {
  return mapTree(nodes, (n) => (n.id === id ? { ...n, marks: [] } : n));
}

/** 富文本 HTML → 纯文本（每段一行；搜索 / 摘要 / 字数用） */
export function htmlToText(html: string): string {
  if (!html) return "";
  const withBreaks = html
    .replace(/<\/(p|li|div|h[1-6]|tr|blockquote)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n");
  const el = document.createElement("div");
  el.innerHTML = withBreaks;
  return (el.textContent ?? "")
    .replace(/\u00a0/g, " ")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n");
}

/** 正文是否为空 */
export function bodyIsEmpty(html?: OutlineBody): boolean {
  return htmlToText(html ?? "").length === 0;
}

/** 正文有效字数（不计空白） */
export function bodyLength(html?: OutlineBody): number {
  return htmlToText(html ?? "").replace(/\s/g, "").length;
}
