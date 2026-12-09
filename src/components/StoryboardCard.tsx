// 动漫分镜（Cut）卡片 —— 单条卡片式（用户 2026-12-06 定）
//
// 三栏自上而下（文档 00 第 4 节 / 06 第 3.1 节）：
//   1. 分镜图：选本地图片，复制进作品库 assets/，正文里只记文件名
//   2. 说明  ：动作说明 / 台词 / 音效（由正文编辑器承担，保住标记、排版、字数与导出）
//   3. 时长  ：入点 / 出点
//
// 存储：仍是一份后端文档树。分镜图与时长是带 attrs 的节点，说明是普通段落节点。

import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "../api/client";
import { errText } from "../errors";
import { useConfirm } from "./panels/PanelKit";

const PICTURE = "storyboard_picture";
const DURATION = "storyboard_duration";

interface BackendNode {
  id?: string;
  type?: string;
  attrs?: Record<string, unknown>;
  content?: { text?: string; marks?: unknown[] }[];
}

interface Block {
  type?: string;
  attrs?: Record<string, unknown>;
  content?: { text?: string; marks?: unknown[] }[];
}

export interface StoryboardData {
  asset: string | null;
  inPoint: string;
  outPoint: string;
}

export const EMPTY_STORYBOARD: StoryboardData = { asset: null, inPoint: "", outPoint: "" };

/** 从后端文档里拆出分镜图与时长 */
export function readStoryboard(doc: unknown): StoryboardData {
  const nodes = ((doc as { nodes?: BackendNode[] })?.nodes ?? []) as BackendNode[];
  const picture = nodes.find((n) => n.type === PICTURE);
  const duration = nodes.find((n) => n.type === DURATION);
  return {
    asset: (picture?.attrs?.asset as string) || null,
    inPoint: (duration?.attrs?.in as string) || "",
    outPoint: (duration?.attrs?.out as string) || "",
  };
}

/**
 * 版本对比用：把分镜图 / 时长转成可 diff 的文本行。
 * 不是分镜章（文档里没有这两个节点）时返回空数组，普通小说章不受影响。
 */
export function storyboardLines(doc: unknown): string[] {
  const nodes = ((doc as { nodes?: BackendNode[] })?.nodes ?? []) as BackendNode[];
  if (!nodes.some((n) => n.type === PICTURE || n.type === DURATION)) return [];
  const sb = readStoryboard(doc);
  const name = sb.asset ? sb.asset.split(/[\\/]/).pop() || sb.asset : "";
  return [
    `［分镜图］${sb.asset ? name : "（未设置）"}`,
    `［时长］入点 ${sb.inPoint || "—"} · 出点 ${sb.outPoint || "—"}`,
  ];
}

/** 说明栏的段落（去掉分镜图与时长节点） */
export function captionBlocks(doc: unknown): BackendNode[] {
  const nodes = ((doc as { nodes?: BackendNode[] })?.nodes ?? []) as BackendNode[];
  return nodes.filter((n) => n.type !== PICTURE && n.type !== DURATION);
}

/** 把三栏拼回一份后端文档 */
export function writeStoryboard(
  documentId: string,
  data: StoryboardData,
  caption: Block[],
): unknown {
  return {
    schema_version: 1,
    document_id: documentId,
    nodes: [
      { id: "picture", type: PICTURE, attrs: { asset: data.asset ?? "" }, content: [] },
      ...caption.map((block, i) => ({
        id: `c${i + 1}`,
        type: block?.type || "paragraph",
        ...(block?.attrs ? { attrs: block.attrs } : {}),
        content: (block?.content ?? []).map((run) => ({
          text: typeof run?.text === "string" ? run.text : "",
          ...(Array.isArray(run?.marks) && run.marks.length > 0 ? { marks: run.marks } : {}),
        })),
      })),
      { id: "duration", type: DURATION, attrs: { in: data.inPoint, out: data.outPoint }, content: [] },
    ],
  };
}

interface PictureProps {
  projectId: string;
  asset: string | null;
  onChange: (asset: string | null) => void;
}

