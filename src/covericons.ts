// 书架封面：图标、色板与状态分组（用户 2026-12-06 定稿）
//
// - 图标：19 个线性图标，统一 24 网格 / 1.7 线宽 / 圆头；封面里不再显示作品名首字
// - 封面底色 12 个、图标色 6 个：每个都是手调 hex（不做明度/饱和度机械推导）
// - 状态分组：未归类 → 挖坑中 → 已完成 → 已弃坑（书架按此分排）

import type { ProjectType } from "./types";

export interface CoverIcon {
  id: string;
  name: string;
  group: string;
  /** 24 网格内的线条（不含 <svg> 外壳） */
  body: string;
}

const stroke = (body: string) => body;

export const COVER_ICONS: CoverIcon[] = [
  // 第一类 · 武器与魔法（7）
  {
    id: "w-staff",
    name: "法杖",
    group: "武器与魔法",
    body: stroke(
      '<path d="M12 21V11.7"/><path d="M8.6 7.5c0 2.6 1.5 4.2 3.4 4.2s3.4-1.6 3.4-4.2"/><circle cx="12" cy="5.8" r="2.2"/><path d="M19 4.2v2.4M17.8 5.4h2.4"/><path d="M4.6 9v1.8M3.7 9.9h1.8"/>',
    ),
  },
  {
    id: "w-swords",
    name: "双剑",
    group: "武器与魔法",
    body: stroke(
      '<path d="M5 5l10 10"/><path d="M15 15l4 4"/><path d="M12.5 15.5l3-3"/><path d="M19 5L9 15"/><path d="M9 15l-4 4"/><path d="M11.5 15.5l-3-3"/>',
    ),
  },
  {
    id: "w-bow",
    name: "弓箭",
    group: "武器与魔法",
    body: stroke(
      '<path d="M7 4c6 3.5 6 12.5 0 16"/><path d="M7 4v16"/><path d="M3.5 12h16"/><path d="M16.5 9l3 3-3 3"/>',
    ),
  },
  {
    id: "w-dagger",
    name: "匕首",
    group: "武器与魔法",
    body: stroke(
      '<path d="M12 3.5l2.6 8.5H9.4z"/><path d="M8 12h8"/><path d="M12 12v6.5"/><path d="M10.5 18.5h3"/>',
    ),
  },
  {
    id: "w-shield",
    name: "盾牌",
    group: "武器与魔法",
    body: stroke('<path d="M12 3.5l7 2.5v5.5c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/>'),
  },
  {
    id: "w-magic",
    name: "魔法阵",
    group: "武器与魔法",
    body: stroke(
      '<circle cx="12" cy="12" r="8.6"/><path d="M12 5.4l5.7 9.9H6.3z"/><circle cx="12" cy="13.2" r="2.1"/><path d="M12 20.6v-1.6"/><path d="M19.45 7.7l-1.39.8"/><path d="M4.55 7.7l1.39.8"/>',
    ),
  },
  {
    id: "w-shuriken",
    name: "飞镖",
    group: "武器与魔法",
    body: stroke(
      '<path d="M12 3.5l2 6.5 6.5 2-6.5 2-2 6.5-2-6.5-6.5-2 6.5-2z"/><circle cx="12" cy="12" r="1.6"/>',
    ),
  },

  // 第二类 · 写作与人文（6）
  {
    id: "h-feather",
    name: "羽毛笔",
    group: "写作与人文",
    body: stroke(
      '<path d="M19.5 4.5c-6.5-.5-11 3.5-11.5 10L5 19.5l5-3c6.5-.5 10.5-5 9.5-12z"/><path d="M8.5 16.5l6.5-6.5"/>',
    ),
  },
  {
    id: "h-film",
    name: "胶片",
    group: "写作与人文",
    body: stroke(
      '<rect x="3.5" y="5.5" width="17" height="13" rx="1.5"/><path d="M8 5.5v13M16 5.5v13"/><path d="M5.2 8.5h1.2M5.2 12h1.2M5.2 15.5h1.2M17.6 8.5h1.2M17.6 12h1.2M17.6 15.5h1.2"/>',
    ),
  },
  {
    id: "h-curtain",
    name: "幕布",
    group: "写作与人文",
    body: stroke(
      '<path d="M3.5 5h17"/><path d="M3.5 5v11c2.2 0 3.6 1.6 4 3.5"/><path d="M20.5 5v11c-2.2 0-3.6 1.6-4 3.5"/><path d="M12 5v6"/><path d="M3.5 19.5h17"/>',
    ),
  },
  {
    id: "h-key",
    name: "钥匙",
    group: "写作与人文",
    body: stroke('<circle cx="7.5" cy="12" r="3.5"/><path d="M11 12h9.5"/><path d="M17 12v3M20.5 12v2.5"/>'),
  },
  {
    id: "h-mask",
    name: "面具",
    group: "写作与人文",
    body: stroke(
      '<path d="M4 9.5C4 7 7.6 5.5 12 5.5s8 1.5 8 4c0 5-3.6 9-8 9s-8-4-8-9z"/><path d="M8.5 10.5h2M13.5 10.5h2"/><path d="M9.5 14.5c1.5 1 3.5 1 5 0"/>',
    ),
  },
  {
    id: "h-person",
    name: "人像",
    group: "写作与人文",
    body: stroke('<circle cx="12" cy="8.5" r="3.5"/><path d="M5 20c0-3.6 3.1-6 7-6s7 2.4 7 6"/>'),
  },

  // 第三类 · 科技（6）
  {
    id: "t-rocket",
    name: "飞船",
    group: "科技",
    body: stroke(
      '<path d="M12 3.5c3 2 4.5 5 4.5 8.5v3.5h-9V12c0-3.5 1.5-6.5 4.5-8.5z"/><circle cx="12" cy="10" r="1.8"/><path d="M7.5 13.5L5 17v2l2.5-1.5"/><path d="M16.5 13.5L19 17v2l-2.5-1.5"/><path d="M10 18.5c.5 1.2 1.2 2 2 2s1.5-.8 2-2"/>',
    ),
  },
  {
    id: "t-flask",
    name: "烧瓶",
    group: "科技",
    body: stroke(
      '<path d="M9.5 4h5"/><path d="M10.5 4v5.5L5.6 17.8A2 2 0 0 0 7.4 20.8h9.2a2 2 0 0 0 1.8-3L13.5 9.5V4"/><path d="M7.5 15h9"/>',
    ),
  },
  {
    id: "t-star",
    name: "星星",
    group: "科技",
    body: stroke('<path d="M12 3.8l2.5 5.2 5.7.8-4.1 4 1 5.6-5.1-2.7-5.1 2.7 1-5.6-4.1-4 5.7-.8z"/>'),
  },
  {
    id: "t-robot",
    name: "机器人",
    group: "科技",
    body: stroke(
      '<rect x="6" y="8" width="12" height="9.5" rx="2"/><circle cx="9.8" cy="12" r="1"/><circle cx="14.2" cy="12" r="1"/><path d="M12 8V5.2"/><circle cx="12" cy="4.2" r="1"/><path d="M4 11.5v3M20 11.5v3"/>',
    ),
  },
  {
    id: "t-bolt",
    name: "闪电",
    group: "科技",
    body: stroke('<path d="M13.5 3.5L6 13.5h5l-1.5 7L18 10h-5z"/>'),
  },
  {
    id: "t-screen",
    name: "屏幕",
    group: "科技",
    body: stroke('<rect x="4" y="5" width="16" height="10.5" rx="1.5"/><path d="M9 20h6M12 15.5V20"/>'),
  },
];

