import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "../api/client";
import type { ManuscriptGroup } from "../types";
import { errText } from "../errors";
import { allFontOptions, normalizeTypography, type Typography } from "../theme";
import { loadUserFonts } from "../userFonts";
import PreviewModal, { type PreviewScope } from "./PreviewModal";

interface Props {
  projectId: string;
  currentDoc: string | null;
  groups: ManuscriptGroup[];
  /** 当前作品的排版参数（planning_state.typography），「沿用正文排版」用 */
  typography?: Typography;
  /** 打开时预选的粒度（左栏右键「合并导出本章 / 本卷」会带） */
  initialGranularity?: "whole" | "chapter" | "group";
  initialGroupId?: string;
  onClose: () => void;
  onDone: (msg: string) => void;
  /** 当前作品类型（动漫 + md 时提示图片存入同名 .assets 文件夹，1.3.0 方案 A） */
  projectType?: string;
}

const FORMATS = [
  { key: "docx", name: "Word 文档 (.docx)" },
  { key: "txt", name: "纯文本 (.txt)" },
  { key: "md", name: "Markdown (.md)" },
  { key: "pdf", name: "PDF (.pdf)" },
];

/** 通用字体族名（不该写进 docx 的 rFonts） */
const GENERIC_FAMILIES = /^(serif|sans-serif|system-ui|monospace|cursive|fantasy|ui-\w+|var\(.*\))$/i;

/**
 * 把正文字体 id 解析成字体名（写进 docx 的 rFonts，Word 不认我们的 id 表）。
 * - 用户导入的字体直接用 family 名（indexedDB 里存的就是字体本身的族名）
 * - 内置字体取 family 栈里第一个中文字体名（如 simsun → 宋体），没有则取第一个具体字体名
 */
