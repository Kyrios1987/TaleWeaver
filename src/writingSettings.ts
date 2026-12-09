// 全局写作偏好（设置面板「写作 / 界面」页）
//
// 与 theme.ts 的分工：
//   · theme.ts::Appearance   = 外观（主题 / 高亮主题 / 每色命名 / 网格线）
//   · theme.ts::Typography   = 作品级排版参数
//   · 本模块                = 全局写作行为（滚屏 / 自动高亮 / 净化 / 引号 / 提醒 / 目标字数 / 复制格式 / 界面档位）
//
// 全部存 localStorage，读取时收敛到合法值，改动后通知订阅者立即生效。

// ===== 自动滚屏（蓝本口径）=====
/** 换行时滚动 = true；回车时滚动 = false */
export type LineScrollMode = "newline" | "enter";
/** 内容达到可视区百分之多少高度时滚屏（蓝本 10%~90%，默认 30%） */
export const BOTTOM_SPACE_OPTIONS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9] as const;

// ===== 自动高亮（蓝本口径）=====
/** 首次出现 / 每次出现 */
export type HighlightOccurrence = "first" | "every";
/** 下划线高亮 / 仅高亮（仅高亮 = 我们项目既有的「只改底色」） */
export type HighlightFormat = "underline" | "only";

// ===== 界面档位 =====
export type UiLevel = "simple" | "full";

export interface WritingSettings {
  // 自动滚屏
  lineScroll: LineScrollMode;
  bottomSpace: number;
  // 自动高亮
  autoHighlightRole: boolean;
  autoHighlightSetting: boolean;
  highlightOccurrence: HighlightOccurrence;
  highlightFormat: HighlightFormat;
  // 净化（一键排版时）
  stripEmptyLines: boolean;
  stripSpaces: boolean;
  // 引号等双符号自动补齐
  autoQuote: boolean;
  // 复制粘贴
  copyWithFormat: boolean;
  // 写作提醒
  sitMinutes: number;
  /** 全局目标字数（全部章节共用；单章覆盖已于 1.2.0 取消）：达到「目标 − 500」时提示收尾 */
  targetWords: number;
  // 界面
  uiLevel: UiLevel;
}

const KEY = "tw.writingSettings";

export const DEFAULT_WRITING: WritingSettings = {
  lineScroll: "newline",
  bottomSpace: 0.3,
  autoHighlightRole: true,
  autoHighlightSetting: true,
  highlightOccurrence: "first",
  highlightFormat: "underline",
  stripEmptyLines: true,
  stripSpaces: false,
  autoQuote: true,
  copyWithFormat: false,
  sitMinutes: 40,
  targetWords: 4000,
  uiLevel: "full",
};

const bool = (v: unknown, dflt: boolean) => (typeof v === "boolean" ? v : dflt);
const int = (v: unknown, min: number, max: number, dflt: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : dflt;
};

function read(): WritingSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<WritingSettings>;
    return {
      lineScroll: raw.lineScroll === "enter" ? "enter" : "newline",
      bottomSpace: (BOTTOM_SPACE_OPTIONS as readonly number[]).includes(Number(raw.bottomSpace))
        ? Number(raw.bottomSpace)
        : DEFAULT_WRITING.bottomSpace,
      autoHighlightRole: bool(raw.autoHighlightRole, DEFAULT_WRITING.autoHighlightRole),
      autoHighlightSetting: bool(raw.autoHighlightSetting, DEFAULT_WRITING.autoHighlightSetting),
      highlightOccurrence: raw.highlightOccurrence === "every" ? "every" : "first",
      highlightFormat: raw.highlightFormat === "only" ? "only" : "underline",
      stripEmptyLines: bool(raw.stripEmptyLines, DEFAULT_WRITING.stripEmptyLines),
      stripSpaces: bool(raw.stripSpaces, DEFAULT_WRITING.stripSpaces),
      autoQuote: bool(raw.autoQuote, DEFAULT_WRITING.autoQuote),
      copyWithFormat: bool(raw.copyWithFormat, DEFAULT_WRITING.copyWithFormat),
      sitMinutes: int(raw.sitMinutes, 1, 240, DEFAULT_WRITING.sitMinutes),
      targetWords: int(raw.targetWords, 100, 100000, DEFAULT_WRITING.targetWords),
      uiLevel: raw.uiLevel === "simple" ? "simple" : "full",
    };
  } catch {
    return { ...DEFAULT_WRITING };
  }
}

let current: WritingSettings = read();
const listeners = new Set<(s: WritingSettings) => void>();

export function getWritingSettings(): WritingSettings {
  return current;
}

export function setWritingSettings(patch: Partial<WritingSettings>): WritingSettings {
  current = { ...current, ...patch };
  localStorage.setItem(KEY, JSON.stringify(current));
  listeners.forEach((fn) => fn(current));
  return current;
}

export function resetWritingSettings(): WritingSettings {
  return setWritingSettings({ ...DEFAULT_WRITING });
}

export function subscribeWritingSettings(fn: (s: WritingSettings) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