export const ICON_GROUPS: string[] = ["武器与魔法", "写作与人文", "科技"];

/** 封面底色 12 个（手调 hex，取中间调，浅色与深色图标都压得住） */
export const COVER_COLORS: { name: string; value: string }[] = [
  { name: "绯红", value: "#C9556B" },
  { name: "珊瑚", value: "#D9775F" },
  { name: "琥珀", value: "#C9983F" },
  { name: "苔绿", value: "#7C9A5B" },
  { name: "松绿", value: "#4F8A7B" },
  { name: "青灰蓝", value: "#4E8FA3" },
  { name: "靛蓝", value: "#4F6FA8" },
  { name: "雾紫", value: "#7B6BA8" },
  { name: "梅紫", value: "#A8689A" },
  { name: "陶土", value: "#A9714F" },
  { name: "墨灰", value: "#5E646B" },
  { name: "驼色", value: "#B08D6E" },
];

/** 图标色 6 个 */
export const ICON_COLORS: { name: string; value: string }[] = [
  { name: "象牙白", value: "#FFFDF8" },
  { name: "墨黑", value: "#2B2623" },
  { name: "浅金", value: "#F3D9A0" },
  { name: "浅粉", value: "#F7C9D6" },
  { name: "浅青", value: "#BFE3EA" },
  { name: "银灰", value: "#D7DADF" },
];

/** 书架状态分组，顺序即书架上的排列顺序 */
export const STATUSES = ["未归类", "挖坑中", "已完成", "已弃坑"] as const;
export type ProjectStatus = (typeof STATUSES)[number];

export const DEFAULT_COVER_COLOR = "#4E8FA3";
export const DEFAULT_ICON_COLOR = "#FFFDF8";

/** 新建作品时按类型自动选一个图标（可任改） */
export const DEFAULT_ICON_BY_TYPE: Record<ProjectType, string> = {
  novel: "h-feather",
  film: "h-film",
  stage: "h-curtain",
  short: "h-mask",
  animation: "t-star",
};

export function iconById(id: string | null | undefined): CoverIcon | null {
  if (!id) return null;
  return COVER_ICONS.find((icon) => icon.id === id) ?? null;
}

export function statusOf(status: string | null | undefined): ProjectStatus {
  return (STATUSES as readonly string[]).includes(status ?? "") ? (status as ProjectStatus) : "未归类";
}
