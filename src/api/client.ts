// 后端 RPC 封装 —— 统一走 project_request 命令
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import type {
  AiConfigStatus,
  ProjectDetails,
  ProjectSummary,
  Work,
  SaveResult,
  Marker,
  RevisionSummary,
  MindmapParseResult,
  StructureRequest,
  StructureResult,
} from "../types";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

async function request(method: Method, path: string, body?: unknown): Promise<any> {
  return invoke("project_request", {
    method,
    path,
    body: body ?? null,
  });
}

export interface AiContextBlock {
  id: string;
  title: string;
  chars: number;
  /** 1.8.5：这块里具体装了谁（角色名 / 设定路径），空数组＝这块没有名单可列 */
  items: string[];
}

export interface AiContextStats {
  budget: number;
  used: number;
  utilization: number;
  charactersTotal: number;
  charactersHit: number;
  settingsTotal: number;
  settingsHit: number;
  droppedBlocks: string[];
}

/** 写前上下文包：正文 / 上一章结尾 / 章纲 / 总纲 / 命中角色 / 命中设定 都由后端组装 */
export interface AiContextResult {
  text: string;
  stats: AiContextStats;
  blocks: AiContextBlock[];
}

/** 1.8.4：AI 会话（跟书绑定，存在 library.db 的 ai_chats 表里） */
export interface AiChatRecord {
  id: string;
  title: string;
  messages: { role: string; content: string }[];
  updatedAt: number;
}

