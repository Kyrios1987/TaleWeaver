// 面板公共部件（照蓝本的目录区 / 内容区骨架与右键菜单）
//
// 蓝本三块面板（大纲 / 角色 / 设定）共用同一套骨架：
//   目录区（可收起、可拖宽）= 右上控制行（只有「独立窗」文字按钮）→ 搜索 → 按钮行 → 标题+筛选 → 树
//   内容区 = 头部（名称可编辑 + 工具）→ 正文
//   行：卷/分类行 hover 出「新建 + / 更多」，叶子行只显示名称与右侧信息
// 颜色一律走项目色（--accent / --setting-color 等），不照搬蓝本色值。
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

// ===== 图标（16px，抽象 UI 图标，程序绘制）=====
const svg = (path: ReactNode) => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    {path}
  </svg>
);

export const Icons = {
  close: svg(<path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />),
  // 1.4.0 #7：独立窗入口已改文字按钮，此图标暂无使用点，保留备用（勿据此加回图标按钮）
  newWindow: svg(
    <path
      d="M9.5 2.5h4v4M13.5 2.5L8 8M6.5 3.5h-3v9h9v-3"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />,
  ),
  collapse: svg(
    <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />,
  ),
  expand: svg(
    <path d="M10 4L6 8l4 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />,
  ),
  search: svg(
    <>
      <circle cx="7" cy="7" r="4.2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M10.2 10.2L13.5 13.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </>,
  ),
  plus: svg(<path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />),
  more: svg(
    <>
      <circle cx="4" cy="8" r="1.1" fill="currentColor" />
      <circle cx="8" cy="8" r="1.1" fill="currentColor" />
      <circle cx="12" cy="8" r="1.1" fill="currentColor" />
    </>,
  ),
  filter: svg(
    <path d="M2.5 4h11M4.5 8h7M6.5 12h3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />,
  ),
};

// ===== 图标按钮（蓝本 .action_button_item）=====
// 注：1.4.0 #7 起三面板头部不再用它（改文字按钮 / 只留接缝开关），
// 但它是面板公共部件、其他面板仍在用同名 .tw-icon-btn 样式，故保留导出。
export function IconButton({
  icon,
  title,
  onClick,
  active,
  disabled,
}: {
  icon: ReactNode;
  title: string;
  onClick?: () => void;
  active?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      className={`tw-icon-btn${active ? " active" : ""}`}
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
    </button>
  );
}

// ===== 搜索框（蓝本 .x_list_function_entry）=====
export function SearchBox({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  return (
    <div className="tw-search">
      <span className="tw-search-icon">{Icons.search}</span>
      <input
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && onChange("")}
      />
      {value && (
        <button className="tw-search-clear" title="清空" onClick={() => onChange("")}>
          {Icons.close}
        </button>
      )}
    </div>
  );
}

// ===== 右键菜单（蓝本 .context-menu，宽 200px）=====
export interface MenuItem {
  key: string;
  label?: string;
  /** 顶部状态信息行（不可点） */
  status?: ReactNode;
  /** 自定义内容（如开关 + 色板） */
  render?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  /** 上方加一条分隔线 */
  line?: boolean;
  onClick?: () => void;
}

export function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: MenuItem[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    setPos({
      x: Math.max(4, Math.min(x, window.innerWidth - w - 4)),
      y: Math.max(4, Math.min(y, window.innerHeight - h - 4)),
    });
  }, [x, y]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    // 捕获阶段：面板内部的组件可能停止传播
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [onClose]);

  return (
    <div className="tw-menu" ref={ref} style={{ left: pos.x, top: pos.y }} onContextMenu={(e) => e.preventDefault()}>
      {items.map((it) => (
        <div
          key={it.key}
          className={`tw-menu-item${it.danger ? " danger" : ""}${it.disabled ? " disabled" : ""}${it.line ? " line" : ""}${it.status ? " status" : ""}`}
          onClick={() => {
            if (it.disabled || !it.onClick) return;
            onClose();
            it.onClick();
          }}
        >
          {it.status ? it.status : it.render ? it.render : <span className="tw-menu-label">{it.label}</span>}
        </div>
      ))}
    </div>
  );
}

