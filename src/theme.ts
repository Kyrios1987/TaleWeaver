// 外观与排版参数（文档 03 美术风格 / 04 第 12 节 / 06 第 4.3 节）
//
// 分两层存储，边界按文档：
//   · 全局外观（跨作品一致）→ localStorage：主题模式、高亮主题、高亮每色命名、网格线样式与颜色
//   · 作品级排版（文档 06 第 4.3 节明确「排版参数作为作品级设置存储」）→ planning_state.typography
//
// 纪律（用户 2026-10-12 定）：色槽一律手调 hex，不用算法做明度 / 饱和度缩放。

// ===== 主题模式 =====
// 1.7.0 #14：ThemeMode 保留为「派生值」——高亮七色 / 网格 / highlightColorOf 仍按
// 浅深两套取值；真正的皮肤是 ThemeId（10 套），mode 由 themeId 派生，不再单独设置。
export type ThemeMode = "light" | "dark";

/** 1.7.0 #14：十套背景主题（默认浅 + 素材 9 套；原深色删除，旧数据迁溟夜）
 *  1.8.1：极夜（frost-dawn）下线 → 护眼（eye-care，浅色）；旧 id 由 LEGACY_THEME_IDS 迁过来。
 *  1.8.1：暖笺（warm-note）换成紫藤（wisteria），同样由 LEGACY_THEME_IDS 迁移。 */
export type ThemeId =
  | "default"
  | "porcelain"
  | "xuan-paper"
  | "celadon"
  | "wisteria"
  | "eye-care"
  | "graphite"
  | "black-crystal"
  | "deep-night"
  | "candle-night";

/** 选择器色板预览：四个关键槽的字面值。
 *  必须写死 hex——预览要展示「那一套」的颜色，而不是当前生效主题的颜色。
 *  值逐条抄自 styles.css 对应 :root[data-theme=…] 块，改主题块时同步这里。 */
export interface ThemeSwatch {
  /** 编辑区底（--bg-editor） */
  paper: string;
  /** 卡片底（--bg-card） */
  card: string;
  /** 正文色（--text-primary） */
  text: string;
  /** 强调色（--accent） */
  accent: string;
}

/**
 * 纸面装饰层（1.8.0 新增，用户 2026-12-11 提的「底图」需求）。
 *
 * 只作用于编辑区，可整体开关（外观页「纸张装饰」），默认开：
 * - fiber  ：纸纹肌理（宣纸帘纹 / 纤维竖向排列）
 * - ruled  ：横线纸（线与正文行对齐，行高字号改了自动跟随；1.8.1 起暂无主题使用，能力保留）
 * - crackle：冰裂纹（青瓷釉面的开片，无缝 SVG 瓦片）
 * - dots   ：网格点（IDE / 画布那种点阵）
 * - scan   ：扫描线（终端 CRT 观感）
 * - glow   ：暖光衰减（烛光从顶部透下来的过渡）
 *
 * 为什么放在主题上而不是给用户一个「选图案」的独立功能：这些图案是**主题的一部分定义**
 * （宣纸没有帘纹就不像宣纸），所以和色槽一起写在主题里；用户能做的只是整体开/关。
 * 没有这个字段的主题 = 纸面保持纯净（不织任何图案），不是漏配。
 *
 * 1.8.1：极夜（aurora 极光带）已按用户要求下线并换为「护眼」浅色皮，aurora 类型随之删除——
 * 留着一个没有主题使用的装饰类型只会让后来者以为它还活着。
 */
export type ThemeDecoKind = "fiber" | "ruled" | "crackle" | "dots" | "scan" | "glow";

export interface ThemeMeta {
  id: ThemeId;
  /** 中文名（设置外观页选择器显示） */
  name: string;
  /** 一句话定位（选择器副标题） */
  desc: string;
  /** 派生模式：浅 6 套 → light，深 4 套 → dark */
  mode: ThemeMode;
  /** 色板预览 */
  swatch: ThemeSwatch;
  /** 纸面装饰层；省略 = 无装饰（纸面纯净） */
  deco?: ThemeDecoKind;
}