export const api = {
  // 作品库
  listProjects: (): Promise<ProjectSummary[]> => request("GET", "/projects"),
  createProject: (
    type: string,
    title: string,
    meta?: Record<string, unknown>,
  ): Promise<ProjectSummary> => request("POST", "/projects", { type, title, ...(meta ?? {}) }),
  projectDetails: (id: string): Promise<ProjectDetails> => request("GET", `/projects/${id}`),
  /**
   * 写前上下文包（1.8.3）：把「本章正文 + 上一章结尾 + 本章章纲 + 总纲 + 命中角色 + 命中设定」
   * 交给后端组装——命中是按本章正文判定的，角色只给读到的人，设定连带祖先链。
   * `text` 传编辑器里还没落盘的最新稿（省略则用库里的稿）。
   */
  aiContext: (id: string, doc: string, text?: string): Promise<AiContextResult> =>
    request("POST", `/projects/${id}/documents/${doc}/ai-context`, text === undefined ? {} : { text }),
  // 只改传进去的键：title / author / status / coverColor / icon / iconColor / coverImage
  updateProjectInfo: (id: string, patch: Record<string, unknown>): Promise<ProjectDetails> =>
    request("PATCH", `/projects/${id}`, patch),
  deleteProject: (id: string): Promise<void> => request("DELETE", `/projects/${id}`),

  // 实际编辑时长（分钟，按天累计）
  addEditTime: (id: string, day: string, minutes: number): Promise<{ editMinutes: number }> =>
    request("POST", `/projects/${id}/edit-time`, { day, minutes }),

  // 卷/集/幕
  addGroup: (id: string, title: string): Promise<{ id: string; title: string }> =>
    request("POST", `/projects/${id}/groups`, { title }),
  renameGroup: (id: string, group: string, title: string) =>
    request("PATCH", `/projects/${id}/groups/${group}`, { title }),
  /** 删除卷：mode = "delete" 连同卷内章节一起删（不可恢复）；"release" 只删卷、章节变未归属 */
  deleteGroup: (id: string, group: string, mode: "delete" | "release"): Promise<ProjectDetails> =>
    request("DELETE", `/projects/${id}/groups/${group}`, { mode }),

  // 章节/场/Cut
  addDocument: (id: string, title: string, groupId?: string): Promise<unknown> =>
    request("POST", `/projects/${id}/documents`, { title, groupId }),
  updateDocument: (id: string, doc: string, title: string, groupId?: string) =>
    request("PATCH", `/projects/${id}/documents/${doc}`, { title, groupId }),
  moveDocument: (id: string, doc: string, groupId: string | null, before: string | null) =>
    request("PUT", `/projects/${id}/documents/${doc}/position`, { groupId, before }),
  /** 删除一条手动定稿版本，返回最新历史列表（文档 06 §5.3） */
  deleteRevision: (id: string, doc: string, revision: string): Promise<RevisionSummary[]> =>
    request("DELETE", `/projects/${id}/documents/${doc}/revisions`, { revision }),
  /** 在资源管理器里定位文件（导出后用） */
  reveal: (id: string, path: string): Promise<{ ok: boolean }> =>
    request("POST", `/projects/${id}/reveal`, { path }),
  deleteDocument: (id: string, doc: string): Promise<ProjectDetails> =>
    request("DELETE", `/projects/${id}/documents/${doc}`),

  // 正文
  loadWork: (id: string, doc: string): Promise<Work> => request("GET", `/projects/${id}/documents/${doc}`),
  saveWork: (id: string, doc: string, generation: number, operationId: string, document: unknown, writingDay?: string): Promise<SaveResult> =>
    request("PUT", `/projects/${id}/documents/${doc}/work`, {
      generation,
      operationId,
      document,
      writingDay,
    }),

  // 版本（定稿）
  loadHistory: (id: string, doc: string) => request("GET", `/projects/${id}/documents/${doc}/revisions`),
  loadRevision: (id: string, doc: string, revision: string) =>
    request("GET", `/projects/${id}/documents/${doc}/revisions/${revision}`),
  createRevision: (id: string, doc: string, generation: number, operationId: string, label: string) =>
    request("POST", `/projects/${id}/documents/${doc}/revisions`, { generation, operationId, label }),

  // 快照 / 备份（分支功能已按用户 2026-12-06 决定删除）
  listSnapshots: (id: string) => request("GET", `/projects/${id}/snapshots`),
  takeSnapshot: (id: string, label: string) => request("POST", `/projects/${id}/snapshots`, { label }),
  exportBackup: (id: string, path: string) => request("POST", `/projects/${id}/backup`, { path }),
  inspectBackup: (path: string) => request("POST", "/projects/backup/inspect", { path }),
  restoreBackup: (path: string) => request("POST", "/projects/backup/restore", { path }),

  // 整本作品单文件包（*.twbook）：导出 / 校验 / 导入（导入也认文件夹形态的备份）
  exportPackage: (id: string, path: string): Promise<{ title: string; path: string; documents: number; revisions: number }> =>
    request("POST", `/projects/${id}/package`, { path }),
  inspectPackage: (path: string): Promise<{ title: string; path: string; documents: number; revisions: number }> =>
    request("POST", "/projects/package/inspect", { path }),
  restorePackage: (path: string): Promise<ProjectSummary> =>
    request("POST", "/projects/package/restore", { path }),

  // 外部文稿导入（txt / md / docx，按章节标题行自动拆章）
  importManuscript: (path: string, type?: string, title?: string): Promise<{ project: string; title: string; chapters: number; words: number }> =>
    request("POST", "/projects/import", { path, type, title }),
  importManuscriptInto: (id: string, path: string, groupId?: string | null): Promise<{ chapters: number; words: number; firstDocument: string | null; groupId: string | null }> =>
    request("POST", `/projects/${id}/import`, { path, groupId: groupId ?? null }),

  // 导出（章/卷/整本 × txt/md/docx/pdf）
  // typography：只有「沿用正文排版」才传（docx / pdf 生效）；不传时请求体与原来完全一致
  /** 整本「每章一个文件打包」：返回 zip 路径（文档 05 §5 / §7） */
  exportPacked: (
    id: string,
    format: string,
    dir: string,
    typography?: unknown,
  ): Promise<{ path: string }> =>
    request("POST", `/projects/${id}/export/packed`, { format, dir, typography }),
  exportWork: (
    id: string,
    granularity: string,
    format: string,
    dir: string,
    target?: string,
    cover?: boolean,
    toc?: boolean,
    typography?: unknown,
  ): Promise<{ path: string }> => {
    const body: Record<string, unknown> = { granularity, format, dir, target, cover, toc };
    if (typography != null) body.typography = typography;
    return request("POST", `/projects/${id}/export`, body);
  },

  // 成稿预览（与导出共用同一份渲染结果）
  preview: (
    id: string,
    granularity: string,
    target?: string,
  ): Promise<{ sections: unknown[] }> =>
    request("POST", `/projects/${id}/preview`, { granularity, target }),

  // 资料（角色/设定/大纲等，planning_state）
  loadPlanning: (id: string) => request("GET", `/projects/${id}/planning`),
  savePlanning: (id: string, generation: number, content: unknown) =>
    request("PUT", `/projects/${id}/planning`, { generation, content }),

  // 作品附件（动漫分镜图等）：复制进作品库 / 读出为 data URL
  importAsset: (id: string, path: string): Promise<{ asset: string }> =>
    request("POST", `/projects/${id}/assets`, { path }),
  readAsset: (id: string, name: string): Promise<{ dataUrl: string }> =>
    request("GET", `/projects/${id}/assets/${name}`),
  // 选图后先预览（新建作品时作品目录还不存在，无法先导入）
  previewImage: (path: string): Promise<{ dataUrl: string }> =>
    request("POST", "/image-preview", { path }),

  // 写作统计
  writingDays: (id: string) => request("GET", `/projects/${id}/writing-days`),

  // 标记扫描（高亮 / 伏笔 / 批注 / 状态）
  markers: (id: string): Promise<Marker[]> => request("GET", `/projects/${id}/markers`),

  // AI 接入
  aiConfig: (): Promise<AiConfigStatus> => request("GET", "/ai/config"),
  setAiConfig: (cfg: Record<string, unknown>): Promise<AiConfigStatus> =>
    request("PUT", "/ai/config", cfg),
  // 当前接口下可用的模型列表（用户手动选择，文档 01 第 5.2 节）
  aiModels: (): Promise<{ models: string[] }> => request("GET", "/ai/models"),
  // 1.6.0 #3：测试连接（对传入配置发最小 chat 请求；apiKey 空时用后端已存 Key）
  aiTest: (cfg: { baseUrl: string; model: string; apiKey?: string }): Promise<{ ok: boolean }> =>
    request("POST", "/ai/test", cfg),
  // 余额查询：仅平台提供官方接口时可用
  aiBalance: (): Promise<{ balance: number; currency: string }> => request("GET", "/ai/balance"),
  aiChat: (
    messages: { role: string; content: string }[],
    model?: string,
    temperature?: number,
    /**
     * 1.8.0：本次请求的超时毫秒数（脑图转换每次分支传 45000）。
     * **不传 = 不设超时**，既有 AI 入口（提取章纲 / 校对 / 生成正文）行为逐字节不变。
     * 后端把它夹在 5s~180s 之间，所以传 0 或负数不会让请求瞬间失败。
     */
    timeoutMs?: number,
  ): Promise<{
    content: string;
    usage: { prompt_tokens?: number; completion_tokens?: number };
    /**
     * 1.8.1：上游的 `finish_reason`（`stop` / `length` / 空串）。
     * `length` = 输出被上限截断，调用方要把它说成「截断」而不是「模型没判出来」。
     * 可选：老后端不返回这个键，前端按未知处理。
     */
    finishReason?: string;
  }> => {
    const body: Record<string, unknown> = { messages, model, temperature };
    // 只在显式给了才带上这个键：传 undefined 会被 serde 序列化成 null，
    // 后端 `as_u64()` 对 null 返回 None 也是「不设超时」，但让请求体保持原样更稳妥
    if (timeoutMs != null) body.timeoutMs = timeoutMs;
    return request("POST", "/ai/chat", body);
  },

  /**
   * 1.9.0：带上下文的 AI 请求。后端先按章节组包（角色/设定/章纲/上一章结尾），
   * 再把资料塞进 messages 首条 system 之后，然后才发上游。
   * **旧的 `/ai/chat` 原样保留**——不需要作品资料的调用继续走它。
   */
  aiChatWithContext: (
    id: string,
    doc: string,
    messages: { role: string; content: string }[],
    opts?: { text?: string; model?: string; timeoutMs?: number },
  ): Promise<{ content: string; usage: { prompt_tokens?: number; completion_tokens?: number }; finishReason?: string }> =>
    request("POST", `/projects/${id}/documents/${doc}/ai-chat`, {
      messages,
      ...(opts?.text != null ? { text: opts.text } : {}),
      ...(opts?.model ? { model: opts.model } : {}),
      ...(opts?.timeoutMs != null ? { timeoutMs: opts.timeoutMs } : {}),
    }),

  // AI 会话（1.8.4）：跟书绑定，落 library.db；以前只在 localStorage 里
  aiChats: (id: string): Promise<AiChatRecord[]> => request("GET", `/projects/${id}/ai-chats`),
  /** 1.8.5：改会话标题（只动 title，不顶时间戳） */
  aiChatRename: (id: string, chat: string, title: string): Promise<{ ok: boolean; title: string }> =>
    request("PATCH", `/projects/${id}/ai-chats/${chat}`, { title }),
  saveAiChat: (
    id: string,
    chat: string,
    body: { title: string; messages: { role: string; content: string }[] },
  ): Promise<{ id: string; updatedAt: number }> => request("PUT", `/projects/${id}/ai-chats/${chat}`, body),
  deleteAiChat: (id: string, chat: string): Promise<{ ok: boolean }> =>
    request("DELETE", `/projects/${id}/ai-chats/${chat}`),

  // 插件 / 资料库
  listPlugins: () => request("GET", "/plugins"),
  // 插件启用 / 停用（文档 01 第 4 节：部件可选安装，可不装）
  pluginStates: (): Promise<{ plugins: Record<string, boolean> }> => request("GET", "/plugins/state"),
  setPluginState: (id: string, enabled: boolean): Promise<{ plugins: Record<string, boolean> }> =>
    request("PUT", "/plugins/state", { id, enabled }),
  // 安装 / 卸载参考资料库插件（.twplugin）；expected 为当前已装版本（未装传 null）
  changeReferencePlugin: (
    plugin: unknown,
    expected: number | null,
  ): Promise<{ id: string; name: string; version: number; packCount: number }[]> =>
    request("PUT", "/plugins/reference-library", { plugin, expected }),
  // 读本地插件安装包清单
  pluginManifest: (path: string): Promise<unknown> => request("POST", "/plugin-manifest", { path }),
  libraryState: (update?: unknown) => request("PUT", "/library", update),
  libraryPacks: () => request("GET", "/library/packs"),

  // 作品库位置（文档 07 第 4 节：默认值 + 可改 / 迁移）
  libraryLocation: (): Promise<{ path: string; writable: boolean }> =>
    request("GET", "/library/location"),
  setLibraryLocation: (path: string): Promise<{ path: string }> =>
    request("PUT", "/library/location", { path }),

  // ===== 1.8.0 脑图导入 / 转换 =====
  /**
   * 解析外部脑图文件（.xmind / .mm / .opml），只读，不落盘、不依赖作品。
   * 格式按**内容**嗅探，扩展名只做提示（PRD 7.1.2），所以把 `.mm` 改名成 `.xmind` 照样能解析。
   * 错误一律是用户可读文案（空文件 / 超 64MB / 无法解析 / 节点过多），由调用方原样展示。
   */
  parseMindmap: (path: string): Promise<MindmapParseResult> =>
    request("POST", "/mindmap/parse", { path }),

  /**
   * 批量建卷章（1 次 IPC = 1 个事务，200 章不再 200 次开库）。
   * `mode=rebuild` 必须带 `rebuild.text`（keep / purge）—— D-1 要求由用户当场选，不设默认值。
   */
  applyStructure: (id: string, plan: StructureRequest): Promise<StructureResult> =>
    request("POST", `/projects/${id}/structure/apply`, plan),
};