/** 右键菜单状态：open(e, items) 打开，refresh(items) 原地重建（开关/色板改完立刻生效），close() 关闭 */
export function useContextMenu() {
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  return {
    menu,
    open: (e: { clientX: number; clientY: number; preventDefault: () => void }, items: MenuItem[]) => {
      e.preventDefault();
      setMenu({ x: e.clientX, y: e.clientY, items });
    },
    refresh: (items: MenuItem[]) => setMenu((m) => (m ? { ...m, items } : m)),
    close: () => setMenu(null),
  };
}

// ===== 目录区骨架 =====
export function ListArea({
  open,
  onToggle,
  controls,
  children,
  width,
  onResize,
  minWidth = 160,
  swap = false,
}: {
  open: boolean;
  onToggle: () => void;
  /**
   * 右上角控制行。1.4.0 #7 起只放「独立窗」文字按钮：
   * 面板开合归右栏图标栏，目录收放归接缝上的 .tw-side-toggle，这里不再放 X / 箭头。
   * 传 undefined 时整行不渲染（独立窗形态没有可放的东西）。
   */
  controls?: ReactNode;
  children: ReactNode;
  width: number;
  onResize: (w: number) => void;
  minWidth?: number;
  /** 左右侧栏互换时为 true：手柄挪到了目录区右边缘，拖动方向要跟着翻 */
  swap?: boolean;
}) {
  const dragging = useRef(false);
  return (
    <div className={`tw-list-area${open ? "" : " closed"}`} style={{ width: open ? width : 0 }}>
      <div className="tw-list-inner">
        {controls && <div className="tw-list-control">{controls}</div>}
        {children}
      </div>
      <div
        className="tw-resize"
        title="拖动调整宽度"
        onMouseDown={(e) => {
          e.preventDefault();
          dragging.current = true;
          const startX = e.clientX;
          const startW = width;
          const move = (ev: MouseEvent) => {
            if (!dragging.current) return;
            // 常态：目录在内容右侧，往左拖变宽；互换后目录在最外侧左侧，往右拖变宽
            const dx = swap ? ev.clientX - startX : startX - ev.clientX;
            const next = Math.max(minWidth, Math.min(startW + dx, window.innerWidth * 0.6));
            onResize(next);
          };
          const up = () => {
            dragging.current = false;
            document.removeEventListener("mousemove", move);
            document.removeEventListener("mouseup", up);
          };
          document.addEventListener("mousemove", move);
          document.addEventListener("mouseup", up);
        }}
      />
      <button className="tw-side-toggle" title={open ? "收起目录" : "展开目录"} onClick={onToggle}>
        {open ? Icons.collapse : Icons.expand}
      </button>
    </div>
  );
}

