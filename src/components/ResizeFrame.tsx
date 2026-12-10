import { getCurrentWindow } from "@tauri-apps/api/window";
import { useMemo } from "react";

// 1.8.1：无边框窗口的系统缩放热区只有约 2 物理像素（tauri undecorated_resizing 按
// SM_CXFRAME 4px 切带，再被 WebView2 的子窗压掉一半），人手根本打不中。这里自己铺一圈
// 缩放框：命中即调用官方 startResizeDragging，把可用热区稳定做到 6px，且带 cursor 反馈。
// 最大化时不渲染——否则会吞掉贴屏幕边缘的点击，也不能缩放。

// ResizeDirection 在 @tauri-apps/api/window 里是本地类型、不导出，照它的字面量联合自己声明。
type Dir = "East" | "North" | "NorthEast" | "NorthWest" | "South" | "SouthEast" | "SouthWest" | "West";

type Zone = { dir: Dir; className: string };

const ZONES: Zone[] = [
  { dir: "NorthWest", className: "win-resize-nw" },
  { dir: "NorthEast", className: "win-resize-ne" },
  { dir: "SouthWest", className: "win-resize-sw" },
  { dir: "SouthEast", className: "win-resize-se" },
  { dir: "North", className: "win-resize-n" },
  { dir: "South", className: "win-resize-s" },
  { dir: "West", className: "win-resize-w" },
  { dir: "East", className: "win-resize-e" },
];

export default function ResizeFrame() {
  const zones = useMemo(() => ZONES, []);
  return (
    <div className="win-resize-frame" aria-hidden="true">
      {zones.map(({ dir, className }) => (
        <div
          key={dir}
          className={`win-resize ${className}`}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            void getCurrentWindow()
              .startResizeDragging(dir)
              .catch(() => {});
          }}
        />
      ))}
    </div>
  );
}
