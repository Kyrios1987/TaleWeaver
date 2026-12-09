// 伏笔回收选择弹窗（1.4.0 #5）。
//
// 原来是右键菜单里的一条子列表：伏笔一多菜单就爆长，既没有搜索也没法滚动看清。
// 现在改成独立弹窗：搜索框 + 可滚动列表 + 章名摘要 + 键盘上下 / 回车 / Esc。
//
// 交互口径（用户 2026-12-09 拍板）：
//   · 打开即聚焦搜索框，输入即过滤（按伏笔文字与章名匹配，不分大小写）
//   · ↑↓ 移动高亮项（列表自动滚到可见），Enter 确认，Esc 关闭
//   · 点列表项 = 选中并立即确认（与回车同义，少一次点击）
//   · 点弹窗外的遮罩关闭
//   · 一条待回收伏笔都没有时：列表显示空态文案，确认按钮置灰

import { useEffect, useMemo, useRef, useState } from "react";
import type { ForeshadowOption } from "./EditorMenu";

interface Props {
  /** 全书待回收伏笔 */
  items: ForeshadowOption[];
  /** 当前选中的填坑文字（展示用，让用户确认「要把这段填到哪个坑里」） */
  recoveredText: string;
  onPick: (item: ForeshadowOption) => void;
  onClose: () => void;
}

/** 列表里最多显示多少字的摘要，超出截断（完整内容放 title） */
const SUMMARY_LIMIT = 80;

function summarize(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > SUMMARY_LIMIT ? `${oneLine.slice(0, SUMMARY_LIMIT)}…` : oneLine;
}

export default function ForeshadowPicker({ items, recoveredText, onPick, onClose }: Props) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (f) => f.text.toLowerCase().includes(q) || f.documentTitle.toLowerCase().includes(q),
    );
  }, [items, query]);

  // 过滤结果变化后高亮项可能越界：夹回合法范围（空列表时为 0，确认按钮已置灰）
  useEffect(() => {
    setActive((cur) => (filtered.length === 0 ? 0 : Math.min(cur, filtered.length - 1)));
  }, [filtered.length]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // 高亮项滚进可视区（键盘连按时列表要跟着走）
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const confirm = () => {
    const hit = filtered[active];
    if (hit) onPick(hit);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((cur) => (filtered.length === 0 ? 0 : (cur + 1) % filtered.length));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((cur) => (filtered.length === 0 ? 0 : (cur - 1 + filtered.length) % filtered.length));
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      confirm();
    }
  };

  return (
    <div className="tw-modal-mask" onMouseDown={onClose}>
      <div
        className="tw-modal tw-fspick"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
        role="dialog"
        aria-label="选择要回收的伏笔"
      >
        <div className="tw-modal-head">
          <h2>伏笔回收</h2>
          <button className="tw-icon-btn" title="关闭" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="tw-fspick-body">
          <p className="tw-fspick-lead">
            回收位置：<span className="tw-fspick-target" title={recoveredText}>{summarize(recoveredText) || "（未选中文字）"}</span>
          </p>
          <input
            ref={inputRef}
            className="tw-fspick-search"
            value={query}
            placeholder="搜索伏笔内容或章节名"
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
          />

          <div className="tw-fspick-list" ref={listRef}>
            {filtered.length === 0 ? (
              <div className="tw-fspick-empty">
                {items.length === 0 ? "还没有待回收的伏笔" : "没有匹配的伏笔"}
              </div>
            ) : (
              filtered.map((f, i) => (
                <button
                  key={`${f.documentId}:${f.id}`}
                  data-index={i}
                  className={`tw-fspick-item${i === active ? " active" : ""}`}
                  title={`${f.documentTitle}：${f.text}`}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => onPick(f)}
                >
                  <span className="tw-fspick-where">{f.documentTitle}</span>
                  <span className="tw-fspick-text">{summarize(f.text)}</span>
                </button>
              ))
            )}
          </div>

          <div className="tw-fspick-foot">
            <span className="tw-fspick-hint">↑↓ 选择 · Enter 回收 · Esc 取消</span>
            <span className="tw-fspick-count">
              {filtered.length} / {items.length} 条待回收
            </span>
            <button className="btn-primary" disabled={filtered.length === 0} onClick={confirm}>
              回收这条伏笔
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}