/** 十套主题清单（顺序 = 设置页展示顺序：先 6 浅后 4 深） */
export const THEMES: ThemeMeta[] = [
  {
    id: "default", name: "默认", desc: "米白稿纸 · 粉", mode: "light",
    swatch: { paper: "#fbf9f4", card: "#ffffff", text: "#2a2620", accent: "#e0567c" },
  },
  {
    id: "porcelain", name: "瓷白", desc: "冷白釉瓷 · 钴蓝", mode: "light",
    swatch: { paper: "#fbfcfd", card: "#ffffff", text: "#1b1f26", accent: "#2f5fd0" },
  },
  {
    id: "xuan-paper", name: "宣纸", desc: "哑光纸 · 朱砂印", mode: "light",
    swatch: { paper: "#f8f3e8", card: "#f8f3e8", text: "#262019", accent: "#a8352a" },
    deco: "fiber",
  },
  {
    id: "celadon", name: "青瓷", desc: "青釉冰裂 · 深青", mode: "light",
    swatch: { paper: "#f4f9f4", card: "#fbfdfb", text: "#1b2a1c", accent: "#2f6b57" },
    deco: "crackle",
  },
  {
    id: "wisteria", name: "紫藤", desc: "冷紫纸 · 暮紫", mode: "light",
    swatch: { paper: "#f6f1fd", card: "#fbf8ff", text: "#1f1c2b", accent: "#6b5aa8" },
  },
  {
    id: "eye-care", name: "护眼", desc: "淡豆沙绿 · 低对比", mode: "light",
    swatch: { paper: "#e9f1e0", card: "#f2f7ec", text: "#333d28", accent: "#4c7a2f" },
  },
  {
    id: "graphite", name: "VS Code", desc: "Dark+ 官方配色 · 编辑器", mode: "dark",
    swatch: { paper: "#1e1e1e", card: "#2d2d30", text: "#d4d4d4", accent: "#007acc" },
    deco: "dots",
  },
  {
    id: "black-crystal", name: "终端", desc: "赛博朋克 · 霓虹绿", mode: "dark",
    swatch: { paper: "#0f1d12", card: "#12241a", text: "#7dff9e", accent: "#00ff41" },
    deco: "scan",
  },
  {
    id: "deep-night", name: "溟夜", desc: "月光银蓝 · 静夜", mode: "dark",
    swatch: { paper: "#1b2637", card: "#212d40", text: "#e3e9f2", accent: "#c3d8f2" },
  },
  {
    id: "candle-night", name: "烛夜", desc: "烛光 · 暖棕衰减", mode: "dark",
    swatch: { paper: "#21160f", card: "#2b1d12", text: "#f0e8dc", accent: "#f2883c" },
    deco: "glow",
  },
];

const THEME_IDS: ThemeId[] = THEMES.map((t) => t.id);

/** themeId → 派生模式（未知 id 一律回 default 的 light） */
export function themeModeOf(id: ThemeId): ThemeMode {
  return THEMES.find((t) => t.id === id)?.mode ?? "light";
}

/** 校验外部输入是否合法主题 id */
export function isThemeId(v: unknown): v is ThemeId {
  return typeof v === "string" && (THEME_IDS as string[]).includes(v);
}

// ===== 正文高亮：七色 × 三套主题 =====
// 六色（红橙黄绿蓝紫）取文档 03 第 5 节三套方案原值；第七色「粉」为用户 2026-12-07 要求补入。
export type HighlightKey = "red" | "orange" | "yellow" | "green" | "blue" | "purple" | "pink";
export type HighlightThemeId = "A" | "B" | "C";

export const HIGHLIGHT_KEYS: HighlightKey[] = [
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
];

export const HIGHLIGHT_DEFAULT_NAMES: Record<HighlightKey, string> = {
  red: "红",
  orange: "橙",
  yellow: "黄",
  green: "绿",
  blue: "蓝",
  purple: "紫",
  pink: "粉",
};

export interface HighlightColor {
  /** 底色 */
  bg: string;
  /** 描边色（仅方案 C 有；A / B 无描边） */
  border?: string;
}

export interface HighlightTheme {
  id: HighlightThemeId;
  name: string;
  desc: string;
  light: Record<HighlightKey, HighlightColor>;
  dark: Record<HighlightKey, HighlightColor>;
}