function fontNameOf(fontId: string): string {
  const option = allFontOptions().find((f) => f.id === fontId);
  if (!option) return "宋体";
  if (fontId.startsWith("user:")) return option.label;
  const names = option.family
    .split(",")
    .map((part) => part.trim().replace(/^["']|["']$/g, "").trim())
    .filter((part) => part.length > 0 && !GENERIC_FAMILIES.test(part));
  const first = names.find((name) => /[\u3400-\u9fff]/.test(name));
  return first ?? names[0] ?? "宋体";
}

export default function ExportModal({
  projectId,
  currentDoc,
  groups,
  typography,
  initialGranularity = "whole",
  initialGroupId = "",
  onClose,
  onDone,
  projectType,
}: Props) {
  const [granularity, setGranularity] = useState<"whole" | "chapter" | "group">(initialGranularity);
  const [format, setFormat] = useState("docx");
  const [layout, setLayout] = useState<"follow" | "standard">("follow");
  const [groupId, setGroupId] = useState(initialGroupId);
  const [dir, setDir] = useState("");
  const [cover, setCover] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  // 整本形态：单一文件 / 每章一个文件打包（文档 05 §5）
  const [shape, setShape] = useState<"single" | "zip">("single");

  const isRich = format === "docx" || format === "pdf";
  // 每章打包时每个文件都是单章，封面 / 目录没有意义
  const packed = granularity === "whole" && shape === "zip";
  const canCover = isRich && granularity !== "chapter" && !packed;

  async function pickDir() {
    const selected = await open({ directory: true, title: "选择导出目录" });
    if (typeof selected === "string") setDir(selected);
  }

  /** 沿用正文排版时给后端的排版参数（字体 id → 字体名，其余原样） */
  function typographyPayload(): unknown {
    if (layout !== "follow" || !isRich) return undefined;
    const typo = normalizeTypography(typography);
    return {
      font: fontNameOf(typo.font),
      fontSizePx: typo.fontSize,
      lineHeight: typo.lineHeight,
      textIndent: typo.textIndent,
      emptyLine: typo.emptyLineOnParagraph,
      fontColor: typo.fontColor,
    };
  }

  async function doExport() {
    setError(null);
    if (granularity === "group" && !groupId) return setError("请选择要导出的卷/集/幕");
    if (granularity === "chapter" && !currentDoc) return setError("没有当前章节");
    if (!dir) return setError("请选择导出目录");
    const target =
      granularity === "chapter" ? currentDoc! : granularity === "group" ? groupId : undefined;
    setExporting(true);
    try {
      // 用户字体在启动时就加载了（App.tsx），这里再等一次只是兜住极早点击的情况。
      // 必须加超时：openDb 若被 blocked（WebView 数据目录异常等），Promise 可能永不 settle，
      // 会把导出卡死在「导出中…」；超时后按内置字体名继续，不报错。
      await Promise.race([
        loadUserFonts().catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 2000)),
      ]);
      // 章节粒度不生成封面/目录：UI 已隐藏该勾选，这里必须同步传 false，
      // 否则会按勾选状态误生成
      const withCover = canCover && cover;
      const result = packed
        ? await api.exportPacked(projectId, format, dir, typographyPayload())
        : await api.exportWork(
            projectId,
            granularity,
            format,
            dir,
            target,
            withCover,
            withCover,
            typographyPayload(),
          );
      // 文档 05 §8：导出完成 → toast + 打开所在文件夹（失败不打扰）
      void api.reveal(projectId, result.path).catch(() => undefined);
      onDone(`已导出：${result.path}`);
      onClose();
    } catch (e) {
      setError(errText(e));
      setExporting(false);
    }
  }

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>导出作品</h2>
        <label>
          导出范围
          <select value={granularity} onChange={(e) => setGranularity(e.target.value as never)}>
            <option value="whole">整本</option>
            <option value="group">按卷 / 集 / 幕</option>
            <option value="chapter">当前章</option>
          </select>
        </label>

        {granularity === "group" && (
          <label>
            选择卷 / 集 / 幕
            <select value={groupId} onChange={(e) => setGroupId(e.target.value)}>
              <option value="">请选择…</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.title}
                </option>
              ))}
            </select>
          </label>
        )}

        <label>
          格式
          <select value={format} onChange={(e) => setFormat(e.target.value)}>
            {FORMATS.map((f) => (
              <option key={f.key} value={f.key}>
                {f.name}
              </option>
            ))}
          </select>
        </label>

        {canCover && (
          <label className="check-row">
            <input type="checkbox" checked={cover} onChange={(e) => setCover(e.target.checked)} />
            生成封面与目录（书名 + 作者署名）
          </label>
        )}

        {isRich && (
          <label>
            排版
            <select
              value={layout}
              onChange={(e) => setLayout(e.target.value as "follow" | "standard")}
            >
              <option value="follow">沿用正文排版</option>
              <option value="standard">标准版式（A4）</option>
            </select>
          </label>
        )}

        {granularity === "whole" && (
          <label>
            整本形态
            <select value={shape} onChange={(e) => setShape(e.target.value as "single" | "zip")}>
              <option value="single">合为一个文件</option>
              <option value="zip">每章一个文件打包（zip，内部按卷 / 集分目录）</option>
            </select>
          </label>
        )}

        <label>
          导出目录
          <span className="dir-row">
            <input value={dir} readOnly placeholder="未选择" />
            <button type="button" onClick={pickDir}>
              选择…
            </button>
          </span>
        </label>

        {projectType === "animation" && format === "md" && (
          <div className="form-hint">
            {packed
              ? "分镜图将存入 zip 根的 images/ 文件夹（跨章共享去重），各章 md 内相对引用。"
              : "分镜图将存入与 md 同名的 .assets 文件夹（Typora 约定），md 内相对引用。"}
          </div>
        )}

        {error && <div className="form-error">{error}</div>}

        <div className="modal-actions">
          <button onClick={onClose}>取消</button>
          <button onClick={() => setShowPreview(true)}>预览</button>
          <button className="btn-primary" disabled={exporting} onClick={doExport}>
            {exporting ? "导出中…" : "导出"}
          </button>
        </div>
      </div>

      {showPreview && (
        <PreviewModal
          projectId={projectId}
          currentDoc={currentDoc}
          groups={groups}
          scope={granularity as PreviewScope}
          initialGroupId={groupId}
          onClose={() => setShowPreview(false)}
        />
      )}
    </div>
  );
}
