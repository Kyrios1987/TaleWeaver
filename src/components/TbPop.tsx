// 顶栏下拉浮层的定位容器
//
// 顶栏 .top-toolbar 是 overflow:hidden（窄窗时防止按钮挤出窗口），
// 绝对定位的浮层会被它裁掉，所以统一用 portal 渲染到 body + fixed 定位。
//
// 1.8.1 三点修正：
//   ① 垂直方向也夹在窗口内（原先只夹水平；翻到上方仍放不下时会跑出窗口外）；
//   ② 锚点滚动时跟着重新定位；
//   ③ 浮层套浮层（字体/背景面板里点开取色器）时，点内层不算「外部点击」，
//      否则外层面板会连带关掉；Esc 也只关最上面那层。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface Props {
  /** 触发按钮 */
  anchor: HTMLElement | null;
  onClose: () => void;
  children: ReactNode;
  /** 附加类名：需要在弹窗（z-index 200 的遮罩）之上显示时用它抬层级与改宽度 */
  className?: string;
}

/** 当前打开的浮层，按打开顺序排列（后开的在上层） */
interface Entry {
  node: HTMLElement | null;
  close: () => void;
}
const openPops: Entry[] = [];

export default function TbPop({ anchor, onClose, children, className }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    if (!anchor) return;
    const place = () => {
      const r = anchor.getBoundingClientRect();
      const w = ref.current?.offsetWidth ?? 336;
      const h = ref.current?.offsetHeight ?? 0;
      const left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8));
      // 下方放不下就翻到按钮上方；翻上去仍然放不下时直接夹到窗口内，
      // 绝不把浮层留在窗口外（1.8.1：取色器在未全屏时跑到窗口外的根因就是缺这一步）。
      const below = r.bottom + 6;
      const above = r.top - h - 6;
      const top =
        below + h <= window.innerHeight - 8
          ? below
          : Math.max(8, Math.min(above, window.innerHeight - h - 8));
      setPos({ left, top });
    };
    place();
    // 首帧量到的高度可能还没稳定（字体/图片），补量一次
    const raf = requestAnimationFrame(place);
    window.addEventListener("resize", place);
    // 浮层是 portal + fixed：锚点滚动后要跟着走，否则会和按钮脱开
    document.addEventListener("scroll", place, true);

    const entry: Entry = { node: null, close: onClose };
    openPops.push(entry);
    entry.node = ref.current;

    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || anchor.contains(t)) return;
      // 点在本层之后打开的浮层里（嵌套浮层）不算外部点击
      const me = openPops.indexOf(entry);
      if (me >= 0 && openPops.some((p, i) => i > me && p.node?.contains(t))) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // 只关最上面那层（后开的上层）
      if (openPops[openPops.length - 1] !== entry) return;
      onClose();
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      const i = openPops.indexOf(entry);
      if (i >= 0) openPops.splice(i, 1);
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", place);
      document.removeEventListener("scroll", place, true);
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [anchor, onClose]);

  if (!anchor) return null;

  return createPortal(
    <div
      className={`tw-pop${className ? ` ${className}` : ""}`}
      ref={ref}
      style={{ position: "fixed", left: pos?.left ?? -9999, top: pos?.top ?? -9999 }}
    >
      {children}
    </div>,
    document.body,
  );
}