// ===== AI 调用：思考模型开关 =====
// DeepSeek / Kimi 这类平台靠「推理模型 / 快速模型」切换思考能力（文档 01 第 5.2 节），
// 开关存在本机，所有 AI 入口共用。
const THINKING_KEY = "tw.ai.useThinking";
let configCache: Promise<AiConfigStatus> | null = null;

export function useThinkingModel(): boolean {
  try {
    return localStorage.getItem(THINKING_KEY) === "1";
  } catch {
    return false;
  }
}

export function setUseThinkingModel(on: boolean): void {
  try {
    localStorage.setItem(THINKING_KEY, on ? "1" : "0");
  } catch {
    /* 本机存储不可用时忽略：只在本次会话内生效 */
  }
}

/** 配置改动后调用，让下次调用重新读取 */
export function invalidateAiConfig(): void {
  configCache = null;
}

/**
 * 统一的 AI 对话入口：开了「使用思考模型」就自动换成思考模型。
 *
 * 1.9.0：多了一个 `timeoutMs`。以前这里不透传超时，于是**长文本请求（整章一致性检查、
 * 资料提取、校对）实际是不设超时**——上游不回包时界面就一直转，用户只能关窗口。
 * 现在按调用场景传值，后端照旧夹在 5s~180s。
 */
