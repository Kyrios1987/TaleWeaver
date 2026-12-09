// 脑图主题（5 套，对标蓝本的主题下拉：默认 / 彩虹 / 晨曦 / 商务 / 友好）
//
// 颜色一律用我们自己的色板（设定色青灰蓝 #4E8FA3 / #5FA6BB、强调色粉 #E0567C），
// 不照搬蓝本的灰阶。写法是 simple-mind-map 的 themeConfig：与内置 default 主题合并后生效。

export interface MindMapTheme {
  key: string;
  label: string;
  /** 彩虹主题额外开启彩色连线 */
  rainbow?: boolean;
  config: Record<string, unknown>;
}

const FONT = "Microsoft YaHei, PingFang SC, system-ui, sans-serif";

function node(fill: string, color: string, border: string, fontSize = 14) {
  return {
    shape: "rectangle",
    fillColor: fill,
    color,
    fontFamily: FONT,
    fontSize,
    fontWeight: "normal",
    fontStyle: "normal",
    borderColor: border,
    borderWidth: 1,
    borderDasharray: "none",
    borderRadius: 6,
    textDecoration: "none",
    gradientStyle: false,
    textAlign: "left",
    imgPlacement: "top",
    tagPlacement: "right",
  };
}

function root(fill: string) {
  return {
    ...node(fill, "#ffffff", "transparent", 16),
    fontWeight: "bold",
    borderWidth: 0,
    borderRadius: 8,
  };
}

function base(backgroundColor: string, lineColor: string, rootFill: string, secondBorder: string) {
  return {
    backgroundColor,
    lineColor,
    lineWidth: 1.5,
    lineStyle: "curve",
    lineRadius: 5,
    generalizationLineColor: lineColor,
    root: root(rootFill),
    second: { ...node("#ffffff", "#201d1a", secondBorder), marginX: 100, marginY: 40 },
    other: { ...node("#ffffff", "#201d1a", "#e5e0d8"), marginX: 60, marginY: 30 },
  };
}

export const MINDMAP_THEMES: MindMapTheme[] = [
  {
    key: "default",
    label: "默认",
    config: base("#fbf9f4", "#4e8fa3", "#4e8fa3", "#5fa6bb"),
  },
  {
    key: "rainbow",
    label: "彩虹",
    rainbow: true,
    config: base("#fbf9f4", "#e0567c", "#e0567c", "#f0a3b8"),
  },
  {
    key: "dawn",
    label: "晨曦",
    config: base("#fff8f0", "#e0a56b", "#e0a56b", "#f0c99e"),
  },
  {
    key: "business",
    label: "商务",
    config: base("#f5f7fa", "#4a6b8f", "#2f4a6b", "#8aa3bf"),
  },
  {
    key: "friendly",
    label: "友好",
    config: base("#f6fbf7", "#6fae88", "#4c9a6a", "#9ccbb0"),
  },
];

export function themeByKey(key: string): MindMapTheme {
  return MINDMAP_THEMES.find((t) => t.key === key) ?? MINDMAP_THEMES[0];
}

/** 彩虹主题的连线配色（按分支轮换） */
export const RAINBOW_LINES = [
  "#e0567c",
  "#4e8fa3",
  "#e0a56b",
  "#4c9a6a",
  "#7a6fb0",
  "#c9603f",
];