/** 方案 A · 柔和雾彩（低饱和 · 护眼） */
const A_LIGHT: Record<HighlightKey, HighlightColor> = {
  red: { bg: "#F5CDD0" },
  orange: { bg: "#F5DCC0" },
  yellow: { bg: "#F0E3B3" },
  green: { bg: "#CDE2CD" },
  blue: { bg: "#C9DAEC" },
  purple: { bg: "#DCCFEA" },
  pink: { bg: "#F2BFDD" },
};
const A_DARK: Record<HighlightKey, HighlightColor> = {
  red: { bg: "#5A3034" },
  orange: { bg: "#5A4630" },
  yellow: { bg: "#534A26" },
  green: { bg: "#334F36" },
  blue: { bg: "#304457" },
  purple: { bg: "#423754" },
  pink: { bg: "#5A3048" },
};

/** 方案 B · 荧光标记笔（高饱和 · 醒目） */
const B_LIGHT: Record<HighlightKey, HighlightColor> = {
  red: { bg: "#FFB9BF" },
  orange: { bg: "#FFCB9C" },
  yellow: { bg: "#FFE066" },
  green: { bg: "#A8E3A8" },
  blue: { bg: "#A8C9FF" },
  purple: { bg: "#D0B0FF" },
  pink: { bg: "#FFB3E6" },
};
const B_DARK: Record<HighlightKey, HighlightColor> = {
  red: { bg: "#6B2A2F" },
  orange: { bg: "#6B4625" },
  yellow: { bg: "#5F5118" },
  green: { bg: "#2E5938" },
  blue: { bg: "#2B4C6B" },
  purple: { bg: "#4A2E6B" },
  pink: { bg: "#6B2A55" },
};

/** 方案 C · 淡底细描边（边界清晰 · 与角色描边标签同语言） */
const C_LIGHT: Record<HighlightKey, HighlightColor> = {
  red: { bg: "#FAE9EB", border: "#E18A98" },
  orange: { bg: "#FAEFE3", border: "#DD9D66" },
  yellow: { bg: "#F8F2D8", border: "#D4BB5A" },
  green: { bg: "#EAF3EA", border: "#8CB98C" },
  blue: { bg: "#EAF0F7", border: "#86A5CE" },
  purple: { bg: "#F0EAF6", border: "#A98FC4" },
  pink: { bg: "#F9E3F1", border: "#E58FCB" },
};
const C_DARK: Record<HighlightKey, HighlightColor> = {
  red: { bg: "#4A2C2F", border: "#D98A98" },
  orange: { bg: "#4A3A2A", border: "#D49D66" },
  yellow: { bg: "#463E20", border: "#C4AB52" },
  green: { bg: "#2E4431", border: "#84B084" },
  blue: { bg: "#2C3C4E", border: "#7FA3CE" },
  purple: { bg: "#3B3249", border: "#A087C4" },
  pink: { bg: "#4A2C40", border: "#D98AC0" },
};

export const HIGHLIGHT_THEMES: Record<HighlightThemeId, HighlightTheme> = {
  A: { id: "A", name: "柔和雾彩", desc: "低饱和 · 护眼", light: A_LIGHT, dark: A_DARK },
  B: { id: "B", name: "荧光标记笔", desc: "高饱和 · 醒目", light: B_LIGHT, dark: B_DARK },
  C: { id: "C", name: "淡底细描边", desc: "边界清晰 · 与角色描边同语言", light: C_LIGHT, dark: C_DARK },
};

/**
 * 1.6.0 #10：读取 :root 配色变量（styles.css 十套主题块）。
 * 给「必须以字面色值工作」的场景用：input[type=color] 的 value、simple-mind-map 配置等。
 * 读不到时回退 fallback（值与 styles.css :root 默认主题保持一致）。
 */
export function cssColor(name: string, fallback: string): string {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  } catch {
    return fallback;
  }
}

// ===== 网格线（文档 03 第 8.2 节）=====
export type GridLineStyle = "none" | "solid" | "dashed";

