// 「字体」面板（写作页顶栏按钮）
//
// 照蓝本 FontLayout 的结构，功能按项目文档 04 第 12 节 / 03 第 8.3 节：
// 字体 / 文字颜色 / 加粗 / 字号 / 行高 / 行宽 / 段间空行 / 首行缩进。
// 排版参数是作品级（文档 06 第 4.3 节），由父组件读写 planning_state.typography。
import { useRef, useState } from "react";
import { allFontOptions, cssColor, TYPOGRAPHY_LIMITS, type Typography } from "../theme";
import { importUserFont, removeUserFont, useUserFonts } from "../userFonts";
import { useConfirm } from "./panels/PanelKit";

interface Props {
  value: Typography;
  onChange: (next: Typography) => void;
  onClose: () => void;
}

export default function FontPanel({ value, onChange, onClose }: Props) {
  const patch = (p: Partial<Typography>) => onChange({ ...value, ...p });
  const userFonts = useUserFonts();
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // 1.5.0 C1：删除导入字体是全局操作，先确认
  const { ask, dialog } = useConfirm();

  const pickFont = async (file: File) => {
    setBusy(true);
    setError("");
    try {
      const meta = await importUserFont(file);
      patch({ font: meta.id });
    } catch (e) {
      setError(e instanceof Error ? e.message : "字体导入失败");
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const dropFont = async () => {
    if (!value.font.startsWith("user:")) return;
    await removeUserFont(value.font);
    patch({ font: "simsun" });
  };

  const requestDropFont = () => {
    const label = allFontOptions().find((f) => f.id === value.font)?.label ?? "当前字体";
    ask({
      title: "删除导入的字体",
      message: (
        <>
          确定删除字体「{label}」？它是全局字体，所有作品都不再能用它。
          <span className="tw-confirm-sub">本作品正文会改用系统宋体；字体文件需要重新导入才能恢复。</span>
        </>
      ),
      onConfirm: () => void dropFont(),
    });
  };

  return (
    <>
      <div className="tw-pop-head">
        <span>字体排版</span>
        <button className="tw-icon-btn" title="关闭" onClick={onClose}>✕</button>
      </div>

      <div className="tw-pop-body">
        {/* 字体 */}
        <div className="tw-row">
          <span className="tw-row-label">字体</span>
          <select
            className="tw-select"
            value={value.font}
            onChange={(e) => patch({ font: e.target.value })}
          >
            {allFontOptions().map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </select>
        </div>

        <div className="tw-row">
          <span className="tw-row-label">我的字体</span>
          <input
            ref={fileRef}
            type="file"
            accept=".ttf,.otf,.woff,.woff2"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void pickFont(file);
            }}
          />
          <button className="tw-link" disabled={busy} onClick={() => fileRef.current?.click()}>
            {busy ? "导入中…" : "＋ 添加字体"}
          </button>
          {value.font.startsWith("user:") && (
            <button className="tw-link" onClick={requestDropFont}>
              删除当前字体
            </button>
          )}
          {userFonts.length > 0 && <span className="tw-row-value">{userFonts.length} 个</span>}
          {error && <span className="tw-font-error">{error}</span>}
        </div>

        {/* 文字颜色 + 加粗 */}
        <div className="tw-row">
          <span className="tw-row-label">文字颜色</span>
          <label className="tw-color">
            <span className="tw-color-chip" style={{ background: value.fontColor || "var(--text-primary)" }} />
            <input
              type="color"
              value={value.fontColor || cssColor("--body-color-default", "#2a2620")}
              onChange={(e) => patch({ fontColor: e.target.value })}
            />
            <span className="tw-color-text">{value.fontColor || "跟随主题"}</span>
          </label>
          {value.fontColor && (
            <button className="tw-link" onClick={() => patch({ fontColor: "" })}>
              恢复默认
            </button>
          )}
          <label className="tw-check" style={{ marginLeft: "auto" }}>
            <input
              type="checkbox"
              checked={value.bold}
              onChange={(e) => patch({ bold: e.target.checked })}
            />
            <span>加粗</span>
          </label>
        </div>

        {/* 字号 */}
        <div className="tw-row">
          <span className="tw-row-label">字号</span>
          <input
            className="tw-slider"
            type="range"
            min={TYPOGRAPHY_LIMITS.fontSize.min}
            max={TYPOGRAPHY_LIMITS.fontSize.max}
            step={TYPOGRAPHY_LIMITS.fontSize.step}
            value={value.fontSize}
            onChange={(e) => patch({ fontSize: Number(e.target.value) })}
          />
          <span className="tw-row-value">{value.fontSize}px</span>
        </div>

        {/* 行高 */}
        <div className="tw-row">
          <span className="tw-row-label">行高</span>
          <input
            className="tw-slider"
            type="range"
            min={TYPOGRAPHY_LIMITS.lineHeight.min}
            max={TYPOGRAPHY_LIMITS.lineHeight.max}
            step={TYPOGRAPHY_LIMITS.lineHeight.step}
            value={value.lineHeight}
            onChange={(e) => patch({ lineHeight: Number(e.target.value) })}
          />
          <span className="tw-row-value">{value.lineHeight.toFixed(1)}</span>
        </div>

        {/* 行宽 */}
        <div className="tw-row">
          <span className="tw-row-label">行宽</span>
          <input
            className="tw-slider"
            type="range"
            min={TYPOGRAPHY_LIMITS.lineWidth.min}
            max={TYPOGRAPHY_LIMITS.lineWidth.max}
            step={TYPOGRAPHY_LIMITS.lineWidth.step}
            value={value.lineWidth}
            onChange={(e) => patch({ lineWidth: Number(e.target.value) })}
          />
          <span className="tw-row-value">{value.lineWidth}px</span>
        </div>

        {/* 段间空行 / 首行缩进 */}
        <div className="tw-row tw-row-checks">
          <label className="tw-check">
            <input
              type="checkbox"
              checked={value.emptyLineOnParagraph}
              onChange={(e) => patch({ emptyLineOnParagraph: e.target.checked })}
            />
            <span>段间空行</span>
          </label>
          <label className="tw-check">
            <input
              type="checkbox"
              checked={value.textIndent}
              onChange={(e) => patch({ textIndent: e.target.checked })}
            />
            <span>首行缩进</span>
          </label>
        </div>

        <p className="tw-pop-note">
          排版参数按作品保存；导出 docx / pdf 时可选择「沿用正文排版」。
        </p>
      </div>
      {dialog}
    </>
  );
}
