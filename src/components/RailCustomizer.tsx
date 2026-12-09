// 图标栏自定义菜单（文档 02 第 6.1 节）
//
// - 调整按钮顺序（上移 / 下移）
// - 隐藏 / 取消隐藏按钮；被隐藏的功能同时停用（不只是不显示入口）
// - 大纲 / 角色 / 设定 / 版本 四个核心按钮强制常驻，不可隐藏
// 配置持久化到 localStorage。

import { useState } from "react";
import type { LucideIcon } from "lucide-react";

export interface RailItem {
  key: string;
  label: string;
  /** 图标栏按钮的图标（竖排：图标在上、名称在下） */
  icon?: LucideIcon;
  /** 不可隐藏的核心按钮（文档 02 第 6.1 节） */
  locked?: boolean;
  /** 插件按钮（本体之外的三个插件） */
  plugin?: boolean;
}

const STORAGE_KEY = "tw.rail.config";

export interface RailConfig {
  order: string[];
  hidden: string[];
}

export function loadRailConfig(items: RailItem[]): RailConfig {
  const fallback: RailConfig = { order: items.map((i) => i.key), hidden: [] };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const saved = JSON.parse(raw) as Partial<RailConfig>;
    const known = new Set(items.map((i) => i.key));
    // 只保留仍存在的 key，新增的 key 追加到末尾
    const order = (saved.order ?? []).filter((k) => known.has(k));
    for (const i of items) {
      if (!order.includes(i.key)) order.push(i.key);
    }
    const locked = new Set(items.filter((i) => i.locked).map((i) => i.key));
    const hidden = (saved.hidden ?? []).filter((k) => known.has(k) && !locked.has(k));
    return { order, hidden };
  } catch {
    return fallback;
  }
}

export function saveRailConfig(config: RailConfig): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    /* 存不了就算了 */
  }
}

interface Props {
  items: RailItem[];
  config: RailConfig;
  onChange: (next: RailConfig) => void;
  /** 插件启用状态（文档 01 第 4 节：部件可选安装，可不装） */
  pluginStates?: Record<string, boolean>;
  onTogglePlugin?: (key: string, enabled: boolean) => void;
  /** 当前界面档位（1.5.0 C9）：简洁档下非常用入口本就不显示，这里要标灰说明 */
  uiLevel?: "full" | "simple";
  onClose: () => void;
}

export default function RailCustomizer({ items, config, onChange, pluginStates, onTogglePlugin, uiLevel = "full", onClose }: Props) {
  const [draft, setDraft] = useState<RailConfig>(config);

  const byKey = new Map(items.map((i) => [i.key, i]));
  const ordered = draft.order.map((k) => byKey.get(k)).filter((x): x is RailItem => !!x);
  const plugins = items.filter((i) => i.plugin);

  function commit(next: RailConfig) {
    setDraft(next);
    onChange(next);
    saveRailConfig(next);
  }

  function move(index: number, delta: number) {
    const target = index + delta;
    if (target < 0 || target >= draft.order.length) return;
    const order = [...draft.order];
    [order[index], order[target]] = [order[target], order[index]];
    commit({ ...draft, order });
  }

  function toggleHidden(key: string) {
    const item = byKey.get(key);
    if (item?.locked) return;
    const hidden = draft.hidden.includes(key)
      ? draft.hidden.filter((k) => k !== key)
      : [...draft.hidden, key];
    commit({ ...draft, hidden });
  }

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>自定义图标栏</h2>
        <p className="confirm-text">调整顺序或隐藏不常用的按钮；隐藏后对应功能同时停用。</p>
        {/* 1.5.0 C9：简洁档下这些入口本就不显示，说清「不是隐藏坏了」 */}
        {uiLevel === "simple" && (
          <p className="confirm-text rail-simple-note">
            当前是<strong>简洁档</strong>：只有核心按钮与「版本」会显示，其余入口标灰。
            这里的顺序与隐藏设置都会保留，切回完整档即恢复。
          </p>
        )}
        <div className="rail-custom-list">
          {ordered.map((item, i) => {
            const hidden = draft.hidden.includes(item.key);
            const dimmed = uiLevel === "simple" && !item.locked && item.key !== "history";
            return (
              <div key={item.key} className={`rail-custom-row ${hidden ? "is-hidden" : ""}${dimmed ? " is-dimmed" : ""}`}>
                <span className="rail-custom-name">
                  {item.label}
                  {item.locked && <small className="rail-lock">常驻</small>}
                  {item.plugin && <small className="rail-plugin">插件</small>}
                  {dimmed && <small className="rail-dim" title="简洁档下不显示，切回完整档即恢复">简洁档不显示</small>}
                </span>
                <span className="rail-custom-ops">
                  <button onClick={() => move(i, -1)} disabled={i === 0} title="上移">↑</button>
                  <button
                    onClick={() => move(i, 1)}
                    disabled={i === ordered.length - 1}
                    title="下移"
                  >
                    ↓
                  </button>
                  <button
                    onClick={() => toggleHidden(item.key)}
                    disabled={item.locked}
                    title={item.locked ? "核心按钮不可隐藏" : hidden ? "取消隐藏" : "隐藏"}
                  >
                    {hidden ? "恢复" : "隐藏"}
                  </button>
                </span>
              </div>
            );
          })}
        </div>
        {plugins.length > 0 && onTogglePlugin && (
          <>
            <h3 className="rail-custom-sub">插件</h3>
            <p className="confirm-text">
              插件可选用可不装：停用后入口消失、功能停用，已安装的插件包与数据都保留。
            </p>
            <div className="rail-custom-list">
              {plugins.map((item) => {
                const enabled = pluginStates?.[item.key] !== false;
                return (
                  <div key={item.key} className={`rail-custom-row ${enabled ? "" : "is-hidden"}`}>
                    <span className="rail-custom-name">{item.label}</span>
                    <span className="rail-custom-ops">
                      <button onClick={() => onTogglePlugin(item.key, !enabled)}>
                        {enabled ? "停用" : "启用"}
                      </button>
                    </span>
                  </div>
                );
              })}
            </div>
          </>
        )}
        <div className="modal-actions">
          <button className="btn-primary" onClick={onClose}>完成</button>
        </div>
      </div>
    </div>
  );
}