/** 网格线默认色（1.7.0 #14：按 themeId 逐套定义，值与 styles.css --grid-default 一致；
 *  运行时优先现读 cssColor('--grid-default')，这里只做读不到时的兜底） */
export const GRID_DEFAULT_COLOR: Record<ThemeId, string> = {
  default: "#D8D2C6",
  porcelain: "#ccd6e0",
  "xuan-paper": "#dbcfb2",
  celadon: "#c8d9cd",
  wisteria: "#dccff0",
  "eye-care": "#c1d3ad",
  graphite: "#2c2c2c",
  "black-crystal": "#123322",
  "deep-night": "#2a3852",
  "candle-night": "#33241a",
};

/** 当前生效的网格默认色：先读 CSS 变量（跟随主题块），失败回逐套兜底表 */
export function gridDefaultColor(id: ThemeId): string {
  return cssColor("--grid-default", GRID_DEFAULT_COLOR[id] ?? GRID_DEFAULT_COLOR.default);
}

// ===== 正文字体（文档 03 第 7 节）=====
export interface FontOption {
  id: string;
  label: string;
  /** CSS font-family 栈 */
  family: string;
  /** 仅用于旧数据兼容；字体不再随安装包内嵌 */
  embedded: boolean;
}

// 安装包不内嵌字体（2026-12-07 用户拍板）：正文默认系统宋体，
// 其它字体由用户在「字体」面板自行导入，见 userFonts.ts。
export const BODY_FONTS: FontOption[] = [
  {
    id: "simsun",
    label: "系统宋体",
    family: '"SimSun", "宋体", serif',
    embedded: false,
  },
  {
    id: "system",
    label: "系统黑体",
    family: '"Microsoft YaHei", "PingFang SC", system-ui, sans-serif',
    embedded: false,
  },
];

let userFontOptions: FontOption[] = [];
let lastTypography: Typography | null = null;

/** 用户导入的字体由 userFonts.ts 注册进来，参与排版参数解析。 */
export function setUserFontOptions(options: FontOption[]): void {
  userFontOptions = options;
  // 字体异步加载完成时，当前作品可能已经应用过排版；重刷一次让新字体立即生效。
  if (lastTypography) applyTypography(lastTypography);
}

export function allFontOptions(): FontOption[] {
  return [...BODY_FONTS, ...userFontOptions];
}

// ===== 作品级排版参数（文档 06 第 4.3 节）=====
export interface Typography {
  /** BODY_FONTS 里的 id */
  font: string;
  /** 字号 px，12–100 */
  fontSize: number;
  /** 行高倍数，1.4–3 */
  lineHeight: number;
  /** 行宽 px，480–1600 */
  lineWidth: number;
  /** 段间空行 */
  emptyLineOnParagraph: boolean;
  /** 首行缩进（两字符） */
  textIndent: boolean;
  /** 正文文字颜色；空串 = 跟随主题正文色 */
  fontColor: string;
  /** 正文加粗 */
  bold: boolean;
}

export const DEFAULT_TYPOGRAPHY: Typography = {
  font: "simsun",
  fontSize: 16,
  lineHeight: 1.9,
  lineWidth: 760,
  emptyLineOnParagraph: true,
  textIndent: true,
  fontColor: "",
  bold: false,
};

export const TYPOGRAPHY_LIMITS = {
  fontSize: { min: 12, max: 100, step: 1 },
  lineHeight: { min: 1.4, max: 3, step: 0.1 },
  lineWidth: { min: 480, max: 1600, step: 20 },
} as const;

