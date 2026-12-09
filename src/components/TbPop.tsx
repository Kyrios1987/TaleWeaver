// 顶栏下拉浮层的定位容器
//
// 顶栏 .top-toolbar 是 overflow:hidden（窄窗时防止按钮挤出窗口），
// 绝对定位的浮层会被它裁掉，所以统一用 portal 渲染到 body + fixed 定位。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface Props {
  /** 触发按钮 */
  anchor: HTMLElement | null;
  onClose: () => void;
  children: ReactNode;
}

export default function TbPop({ anchor, onClose, children }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    if (!anchor) return;
    const place = () => {
      const r = anchor.getBoundingClientRect();
      const w = ref.current?.offsetWidth ?? 336;
      const h = ref.current?.offsetHeight ?? 0;
      const left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8));
      // 下方放不下就翻到按钮上方
      const top = r.bottom + 6 + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 6) : r.bottom + 6;
      setPos({ left, top });
    };
    place();
    window.addEventListener("resize", place);
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || anchor.contains(t)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("resize", place);
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [anchor, onClose]);

  if (!anchor) return null;

  return createPortal(
    <div
      className="tw-pop"
      ref={ref}
      style={{ position: "fixed", left: pos?.left ?? -9999, top: pos?.top ?? -9999 }}
    >
      {children}
    </div>,
    document.body,
  );
}
