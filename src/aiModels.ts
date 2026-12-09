// 多个完整 AI 模型配置（各自接口地址 + Key + 模型名），默认项同步给后端 ai.json。
// 后端仍只维护一份「当前配置」；切换模型时先把该条目写回后端，再发请求。
import { api, invalidateAiConfig } from "./api/client";
import { invalidateAiState } from "./api/ai";
import type { AiConfigStatus, AiThinkingKind } from "./types";

/**
 * 思考能力调节方式（1.6.0 #3）：TS 侧镜像 src-tauri/src/ai.rs 的 thinking_kind 纯函数，
 * 规则逐条照抄（gemini→budget；deepseek/kimi→model；openai/gpt/o 系→effort；其余 none）。
 * 编辑草稿（未激活的新模型）用它按 baseUrl+model 现算，零 IPC。两边规则改动必须同步。
 */
export function thinkingKind(baseUrl: string, model: string): AiThinkingKind {
  if (!baseUrl.trim()) return "none";
  const host = baseUrl.toLowerCase();
  const name = model.toLowerCase();
  if (host.includes("generativelanguage") || host.includes("googleapis") || name.includes("gemini")) {
    return "budget";
  }
  if (host.includes("deepseek") || name.includes("deepseek")) return "model";
  if (host.includes("moonshot") || name.includes("kimi") || name.startsWith("k2")) return "model";
  if (
    host.includes("openai") ||
    name.startsWith("gpt-") ||
    name.startsWith("o1") ||
    name.startsWith("o3") ||
    name.startsWith("o4")
  ) {
    return "effort";
  }
  return "none";
}

export interface AiModelConfig {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  thinkingModel?: string;
  effort?: string;
  budget?: number | null;
  price?: number | null;
  balance?: number | null;
}

const LIST_KEY = "tw.ai.models";
const DEFAULT_KEY = "tw.ai.defaultModel";

export function loadAiModels(): AiModelConfig[] {
  try {
    const raw = JSON.parse(localStorage.getItem(LIST_KEY) ?? "[]") as AiModelConfig[];
    return Array.isArray(raw) ? raw.filter((m) => m && typeof m.baseUrl === "string" && typeof m.model === "string") : [];
  } catch {
    return [];
  }
}

export function saveAiModels(list: AiModelConfig[], defaultId: string): void {
  localStorage.setItem(LIST_KEY, JSON.stringify(list));
  localStorage.setItem(DEFAULT_KEY, defaultId);
}

export function currentModelId(): string {
  return localStorage.getItem(DEFAULT_KEY) ?? "";
}

/** 首次使用时把后端现有配置变成一条模型条目（仅老用户升级迁移；新装全空配置不生成） */
export async function ensureAiModels(status?: AiConfigStatus | null): Promise<AiModelConfig[]> {
  const list = loadAiModels();
  if (list.length) return list;
  const cfg = status ?? (await api.aiConfig().catch(() => null));
  if (!cfg) return list;
  // 1.6.0 #2：后端配置为空（新装出厂全空）时不自动生成条目，让用户从 0 添加
  if (!cfg.baseUrl?.trim() || !cfg.model?.trim()) return list;
  const entry: AiModelConfig = {
    id: crypto.randomUUID(),
    name: `${cfg.provider || "模型"} · ${cfg.model}`,
    baseUrl: cfg.baseUrl,
    apiKey: "", // 后端 ai.json 已有 Key，不需要再存一份
    model: cfg.model,
    thinkingModel: cfg.thinkingModel ?? undefined,
    effort: cfg.reasoningEffort ?? undefined,
    budget: cfg.thinkingBudget ?? null,
    price: cfg.pricePerToken ?? null,
    balance: cfg.balance ?? null,
  };
  saveAiModels([entry], entry.id);
  return [entry];
}

/** 切换默认模型：写回后端，后续所有 AI 入口都用这个配置 */
export async function activateAiModel(id: string): Promise<void> {
  const list = loadAiModels();
  const hit = list.find((m) => m.id === id);
  if (!hit) return;
  localStorage.setItem(DEFAULT_KEY, id);
  await api.setAiConfig({
    baseUrl: hit.baseUrl,
    model: hit.model,
    ...(hit.apiKey.trim() ? { apiKey: hit.apiKey.trim() } : {}),
    thinkingModel: hit.thinkingModel ?? null,
    reasoningEffort: hit.effort || null,
    thinkingBudget: hit.budget ?? null,
    pricePerToken: hit.price ?? null,
    balance: hit.balance ?? null,
  });
  invalidateAiConfig();
  invalidateAiState();
}

/**
 * 1.6.0 #2：删光模型后把后端配置也清空（baseUrl/model/Key 全空），
 * 让所有 AI 入口回到「未配置模型」的置灰口径，而不是残留最后一条配置。
 */
export async function clearBackendAiConfig(): Promise<void> {
  localStorage.removeItem(DEFAULT_KEY);
  await api.setAiConfig({
    provider: "",
    baseUrl: "",
    apiKey: "",
    model: "",
    thinkingModel: null,
    reasoningEffort: null,
    thinkingBudget: null,
    pricePerToken: null,
    balance: null,
  });
  invalidateAiConfig();
  invalidateAiState();
}
