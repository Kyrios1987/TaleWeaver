// 自绘窗口控制三键（1.4.0 #9：全窗口去系统标题栏）
//
// 背景：主窗与全部独立窗都改成 decorations:false（无系统标题栏）。主窗必须自己
// 提供最小化 / 最大化 / 关闭，否则用户没法操作窗口。独立窗照蓝本不放三键，
// 关闭走「回到侧边栏」/「收起窗口」（= 隐藏，不销毁）。
//
// 与 Tauri 拖拽脚本的关系（src/window/scripts/drag.js）：
//   · BUTTON 属于 CLICKABLE_TAGS，天然阻断 data-tauri-drag-region 的拖拽，
//     所以三键放在拖拽区里也不会被「拖窗」吃掉点击；
//   · 拖拽区的双击最大化由脚本自己处理，这里只负责按钮点击。
import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

interface Props {
  /**
   * 点关闭时先做的事（主窗：把所有标签的草稿落盘）。
   * 返回 false 表示放弃本次关闭；不传则直接关窗。
   */
  onBeforeClose?: () => Promise<boolean>;
  /** 附加类名（引导页用 .win-controls-float 浮在右上角） */
  className?: string;
}

/** 关闭前的等待上限：落盘卡住也不能让用户关不掉窗口 */
const CLOSE_TIMEOUT_MS = 8000;

/**
 * 最小化 / 最大化-还原 / 关闭三键。
 *
 * 最大化态图标随窗口真实状态切换：除了自己点按钮，用户还可能双击拖拽区、
 * 用 Win+↑ / Win+↓、从屏幕边缘吸附，所以订阅 onResized 后回读 isMaximized，
 * 而不是只在点击时翻转本地 state。
 */
export default function WindowControls({ onBeforeClose, className = "" }: Props) {
  const [maximized, setMaximized] = useState<boolean>(false);
  const [closing, setClosing] = useState<boolean>(false);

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

  async function minimize(): Promise<void> {
    try {
      await getCurrentWindow().minimize();
    } catch (e) {
      console.error("最小化失败", e);
    }
  }

  async function toggleMaximize(): Promise<void> {
    try {
      const win = getCurrentWindow();
      await win.toggleMaximize();
      setMaximized(await win.isMaximized());
    } catch (e) {
      console.error("最大化切换失败", e);
    }
  }

  async function close(): Promise<void> {
    if (closing) return;
    setClosing(true);
    try {
      if (onBeforeClose) {
        // 落盘可能因库不可写而迟迟不回：超时后仍然关窗，不让用户被卡住
        const ok = await Promise.race([
          onBeforeClose(),
          new Promise<boolean>((resolve) => window.setTimeout(() => resolve(true), CLOSE_TIMEOUT_MS)),
        ]);
        if (!ok) {
          setClosing(false);
          return;
        }
      }
      await getCurrentWindow().close();
    } catch (e) {
      console.error("关闭窗口失败", e);
    } finally {
      setClosing(false);
    }
  }

  return (
    <div className={`win-controls ${className}`.trim()} data-tauri-drag-region="false">
      <button className="win-btn" title="最小化" aria-label="最小化" onClick={() => void minimize()}>
        <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
          <line x1="1.5" y1="6" x2="10.5" y2="6" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      </button>
      <button
        className="win-btn"
        title={maximized ? "还原" : "最大化"}
        aria-label={maximized ? "还原" : "最大化"}
        onClick={() => void toggleMaximize()}
      >
        {maximized ? (
          <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
            <rect x="1.5" y="3.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1.2" />
            <path d="M3.5 3.5 V1.5 H10.5 V8.5 H8.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        ) : (
          <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
            <rect x="1.5" y="1.5" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        )}
      </button>
      <button
        className="win-btn win-close"
        title="关闭（会先保存）"
        aria-label="关闭"
        disabled={closing}
        onClick={() => void close()}
      >
        <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
          <path d="M2 2 L10 10 M10 2 L2 10" stroke="currentColor" strokeWidth="1.2" fill="none" />
        </svg>
      </button>
    </div>
  );
}