export async function aiChatAuto(
  messages: { role: string; content: string }[],
  timeoutMs?: number,
): Promise<{ content: string; usage: { prompt_tokens?: number; completion_tokens?: number } }> {
  if (!useThinkingModel()) return api.aiChat(messages, undefined, undefined, timeoutMs);
  configCache ??= api.aiConfig();
  const cfg = await configCache.catch(() => null);
  return api.aiChat(messages, cfg?.thinkingModel || undefined, undefined, timeoutMs);
}

/**
 * 1.9.0：带作品上下文的对话入口（思考模型照旧由前端决定）。
 *
 * 和 `aiChatAuto` 的区别只有一点：请求由后端先补「这一章到底有谁、有哪些设定」。
 * 组包失败（章节不存在等）会直接抛错，**不会**悄悄退化成一个没有上下文的请求。
 */
export async function aiChatInProject(
  projectId: string,
  docId: string,
  messages: { role: string; content: string }[],
  opts?: { text?: string; timeoutMs?: number },
): Promise<{ content: string; usage: { prompt_tokens?: number; completion_tokens?: number } }> {
  let model: string | undefined;
  if (useThinkingModel()) {
    configCache ??= api.aiConfig();
    const cfg = await configCache.catch(() => null);
    model = cfg?.thinkingModel || undefined;
  }
  return api.aiChatWithContext(projectId, docId, messages, { ...opts, model });
}

