// 1.6.0 #5：窗口最大化状态 hook（主窗 / 面板独立窗 / 脑图窗共用）。
//
// 用途：全窗口 decorations:false + shadow:false（不能回退系统投影，否则四边缩放坏），
// 窗口边界靠 CSS 内侧描边（box-shadow inset）。最大化时贴屏幕边还留粉框难看，
// 所以最大化时给根元素挂 .maximized class 关掉描边。
//
// 实现照 WindowControls.tsx 的 isMaximized + onResized 订阅模式：
// 除了点按钮，双击拖拽区 / Win+↑↓ / 边缘吸附都会改变最大化态，
// 所以订阅 onResized 后回读 isMaximized，而不是只在点击时翻转本地 state。
import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

/** 当前窗口是否处于最大化态（随任何尺寸变化实时同步） */
export function useMaximized(): boolean {
  const [maximized, setMaximized] = useState<boolean>(false);

  useEffect(() => {
    const win = getCurrentWindow();
    let alive = true;
    const sync = () => {
      void win
        .isMaximized()
        .then((value) => {
          if (alive) setMaximized(value);
        })
        .catch(() => undefined);
    };
    sync();
    // 任何尺寸变化都可能改变最大化态（双击拖拽区 / 系统快捷键 / 吸附）
    const un = win.onResized(sync);
    return () => {
      alive = false;
      void un.then((off) => off()).catch(() => undefined);
    };
  }, []);

  return maximized;
}

/** 拼根元素 class：最大化时追加 " maximized"，CSS 据此关掉内侧描边 */
export function windowRootClass(base: string, maximized: boolean): string {
  return maximized ? `${base} maximized` : base;
}