/** 把可能来自旧数据 / 外部的排版参数收敛到合法范围 */
export function normalizeTypography(raw: unknown): Typography {
  const src = (raw ?? {}) as Partial<Typography>;
  const clamp = (v: unknown, min: number, max: number, dflt: number) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return dflt;
    return Math.min(max, Math.max(min, n));
  };
  const font =
    typeof src.font === "string" &&
    (allFontOptions().some((f) => f.id === src.font) || src.font.startsWith("user:"))
      ? src.font
      : DEFAULT_TYPOGRAPHY.font;
  return {
    font,
    fontSize: clamp(src.fontSize, TYPOGRAPHY_LIMITS.fontSize.min, TYPOGRAPHY_LIMITS.fontSize.max, DEFAULT_TYPOGRAPHY.fontSize),
    lineHeight: clamp(src.lineHeight, TYPOGRAPHY_LIMITS.lineHeight.min, TYPOGRAPHY_LIMITS.lineHeight.max, DEFAULT_TYPOGRAPHY.lineHeight),
    lineWidth: clamp(src.lineWidth, TYPOGRAPHY_LIMITS.lineWidth.min, TYPOGRAPHY_LIMITS.lineWidth.max, DEFAULT_TYPOGRAPHY.lineWidth),
    emptyLineOnParagraph: src.emptyLineOnParagraph !== false,
    textIndent: src.textIndent !== false,
    fontColor: typeof src.fontColor === "string" && /^#[0-9a-fA-F]{6}$/.test(src.fontColor) ? src.fontColor : "",
    bold: src.bold === true,
  };
}

// ===== 全局外观（localStorage）=====
export interface Appearance {
  /** 1.7.0 #14：皮肤 id（唯一的「主题」入口） */
  themeId: ThemeId;
  /** 派生值：由 themeId 决定，仅供高亮七色 / 网格等浅深两套逻辑取值，不单独设置 */
  mode: ThemeMode;
  highlightTheme: HighlightThemeId;
  /** 每色自定义命名（文档 03 第 5 节 / 02 第 12 节） */
  highlightNames: Record<HighlightKey, string>;
  gridLine: GridLineStyle;
  /** 网格线颜色；空串 = 用默认色 */
  gridColor: string;
  /**
   * 纸面装饰层开关（1.8.0）：主题自带的底图（宣纸帘纹 / 青瓷冰裂 / 石墨格点 / 终端扫描线 / 烛夜暖光）是否显示。
   * 默认开 —— 这些图案是主题气质的一部分；关掉则所有主题的编辑区都回到纯净纸面。
   */
  paperDeco: boolean;
}

/**
 * 外观在 localStorage 里的键。
 * 1.7.4 起对外导出：独立窗 / 脑图窗要靠 storage 事件识别「主窗换了主题」，
 * 判断条件必须和这里用的键完全一致，不能让调用方自己抄字符串。
 */
export const APPEARANCE_KEY = "tw.appearance";

const KEY = APPEARANCE_KEY;

const DEFAULT_APPEARANCE: Appearance = {
  themeId: "default",
  mode: "light",
  highlightTheme: "A",
  highlightNames: { ...HIGHLIGHT_DEFAULT_NAMES },
  gridLine: "none",
  gridColor: "",
  paperDeco: true,
};

/**
 * 已下线主题 id → 现役 id。
 * 1.8.1：极夜（frost-dawn）换成护眼（eye-care）。不显式迁移的话，旧数据里的 frost-dawn
 * 会命中下面的「按 mode 兜底」分支被甩去 deep-night——用户会以为自己的皮肤莫名变了。
 */
const LEGACY_THEME_IDS: Record<string, ThemeId> = {
  "frost-dawn": "eye-care",
  "warm-note": "wisteria",
};