// ── 1.8.4 流式对话 ────────────────────────────────────────────────// 为什么不复用一个 invoke 拿结果：Tauri 的 invoke 是「一请求一响应」，
// 中间态全靠 `emit` 事件推。事件名固定成 "ai-stream"，用 payload.id 分流。

export interface AiStreamEvent {
  id: string;
  kind: "delta" | "done" | "failed";
  /** kind=delta 时的增量文本 */
  text?: string;
  /** kind=done：上游 finish_reason（stop / length / 空串） */
  finishReason?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  /** kind=done：是否被「停止」按钮截断（已收到的内容仍然有效） */
  cancelled?: boolean;
  /** kind=failed：给用户看的错误文案 */
  message?: string;
}

/**
 * 起一路流，等它收尾。返回的 Promise 在「done / failed」时 settle：
 *
 * - 正常结束 → `{ content, finishReason, usage }`
 * - 用户点了停止 → `{ content: 已收到的部分, cancelled: true }`（不抛错，半截答案也是答案）
 * - 后端报错 → reject，message 直接可展示
 *
 * `onDelta` 每来一段增量调一次，调用方自己累加（这样面板的 setState 只动一个字符串）。
 */
export async function aiChatStream(
  id: string,
  body: { messages: { role: string; content: string }[]; model?: string; temperature?: number },
  onDelta: (text: string) => void,
): Promise<{ content: string; finishReason: string; cancelled: boolean; usage: AiStreamEvent["usage"] }> {
  let acc = "";
  let settle!: (v: { content: string; finishReason: string; cancelled: boolean; usage: AiStreamEvent["usage"] }) => void;
  let fail!: (e: Error) => void;
  const done = new Promise<{ content: string; finishReason: string; cancelled: boolean; usage: AiStreamEvent["usage"] }>(
    (resolve, reject) => {
      settle = resolve;
      fail = reject;
    },
  );
  const unlisten = await listen<AiStreamEvent>("ai-stream", (event) => {
    const e = event.payload;
    if (!e || e.id !== id) return;
    if (e.kind === "delta") {
      const text = e.text ?? "";
      acc += text;
      if (text) onDelta(text);
      return;
    }
    unlisten();
    if (e.kind === "done") {
      settle({ content: acc, finishReason: e.finishReason ?? "", cancelled: Boolean(e.cancelled), usage: e.usage });
    } else {
      fail(new Error(e.message || "流式请求失败"));
    }
  });
  try {
    await invoke("ai_chat_stream", { id, body });
  } catch (err) {
    // invoke 都没发出去（命令缺失 / 参数序列化失败）：别留下一个永远等不到事件的监听器
    unlisten();
    throw err;
  }
  return done;
}

/** 停止某一路流：后端在下一行 SSE 处收尾，已推出去的内容保留 */
export async function aiChatCancel(id: string): Promise<void> {
  await invoke("ai_chat_cancel", { id });
}