// ===== 行：卷 / 分类（可折叠，hover 出操作）=====
export function GroupRow({
  title,
  info,
  collapsed,
  onToggle,
  onSelect,
  onContextMenu,
  actions,
  active,
  leading,
  depth = 0,
  renaming,
  onRename,
  onRenameCancel,
  onDragOver,
  onDrop,
  dropHint,
}: {
  title: string;
  /** 右侧信息（如「N 章」），hover 时隐藏换成操作 */
  info?: ReactNode;
  collapsed?: boolean;
  onToggle?: () => void;
  /** 行点击：给了就变成「选中」（折叠改由箭头负责）；不给则整行点击 = 折叠 */
  onSelect?: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  actions?: ReactNode;
  active?: boolean;
  leading?: ReactNode;
  depth?: number;
  renaming?: boolean;
  onRename?: (next: string) => void;
  onRenameCancel?: () => void;
  /** 拖拽接收（1.4.0：拖条目到组头 = 移入该组末尾）；分类行本身不可拖 */
  onDragOver?: (e: React.DragEvent) => void;
  onDrop?: (e: React.DragEvent) => void;
  /** "into" = 组头描边高亮（可接收拖入） */
  dropHint?: "into" | null;
}) {
  return (
    <div
      className={`tw-group-row${active ? " active" : ""}${dropHint === "into" ? " drop-into" : ""}`}
      style={{ paddingLeft: 8 + depth * 14 }}
      onClick={onSelect ?? onToggle}
      onContextMenu={onContextMenu}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <span
        className={`tw-caret${collapsed ? " collapsed" : ""}`}
        title={collapsed ? "展开" : "折叠"}
        onClick={(e) => {
          if (!onSelect) return;
          e.stopPropagation();
          onToggle?.();
        }}
      >
        {Icons.expand}
      </span>
      {leading}
      {renaming ? (
        <input
          className="tw-rename-input"
          autoFocus
          defaultValue={title}
          maxLength={20}
          onClick={(e) => e.stopPropagation()}
          onBlur={(e) => onRename?.(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onRename?.((e.target as HTMLInputElement).value);
            if (e.key === "Escape") onRenameCancel?.();
          }}
        />
      ) : (
        <span className="tw-row-title" title={title}>
          {title}
        </span>
      )}
      {info && <span className="tw-row-info">{info}</span>}
      {actions && (
        <span className="tw-row-ops" onClick={(e) => e.stopPropagation()}>
          {actions}
        </span>
      )}
    </div>
  );
}

// ===== 行：叶子（章纲 / 角色 / 设定）=====
export function LeafRow({
  title,
  info,
  active,
  onClick,
  onDoubleClick,
  onContextMenu,
  leading,
  depth = 0,
  renaming,
  onRename,
  onRenameCancel,
  extra,
  draggable,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
  dropHint,
}: {
  title: string;
  info?: ReactNode;
  active?: boolean;
  onClick?: () => void;
  onDoubleClick?: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  leading?: ReactNode;
  depth?: number;
  renaming?: boolean;
  onRename?: (next: string) => void;
  onRenameCancel?: () => void;
  extra?: ReactNode;
  /** 拖拽（1.4.0：拖到条目上 = 插到它前面；搜索态由调用方置 false 禁拖） */
  draggable?: boolean;
  onDragStart?: (e: React.DragEvent) => void;
  onDragEnd?: (e: React.DragEvent) => void;
  onDragOver?: (e: React.DragEvent) => void;
  onDrop?: (e: React.DragEvent) => void;
  /** "before" = 顶部插入线高亮 */
  dropHint?: "before" | null;
}) {
  return (
    <div
      className={`tw-leaf-row${active ? " active" : ""}${dropHint === "before" ? " drop-before" : ""}`}
      style={{ paddingLeft: 8 + depth * 14 }}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      {leading}
      {renaming ? (
        <input
          className="tw-rename-input"
          autoFocus
          defaultValue={title}
          maxLength={35}
          onClick={(e) => e.stopPropagation()}
          onBlur={(e) => onRename?.(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onRename?.((e.target as HTMLInputElement).value);
            if (e.key === "Escape") onRenameCancel?.();
          }}
        />
      ) : (
        <span className="tw-row-title" title={title}>
          {title}
        </span>
      )}
      {extra}
      {info && <span className="tw-row-info">{info}</span>}
    </div>
  );
}