function read(): Appearance {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Appearance>;
    // 1.7.0 #14 旧数据迁移：无 themeId 的 1.6.x 数据按 mode 映射——
    // dark → deep-night（溟夜，观感最接近原深色）；light / 缺失 → default。
    // 1.8.1：先过一遍已下线 id 的别名表，再判 isThemeId。
    const rawThemeId =
      typeof raw.themeId === "string" ? (LEGACY_THEME_IDS[raw.themeId] ?? raw.themeId) : raw.themeId;
    const themeId: ThemeId = isThemeId(rawThemeId)
      ? rawThemeId
      : raw.mode === "dark"
        ? "deep-night"
        : "default";
    const mode: ThemeMode = themeModeOf(themeId);
    const highlightTheme: HighlightThemeId =
      raw.highlightTheme === "B" || raw.highlightTheme === "C" ? raw.highlightTheme : "A";
    const names = { ...HIGHLIGHT_DEFAULT_NAMES };
    for (const k of HIGHLIGHT_KEYS) {
      const v = raw.highlightNames?.[k];
      if (typeof v === "string" && v.trim()) names[k] = v.trim().slice(0, 12);
    }
    const gridLine: GridLineStyle =
      raw.gridLine === "solid" || raw.gridLine === "dashed" ? raw.gridLine : "none";
    const gridColor =
      typeof raw.gridColor === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.gridColor) ? raw.gridColor : "";
    // 纸面装饰层：1.7.x 及更早的数据里没有这个字段 —— 缺省按「开」处理，
    // 否则老用户升级后主题气质会静默少一半（且他没有任何地方能发现是这里关了）。
    const paperDeco = raw.paperDeco !== false;
    const result: Appearance = {
      themeId,
      mode,
      highlightTheme,
      highlightNames: names,
      gridLine,
      gridColor,
      paperDeco,
    };
    // 迁移 / 收敛结果立即落盘：否则 1.6.x 的 {mode:"dark"} 会一直留在 localStorage 里，
    // 每次启动都重算一遍，且外部（其它窗口 / QA / 备份）读到的仍是旧结构。
    // 只在内容确实变了时写，避免每次启动都产生一次无意义的 storage 事件。
    const serialized = JSON.stringify(result);
    if (localStorage.getItem(KEY) !== serialized) {
      localStorage.setItem(KEY, serialized);
    }
    return result;
  } catch {
    return { ...DEFAULT_APPEARANCE, highlightNames: { ...HIGHLIGHT_DEFAULT_NAMES } };
  }
}

let current: Appearance = read();
const listeners = new Set<(a: Appearance) => void>();

export function getAppearance(): Appearance {
  return current;
}

export function setAppearance(patch: {
  /** 1.7.0 #14：换肤唯一入口；mode 是派生值，不接受直接设置 */
  themeId?: ThemeId;
  highlightTheme?: HighlightThemeId;
  /** 只改某几个色的名字，不必传整套 */
  highlightNames?: Partial<Record<HighlightKey, string>>;
  gridLine?: GridLineStyle;
  gridColor?: string;
  paperDeco?: boolean;
}): Appearance {
  current = { ...current, ...patch, highlightNames: { ...current.highlightNames } };
  // mode 永远跟 themeId 走（防外部旧调用残留不一致）
  current.mode = themeModeOf(current.themeId);
  if (patch.highlightNames) {
    for (const k of HIGHLIGHT_KEYS) {
      const v = patch.highlightNames[k];
      if (typeof v === "string") {
        current.highlightNames[k] = v.trim() ? v.trim().slice(0, 12) : HIGHLIGHT_DEFAULT_NAMES[k];
      }
    }
  }
  localStorage.setItem(KEY, JSON.stringify(current));
  applyAppearance();
  listeners.forEach((fn) => fn(current));
  return current;
}

/** 外观恢复出厂（1.5.0 A13：入口在「设置 → 外观」，不再混进清缓存） */
export function resetAppearance(): Appearance {
  current = { ...DEFAULT_APPEARANCE, highlightNames: { ...HIGHLIGHT_DEFAULT_NAMES } };
  localStorage.setItem(KEY, JSON.stringify(current));
  applyAppearance();
  listeners.forEach((fn) => fn(current));
  return current;
}

export function subscribeAppearance(fn: (a: Appearance) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * 跟随其它窗口（主窗）的外观改动 —— 1.7.4 修「独立窗不跟主题」。
 *
 * 为什么需要它：主题是写进 `document.documentElement` 的 CSS 变量（data-theme + --hl-*），
 * 而主窗 / 独立窗 / 脑图窗各自是**独立的 WebView document**，变量各存一份。
 * 主窗换肤时只有它自己的 document 变了，独立窗那份还停在打开时的样子，
 * 于是出现「主窗已经是霜晓，独立窗还是石墨」的割裂。
 *
 * 跨窗口唯一可用的通道是 localStorage + storage 事件（同源自发触发，且只在**别的**窗口
 * 改动时触发，天然不会回环）。这里重新读一遍落盘值、套回本地 document 并通知订阅者。
 *
 * 返回取消订阅函数，调用方在 useEffect 里成对使用。
 */
export function followExternalAppearance(): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key !== APPEARANCE_KEY && e.key !== null) return;
    // key 为 null 表示整个 localStorage 被清空（清缓存），同样按默认外观重读
    current = read();
    applyAppearance();
    listeners.forEach((fn) => fn(current));
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

