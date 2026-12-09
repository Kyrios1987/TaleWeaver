// AI 能力是否可用（用户 2026-12-07 定：AI 插件停用后所有 AI 入口统一置灰并提示需接入 API）
//
// 两个条件同时满足才算可用：
//   1. AI 插件处于启用状态（图标栏 ⚙ 里可停用；停用后入口仍然显示但置灰）
//   2. 已接入 API（配了 Key）
// 所有 AI 入口（面板 ✨AI / ✨完善、提取章纲、正文选中右键 ✨AI、AI 校对、起名 AI、AI 助手面板）
// 共用这一份状态，改了插件开关或 AI 配置后由 invalidateAiState() 通知大家刷新。
import { useEffect, useState } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { api } from "./client";

export interface AiState {
  /** AI 插件是否启用 */
  pluginEnabled: boolean;
  /** 是否已接入 API Key */
  hasKey: boolean;
  /** 1.6.0 #2：后端是否已配置模型（接口地址 + 模型名都非空） */
  configured: boolean;
}

const TOPIC = "tw:ai-state";
let cache: Promise<AiState> | null = null;

export function loadAiState(force = false): Promise<AiState> {
  if (force || !cache) {
    cache = Promise.all([
      api.pluginStates().catch(() => ({ plugins: {} as Record<string, boolean> })),
      api.aiConfig().catch(() => ({ hasKey: false })),
    ]).then(([plugins, config]) => {
      const cfg = config as { hasKey?: boolean; baseUrl?: string; model?: string };
      return {
        // 没记录过就按启用处理（插件默认装上）
        pluginEnabled: plugins.plugins?.ai !== false,
        hasKey: Boolean(cfg.hasKey),
        // 1.6.0 #2：出厂全空配置 = 未配置模型
        configured: Boolean(cfg.baseUrl?.trim() && cfg.model?.trim()),
      };
    });
  }
  return cache;
}

/** 插件开关 / AI 配置改动后调用：丢掉缓存并通知所有入口刷新 */
export function invalidateAiState(): void {
  cache = null;
  void emit(TOPIC, null);
}

/** 不可用时的统一提示 */
export function aiTip(state: AiState | null): string {
  if (!state) return "";
  if (!state.pluginEnabled) return "AI 插件已停用，启用并接入 API 后可用";
  // 1.6.0 #2：区分「没配模型」与「没填 Key」两种空态
  if (!state.configured) return "未配置模型，请到 设置 → AI 接入 添加模型";
  // 「接入 API 后可用」在「设置里明明列着一条模型」时是纯误导：用户看不出缺的是 Key，
  // 也想不到要回设置重填一次。直接点名缺什么、去哪儿补。
  if (!state.hasKey) return "已添加模型但缺少 API Key，请到 设置 → AI 接入 重新填写";
  return "";
}

/** 各入口共用：available = 能不能点；tip = 置灰时的提示 */
export function useAiState(): { state: AiState | null; available: boolean; tip: string } {
  const [state, setState] = useState<AiState | null>(null);
  useEffect(() => {
    let alive = true;
    const read = () => {
      void loadAiState(true).then((s) => {
        if (alive) setState(s);
      });
    };
    read();
    const off = listen(TOPIC, read);
    return () => {
      alive = false;
      void off.then((f) => f());
    };
  }, []);
  return {
    state,
    available: Boolean(state?.pluginEnabled && state?.configured && state?.hasKey),
    tip: aiTip(state),
  };
}