// ===== 内容区头部 =====
export function ContentHead({
  title,
  onRename,
  editable = true,
  tools,
}: {
  title: string;
  onRename?: (next: string) => void;
  editable?: boolean;
  tools?: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  return (
    <div className="tw-content-head">
      {editing && editable ? (
        <input
          className="tw-title-input"
          autoFocus
          defaultValue={title}
          maxLength={35}
          onBlur={(e) => {
            setEditing(false);
            onRename?.(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              setEditing(false);
              onRename?.((e.target as HTMLInputElement).value);
            }
            if (e.key === "Escape") setEditing(false);
          }}
        />
      ) : (
        <div className="tw-title" title={editable ? "双击改名" : undefined} onDoubleClick={() => editable && setEditing(true)}>
          {title || "（未命名）"}
        </div>
      )}
      {tools && <div className="tw-content-tools">{tools}</div>}
    </div>
  );
}

/** 面板内的小弹窗（新建分类等） */
/**
 * 统一确认弹窗（1.5.0 C1）。
 *
 * 判定口径：**不可恢复，或影响面大于当前条目**的删除 / 移除 / 重置，一律先确认。
 * 全项目 11 处删除入口 + 脑图两处 window.confirm 都收敛到这里，样式与交互一致：
 *   · 标题写清动作，正文写清影响面（连带多少子项 / 影响哪些作品）
 *   · 危险动作（danger=true，默认）确认按钮红色、**默认焦点在「取消」**，防误回车
 *   · Enter = 确认（焦点在取消时即取消）、Esc / 点遮罩 = 取消
 * 用法：`const { ask, dialog } = useConfirm();` → JSX 里挂 `{dialog}`，
 * 删除处调 `ask({ title, message, confirmText, onConfirm })`。
 */
export interface ConfirmRequest {
  title: string;
  /** 影响面说明（字符串或自定义节点） */
  message: ReactNode;
  confirmText?: string;
  cancelText?: string;
  /** 危险动作（删除类）：确认按钮红色、默认焦点在取消。默认 true */
  danger?: boolean;
  onConfirm: () => void;
}

export function ConfirmDialog({ request, onClose }: { request: ConfirmRequest; onClose: () => void }) {
  const danger = request.danger !== false;
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    // 危险动作焦点给取消，普通确认给确认按钮
    (danger ? cancelRef : confirmRef).current?.focus();
  }, [danger]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const run = () => {
    onClose();
    request.onConfirm();
  };

  return (
    // 1.5.0 A8 同理：确认框常叠在别的弹窗之上，遮罩事件不能再冒给下层弹窗
    <div
      className="tw-modal-mask"
      onMouseDown={(e) => {
        e.stopPropagation();
        onClose();
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div
        className="tw-modal tw-confirm"
        role="alertdialog"
        aria-label={request.title}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "TEXTAREA") {
            e.preventDefault();
            // 焦点在取消按钮上时 Enter 就是取消，别替用户做危险决定
            if (document.activeElement === cancelRef.current) onClose();
            else run();
          }
        }}
      >
        <div className="tw-modal-head">
          <span>{request.title}</span>
          <button className="tw-icon-btn" onClick={onClose} title="关闭">
            {Icons.close}
          </button>
        </div>
        <div className="tw-modal-body">
          <div className="tw-confirm-msg">{request.message}</div>
          <div className="tw-confirm-foot">
            <button ref={cancelRef} className="tw-btn" onClick={onClose}>
              {request.cancelText ?? "取消"}
            </button>
            <button
              ref={confirmRef}
              className={`tw-btn${danger ? " danger" : " primary"}`}
              onClick={run}
            >
              {request.confirmText ?? "删除"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 确认弹窗状态钩子：ask(请求) 打开，dialog 挂到 JSX 末尾 */
export function useConfirm() {
  const [request, setRequest] = useState<ConfirmRequest | null>(null);
  const ask = (req: ConfirmRequest) => setRequest(req);
  const dialog = request ? <ConfirmDialog request={request} onClose={() => setRequest(null)} /> : null;
  return { ask, dialog };
}

export function MiniModal({
  title,
  children,
  onClose,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
}) {
  return (
    <div className="tw-modal-mask" onMouseDown={onClose}>
      <div className="tw-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="tw-modal-head">
          <span>{title}</span>
          <button className="tw-icon-btn" onClick={onClose} title="关闭">
            {Icons.close}
          </button>
        </div>
        <div className="tw-modal-body">{children}</div>
      </div>
    </div>
  );
}
