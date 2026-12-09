// 窗口模型（文档 02 第 1 / 7.9 / 9 节）
//
// 主窗只有一个；此外只有「码字悬浮窗」和「面板独立窗」两类。
// 两类窗都照蓝本：打开时不抢主窗焦点、点关闭只是隐藏不销毁、记忆位置与尺寸。
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

/**
 * 窗口位置尺寸，**单位一律物理像素**（D170-1）。
 *
 * `outerPosition()` / `outerSize()` 返回的本就是物理像素，Rust 侧
 * `restore_bounds` 也按 `PhysicalPosition` / `PhysicalSize` 原样恢复，
 * 两端同单位，DPI≠100% 时反复开关窗口尺寸不再逐次放大。
 * 1.6.x 存下的旧值同样是物理像素，无需迁移。
 */
export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 面板独立窗清单（与 Rust 侧 PANEL_TOOLS 一致） */
export const PANEL_TOOLS = ["outline", "characters", "settings", "ai", "reference", "inspiration"] as const;
export type PanelTool = (typeof PANEL_TOOLS)[number];

export const PANEL_TITLES: Record<string, string> = {
  outline: "大纲",
  characters: "角色",
  settings: "设定",
  ai: "AI 助手",
  reference: "资料库",
  inspiration: "灵感箱",
};

function boundsKey(kind: string, id: string) {
  return `tw.win.${kind}.${id}`;
}

/** 尺寸是否落在合理区间（物理像素）；明显异常的值宁可用默认位置 */
function saneBounds(b: Bounds): boolean {
  return (
    Number.isFinite(b.x) && Number.isFinite(b.y)
    && b.width >= 200 && b.height >= 150
    && b.width <= 16384 && b.height <= 16384
  );
}

/** 读本机记住的位置尺寸（物理像素）；没有或格式坏了就返回 null（由 Rust 用默认位置） */
export function loadBounds(kind: string, id: string): Bounds | null {
  try {
    const raw = localStorage.getItem(boundsKey(kind, id));
    if (!raw) return null;
    const b = JSON.parse(raw) as Bounds;
    if ([b.x, b.y, b.width, b.height].some((n) => typeof n !== "number" || Number.isNaN(n))) return null;
    // D170-1：Rust 侧 width/height 收 u32，小数或负值会反序列化失败 → 这里先规整
    const next: Bounds = {
      x: Math.round(b.x),
      y: Math.round(b.y),
      width: Math.round(b.width),
      height: Math.round(b.height),
    };
    return saneBounds(next) ? next : null;
  } catch {
    return null;
  }
}

/**
 * 在当前窗口里持续记住自己的位置尺寸（独立窗启动时调用一次）。
 *
 * D170-1：存的是**物理像素**，Rust 侧按物理像素恢复，两端同单位。
 * 最大化 / 最小化时不记——否则记住的是全屏尺寸，还原后窗口会莫名占满屏。
 */
export function rememberBounds(kind: string, id: string): void {
  const win = getCurrentWindow();
  const save = async () => {
    try {
      if (await win.isMaximized() || await win.isMinimized()) return;
      const pos = await win.outerPosition();
      const size = await win.outerSize();
      const next: Bounds = {
        x: Math.round(pos.x),
        y: Math.round(pos.y),
        width: Math.round(size.width),
        height: Math.round(size.height),
      };
      if (!saneBounds(next)) return;
      localStorage.setItem(boundsKey(kind, id), JSON.stringify(next));
    } catch {
      /* 记不住不影响使用 */
    }
  };
  void save();
  void win.onMoved(() => void save());
  void win.onResized(() => void save());
}

/** 打开某面板的独立窗；已开则切过去，不重复开 */
export async function openPanelWindow(project: string, tool: string): Promise<void> {
  await invoke("open_panel_window", { project, tool, bounds: loadBounds("panel", tool) });
}

/** 打开脑图独立窗（只有窗口形态，没有右栏面板）；已开则切过去 */
export async function openMindMapWindow(project: string): Promise<void> {
  await invoke("open_mindmap_window", { project, bounds: loadBounds("mindmap", project) });
}

/** 隐藏当前窗口（悬浮窗 / 独立窗的「关闭」= 隐藏） */
export async function hideCurrentWindow(): Promise<void> {
  await getCurrentWindow().hide();
}