/** 取某个色槽在当前主题模式下的实际颜色 */
export function highlightColorOf(key: HighlightKey, mode: ThemeMode = current.mode): HighlightColor {
  return HIGHLIGHT_THEMES[current.highlightTheme][mode][key];
}

/** 把外观状态写进 CSS 变量（主题皮肤 / 高亮色 / 网格线） */
export function applyAppearance(): void {
  const root = document.documentElement;
  // 1.7.0 #14：data-theme 写皮肤 id（styles.css 十个 :root[data-theme=…] 块）
  root.dataset.theme = current.themeId;
  const theme = HIGHLIGHT_THEMES[current.highlightTheme];
  const set = (name: string, v: string) => root.style.setProperty(name, v);
  for (const k of HIGHLIGHT_KEYS) {
    const c = theme[current.mode][k];
    set(`--hl-${k}`, c.bg);
    set(`--hl-${k}-border`, c.border ?? "transparent");
  }
  set("--grid-color", current.gridColor || gridDefaultColor(current.themeId));
  set("--grid-style", current.gridLine);
  // 纸面装饰层（1.8.0）：只写一个开关属性，图案本身在 styles.css 的主题块里（--deco-* 变量）。
  // 这样换肤 / 开关装饰各走各的通道，不会互相覆盖，也不需要 JS 拼渐变字符串。
  root.dataset.paperDeco = current.paperDeco ? "on" : "off";
  refreshGrid();
}

/** 网格线步长（= 一行正文的高度，px）；由排版参数决定 */
let gridStep = DEFAULT_TYPOGRAPHY.fontSize * DEFAULT_TYPOGRAPHY.lineHeight;

/**
 * 网格线（文档 03 第 8.2 节）：不是静态背景图，而是按排版参数实时计算绘制。
 * 用一张高 = 行高、宽 10px 的 SVG 平铺，线紧贴每行正文下方；
 * 字号 / 行高 / 行宽一变就重算，切换虚实线只换这张 SVG。
 */
function refreshGrid(): void {
  const root = document.documentElement;
  const style = current.gridLine;
  if (style === "none") {
    root.style.setProperty("--grid-image", "none");
    return;
  }
  const color = current.gridColor || gridDefaultColor(current.themeId);
  const step = Math.round(gridStep * 100) / 100;
  const y = Math.max(0, step - 0.5);
  const dash = style === "dashed" ? ' stroke-dasharray="6 4"' : "";
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="${step}">` +
    `<line x1="0" y1="${y}" x2="10" y2="${y}" stroke="${color}" stroke-width="1"${dash}/>` +
    `</svg>`;
  root.style.setProperty("--grid-image", `url("data:image/svg+xml,${encodeURIComponent(svg)}")`);
  root.style.setProperty("--grid-step", `${step}px`);
}

/** 把作品级排版参数写进 CSS 变量（正文区与大纲编辑区共用） */
export function applyTypography(t: Typography): void {
  lastTypography = t;
  const root = document.documentElement;
  const font = allFontOptions().find((f) => f.id === t.font) ?? BODY_FONTS[0];
  root.style.setProperty("--body-font", font.family);
  root.style.setProperty("--body-size", `${t.fontSize}px`);
  root.style.setProperty("--body-line-height", String(t.lineHeight));
  root.style.setProperty("--body-line-width", `${t.lineWidth}px`);
  root.style.setProperty("--body-color", t.fontColor || "var(--text-primary)");
  root.style.setProperty("--body-weight", t.bold ? "700" : "400");
  root.style.setProperty("--body-indent", t.textIndent ? "2em" : "0");
  // 段间空行取整一行行高：网格线按行高平铺，段距必须是行高的整数倍才不会错位
  root.style.setProperty(
    "--body-para-gap",
    t.emptyLineOnParagraph ? "calc(1em * var(--body-line-height))" : "0",
  );
  gridStep = t.fontSize * t.lineHeight;
  refreshGrid();
}