/** 第一栏：分镜图 */
export function StoryboardPicture({ projectId, asset, onChange }: PictureProps) {
  const [image, setImage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const loadedFor = useRef<string | null>(null);
  // 1.5.0 C1：移除分镜图前二次确认
  const { ask, dialog } = useConfirm();

  useEffect(() => {
    let cancelled = false;
    if (!asset) {
      setImage(null);
      loadedFor.current = null;
      return;
    }
    if (loadedFor.current === asset) return;
    loadedFor.current = asset;
    api
      .readAsset(projectId, asset)
      .then((r) => {
        if (!cancelled) setImage(r.dataUrl);
      })
      .catch((e) => {
        if (!cancelled) {
          setImage(null);
          setError(errText(e));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, asset]);

  async function pick() {
    setError(null);
    setBusy(true);
    try {
      const picked = await open({
        directory: false,
        multiple: false,
        title: "选择分镜图",
        filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] }],
      });
      if (typeof picked !== "string" || !picked) return;
      const r = await api.importAsset(projectId, picked);
      onChange(r.asset);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="sb-section">
      <div className="sb-label">分镜图</div>
      {image ? (
        <img className="sb-image" src={image} alt="分镜图" />
      ) : (
        <div className="sb-empty">还没有分镜图</div>
      )}
      <div className="sb-actions">
        <button className="btn-mini" onClick={pick} disabled={busy}>
          {busy ? "导入中…" : image ? "更换图片" : "选择图片"}
        </button>
        {image && (
          <button
            className="btn-mini"
            disabled={busy}
            onClick={() =>
              ask({
                title: "移除分镜图",
                message: (
                  <>
                    确定移除这张分镜图？说明与时长不受影响。
                    <span className="tw-confirm-sub">
                      图片文件仍留在作品库 assets 里，重新「选择图片」可以再挑回来。
                    </span>
                  </>
                ),
                confirmText: "移除",
                onConfirm: () => onChange(null),
              })
            }
          >
            移除
          </button>
        )}
      </div>
      {error && <div className="form-error">{error}</div>}
      {dialog}
    </section>
  );
}

interface DurationProps {
  inPoint: string;
  outPoint: string;
  onChange: (inPoint: string, outPoint: string) => void;
}

// 1.5.0 C11：时长格式提示。纯文本字段不做强制解析（用户可能写「3s」这类速记），
// 只在明显不像时间码时给一行软提示，不拦截保存。
const TIMECODE = /^(\d{1,2}:)?\d{1,2}(:\d{1,2})?(\.\d{1,3})?$/;

/** 判断一个时间点是否像标准时间码（mm:ss / hh:mm:ss / 纯秒 / 带小数）。 */
export function isTimecodeLike(value: string): boolean {
  const v = value.trim();
  if (!v) return true;
  return TIMECODE.test(v);
}

/** 第三栏：时长（入点 / 出点） */
export function StoryboardDuration({ inPoint, outPoint, onChange }: DurationProps) {
  const badFormat = !isTimecodeLike(inPoint) || !isTimecodeLike(outPoint);
  const reversed =
    isTimecodeLike(inPoint) &&
    isTimecodeLike(outPoint) &&
    inPoint.trim() !== "" &&
    outPoint.trim() !== "" &&
    toSeconds(outPoint) < toSeconds(inPoint);
  return (
    <section className="sb-section">
      <div className="sb-label">时长</div>
      <div className="sb-duration">
        <label>
          入点
          <input
            value={inPoint}
            placeholder="如 00:03"
            onChange={(e) => onChange(e.target.value, outPoint)}
          />
        </label>
        <label>
          出点
          <input
            value={outPoint}
            placeholder="如 00:07"
            onChange={(e) => onChange(inPoint, e.target.value)}
          />
        </label>
      </div>
      <div className="sb-hint">格式：分:秒（如 00:03），也可写 时:分:秒 或纯秒数（如 3.5）。</div>
      {badFormat && (
        <div className="sb-warn">时间点不像标准时间码，导出与统计可能读不出时长；仍可照常保存。</div>
      )}
      {!badFormat && reversed && <div className="sb-warn">出点早于入点，请确认是否写反了。</div>}
    </section>
  );
}

/** 把时间码折算成秒，仅用于「出点早于入点」的软校验。无法解析时返回 0。 */
function toSeconds(value: string): number {
  const parts = value.trim().split(":");
  let total = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isFinite(n)) return 0;
    total = total * 60 + n;
  }
  return total;
}
