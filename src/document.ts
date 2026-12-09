// Tiptap 编辑器 JSON 与后端「nodes 格式」双向转换
//
// 后端存储格式（store.rs / validate_document 约定）：
//   { schema_version:1, document_id, nodes:[{ id, type, content:[{ text, marks:[...] }] }] }
// Tiptap 编辑格式：
//   { type:"doc", content:[{ type, content:[{ type:"text", text, marks:[...] }] }] }
//
// marks 结构两边一致：{ type, attrs }，直接透传。

interface BackendRun {
  text?: string;
  marks?: unknown[];
}

interface BackendNode {
  id?: string;
  type?: string;
  attrs?: Record<string, unknown>;
  content?: BackendRun[];
}

export interface BackendDoc {
  schema_version: number;
  document_id: string;
  nodes: BackendNode[];
}

interface TiptapNode {
  type?: string;
  attrs?: Record<string, unknown>;
  text?: string;
  marks?: unknown[];
  content?: TiptapNode[];
}

// 编辑器 JSON → 后端格式
export function toBackend(doc: unknown, documentId: string): BackendDoc {
  const t = doc as TiptapNode | null | undefined;
  const content = Array.isArray(t?.content) ? t.content : [];
  const nodes: BackendNode[] = content.map((block, i) => {
    const runs = Array.isArray(block?.content) ? block.content : [];
    return {
      id: (block?.attrs?.id as string) || `n${i + 1}`,
      type: block?.type || "paragraph",
      ...(block?.attrs ? { attrs: block.attrs } : {}),
      content: runs.map((run) => ({
        text: typeof run?.text === "string" ? run.text : "",
        ...(Array.isArray(run?.marks) && run.marks.length > 0 ? { marks: run.marks } : {}),
      })),
    };
  });
  return { schema_version: 1, document_id: documentId, nodes };
}

/**
 * 把一份「可能是畸形的」content 归一成 run 数组（1.5.0 P0）。
 *
 * 现场：后端旧版 validate_document 允许 nodes[].content 写成字符串，
 * 前端 `(x ?? []).map` 直接 TypeError → React 整树卸载、全窗白屏不可自愈。
 * 新写入已在后端拒绝，但**历史库里已有的畸形稿仍要能打开**，所以读侧兜底：
 *   · 数组 → 逐项取 text / marks
 *   · 字符串 → 当成整段纯文本一个 run
 *   · 其它（null / 对象 / 数字）→ 空数组
 */
export function normalizeRuns(content: unknown): BackendRun[] {
  if (typeof content === "string") return content ? [{ text: content }] : [];
  if (!Array.isArray(content)) return [];
  return content.map((run) => {
    if (typeof run === "string") return { text: run };
    const r = run as BackendRun | null | undefined;
    return {
      text: typeof r?.text === "string" ? r.text : "",
      ...(Array.isArray(r?.marks) && r.marks.length > 0 ? { marks: r.marks } : {}),
    };
  });
}

/** 取一份文档的 nodes 数组，非数组一律当空（畸形稿不再抛异常）。 */
export function docNodes(doc: unknown): BackendNode[] {
  const nodes = (doc as BackendDoc | null | undefined)?.nodes;
  if (!Array.isArray(nodes)) return [];
  return nodes.filter((n): n is BackendNode => Boolean(n) && typeof n === "object");
}

// 后端格式 → 编辑器 JSON
export function fromBackend(doc: unknown): TiptapNode {
  const content: TiptapNode[] = docNodes(doc).map((block) => ({
    type: block?.type || "paragraph",
    ...(block?.attrs ? { attrs: block.attrs } : {}),
    content: normalizeRuns(block?.content).map((run) => ({
      type: "text",
      text: typeof run.text === "string" ? run.text : "",
      ...(Array.isArray(run.marks) && run.marks.length > 0 ? { marks: run.marks } : {}),
    })),
  }));
  return { type: "doc", content };
}
