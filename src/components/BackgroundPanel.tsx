// 「背景」面板（写作页顶栏按钮）
//
// 照蓝本 SkinPickerMenu（换肤）+ GridLine（网格线三选）的结构，
// 功能按项目文档 03 第 2 节 / 第 8.2 节：背景主题、网格线（无 / 实线 / 虚线）、网格线颜色 DIY。
// 1.7.0 #14：原「浅色 / 深色」两档换成十套主题下拉（与设置 → 外观同一入口、同一状态）。
import {
  THEMES,
  getAppearance,
  gridDefaultColor,
  setAppearance,
  type GridLineStyle,
  type ThemeId,
} from "../theme";

interface Props {
  onClose: () => void;
}

const GRID: { value: GridLineStyle; label: string }[] = [
  { value: "none", label: "无" },
  { value: "solid", label: "实线" },
  { value: "dashed", label: "虚线" },
];

export default function BackgroundPanel({ onClose }: Props) {
  const a = getAppearance();
  const gridColor = a.gridColor || gridDefaultColor(a.themeId);

  return (
    <>
      <div className="tw-pop-head">
        <span>背景</span>
        <button className="tw-icon-btn" title="关闭" onClick={onClose}>✕</button>
      </div>

      <div className="tw-pop-body">
        {/* 主题：十套下拉，选项文案「中文名 · 定位」，与设置外观页同一状态 */}
        <div className="tw-row">
          <span className="tw-row-label">主题</span>
          <select
            className="tw-select tw-bg-theme-select"
            value={a.themeId}
            onChange={(e) => setAppearance({ themeId: e.target.value as ThemeId })}
          >
            {THEMES.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} · {t.desc}
              </option>
            ))}
          </select>
        </div>

        {/* 网格线样式（照蓝本三个图形按钮） */}
        <div className="tw-row">
          <span className="tw-row-label">网格线</span>
          <div className="tw-grid-pick">
            {GRID.map((g) => (
              <button
                key={g.value}
                className={`tw-grid-item${a.gridLine === g.value ? " active" : ""}`}
                title={g.label}
                onClick={() => setAppearance({ gridLine: g.value })}
              >
                <svg width="46" height="26" viewBox="0 0 46 26" aria-hidden="true">
                  {g.value === "none" && (
                    <path d="M3 23L43 3" stroke="var(--text-muted)" strokeWidth="1.5" fill="none" />
                  )}
                  {g.value === "solid" &&
                    [7, 13, 19].map((y) => (
                      <line key={y} x1="3" y1={y} x2="43" y2={y} stroke="var(--text-secondary)" strokeWidth="1.2" />
                    ))}
                  {g.value === "dashed" &&
                    [7, 13, 19].map((y) => (
                      <line
                        key={y}
                        x1="3"
                        y1={y}
                        x2="43"
                        y2={y}
                        stroke="var(--text-secondary)"
                        strokeWidth="1.2"
                        strokeDasharray="4 3"
                      />
                    ))}
                </svg>
                <span className="tw-grid-cap">{g.label}</span>
              </button>
            ))}
          </div>
        </div>

        {/* 网格线颜色 DIY（对蓝本的增强：蓝本不支持调色） */}
        <div className="tw-row">
          <span className="tw-row-label">网格线颜色</span>
          <label className="tw-color">
            <span className="tw-color-chip" style={{ background: gridColor }} />
            <input
              type="color"
              value={gridColor}
              onChange={(e) => setAppearance({ gridColor: e.target.value })}
            />
            <span className="tw-color-text">{a.gridColor || "默认"}</span>
          </label>
          {a.gridColor && (
            <button className="tw-link" onClick={() => setAppearance({ gridColor: "" })}>
              恢复默认
            </button>
          )}
        </div>

        <p className="tw-pop-note">
          网格线是纯显示辅助：只在编辑器里显示，所有导出格式（docx / pdf / txt / md）一律不带。
        </p>
      </div>
    </>
  );
}
