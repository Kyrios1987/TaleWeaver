// 脑图转换结果页（1.8.0 T05）
//
// 与确认页同一个浮层，只是换成「结果」视图（PRD 5.4）。内容严格按 `ConvertReport` 说话：
//
//   created    —— 各目标**实际**创建数（来自后端返回的结构 + 真正写进 planning 的条目数）
//   skipped    —— 同名跳过 / 空名跳过（可展开看具体名字）
//   failures   —— 失败位置与原因（留空 = 全部成功）
//   outlinePending —— 结构建好了但纲没写进去（D-3：不回滚结构），提供「重试写入纲」
//
// ⚠️ 数字一律用 `report.created`，**不在这里用 countPlan 重算**。结果页回答的是
// 「实际发生了什么」，预览页回答的是「将要发生什么」，两者数据源本来就不该相同。

import { useMemo, useState } from "react";
import { saveConversion } from "../api/planning";
import { errText } from "../errors";
import { docUnit, groupLabel } from "../mindmap/convert/model";
import type { ConvertDest, ConvertReport, ProjectType } from "../types";

interface Props {
  report: ConvertReport;
  /** 去向（决定结果页第一句是「已加入本作品」还是「已放进新作品」） */
  dest: ConvertDest;
  /** 原作品 id（`dest = "new"` 时**不是**写入目标，写入目标见 `report.targetProjectId`） */
  projectId: string;
  /** 本次实际使用的作品类型（决定卷 / 章的叫法） */
  type: ProjectType;
  onClose: () => void;
}

/** 空名占位（apply.ts 里空名角色记成这个字符串，不该当成「同名」展示） */
const EMPTY_MARK = "（空名）";

export default function MindMapConvertResult({ report, dest, projectId, type, onClose }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retried, setRetried] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);

  const g = groupLabel(type);
  const d = docUnit(type);

  const created = report.created;
  /** 空名跳过（不是同名冲突，单独说清，否则用户会以为「有个角色叫（空名）」） */
  const emptyNames = useMemo(
    () => report.skipped.characters.filter((n) => n === EMPTY_MARK).length,
    [report.skipped.characters],
  );
  const dupCharacters = useMemo(
    () => report.skipped.characters.filter((n) => n !== EMPTY_MARK),
    [report.skipped.characters],
  );
  const dupSettings = report.skipped.settings;
  const dupTotal = dupCharacters.length + dupSettings.length;

  const outlineCount = created.volumes + created.chapters;

  /**
   * 能不能就地重试写纲。
   *
   * 写入目标以 `report.targetProjectId` 为准：`dest = "new"` 时真实目标是**新建作品的 id**，
   * 与 props 里的 `projectId`（原作品）不同。早前 `ConvertReport` 没带这个字段，只好在
   * `dest = "new"` 时禁用重试 —— 否则会把纲写进原作品（静默写错地方，用户还看到「重试成功」）。
   * 现在 apply.ts 回传了目标 id，新作品也能就地重试。
   *
   * 兜底：`dest !== "new"` 时目标就是本作品，即使 apply.ts 没回传也不会写错地方；
   * 只有 `dest === "new"` 且**没有** targetProjectId 时才拒绝重试（宁可让用户手动去补）。
   */
  const retryTarget = report.targetProjectId ?? projectId;
  const canRetry =
    Boolean(report.outlinePending) && !retried && (dest !== "new" || Boolean(report.targetProjectId));

  async function retryOutline() {
    const pending = report.outlinePending;
    if (!pending || retrying) return;
    setRetrying(true);
    setRetryError(null);
    try {
      await saveConversion(retryTarget, pending);
      setRetried(true);
    } catch (e) {
      setRetryError(errText(e));
    } finally {
      setRetrying(false);
    }
  }

  /** 跳过清单「一键复制」（PRD 5.4 ②：整个清单可复制，方便用户去角色 / 设定列表里核对） */
  async function copySkipped() {
    const lines: string[] = [];
    if (dupCharacters.length > 0) {
      lines.push(`角色（${dupCharacters.length}）`);
      for (const n of dupCharacters) lines.push(`  ${n}｜角色｜同名，未重复创建`);
    }
    if (dupSettings.length > 0) {
      lines.push(`设定（${dupSettings.length}）`);
      for (const n of dupSettings) lines.push(`  ${n}｜设定｜同名，未重复创建`);
    }
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="mmcv" onMouseDown={(e) => e.stopPropagation()}>
      <div className="mmcv-head">
        <span className="mmcv-head-title">转换完成</span>
        <span className="mmcv-head-sub">
          {dest === "new" ? "已放进新作品" : dest === "rebuild" ? "已清空重建本作品结构" : "已追加到本作品"}
        </span>
        <span className="mmcv-spacer" />
        <button className="mm-mini" title="完成" onClick={onClose}>
          ✕
        </button>
      </div>

      <div className="mmcv-body">
        {/* ── 已创建 ── */}
        <section className="mmcv-sec">
          <div className="mmcv-sec-title">已创建</div>
          <div className="mmcv-result-grid">
            <div className={`mmcv-result-cell${outlineCount > 0 ? "" : " zero"}`}>
              <span className="mmcv-result-num">
                {created.volumes} {g} / {created.chapters} {d}
              </span>
              <span className="mmcv-result-label">大纲</span>
            </div>
            <div className={`mmcv-result-cell${created.characters > 0 ? "" : " zero"}`}>
              <span className="mmcv-result-num">{created.characters}</span>
              <span className="mmcv-result-label">个角色</span>
            </div>
            <div className={`mmcv-result-cell${created.settings > 0 ? "" : " zero"}`}>
              <span className="mmcv-result-num">{created.settings}</span>
              <span className="mmcv-result-label">条设定</span>
            </div>
          </div>
          {(created.overflowDepth > 0 || created.overLongTitle > 0) && (
            <div className="mmcv-counts">
              {created.overflowDepth > 0 && (
                <span className="mmcv-counts-warn">{created.overflowDepth} 个情节点超纲树 5 层，已折叠</span>
              )}
              {created.overLongTitle > 0 && (
                <span className="mmcv-counts-warn">{created.overLongTitle} 个名称超 100 字，已截断</span>
              )}
            </div>
          )}
          {emptyNames > 0 && (
            <div className="mmcv-note">{emptyNames} 个角色节点没有文字，已跳过（空名角色不建卡）。</div>
          )}
        </section>

        {/* ── 已跳过（同名） ── */}
        {dupTotal > 0 && (
          <section className="mmcv-sec">
            <div className="mmcv-skip-head">
              <button className="mmcv-disclose" onClick={() => setExpanded((v) => !v)}>
                <span className={`mmcv-caret${expanded ? " open" : ""}`}>▸</span>
                已跳过 {dupTotal} 个同名
              </button>
              {expanded && (
                <button className="mmcv-link" onClick={() => void copySkipped()}>
                  {copied ? "已复制" : "复制清单"}
                </button>
              )}
            </div>
            {expanded && (
              <div className="mmcv-skip">
                {dupCharacters.length > 0 && (
                  <div className="mmcv-skip-group">
                    <div className="mmcv-skip-title">角色（{dupCharacters.length}）</div>
                    {dupCharacters.map((n, i) => (
                      <div className="mmcv-skip-row" key={`c${i}`}>
                        <span className="mmcv-skip-name" title={n}>
                          {n}
                        </span>
                        <span className="mmcv-skip-why">角色列表里已有同名，未重复创建</span>
                      </div>
                    ))}
                  </div>
                )}
                {dupSettings.length > 0 && (
                  <div className="mmcv-skip-group">
                    <div className="mmcv-skip-title">设定（{dupSettings.length}）</div>
                    {dupSettings.map((n, i) => (
                      <div className="mmcv-skip-row" key={`s${i}`}>
                        <span className="mmcv-skip-name" title={n}>
                          {n}
                        </span>
                        <span className="mmcv-skip-why">设定列表里已有同名，未重复创建</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* ── 失败项 ── */}
        {report.failures.length > 0 && (
          <section className="mmcv-sec">
            <div className="mmcv-sec-title">失败项</div>
            {report.failures.map((f, i) => (
              <div className="mmcv-fail" key={i}>
                <span className="mmcv-fail-at">{f.at}</span>
                <span className="mmcv-fail-why">{f.reason}</span>
              </div>
            ))}
            <div className="mmcv-note">
              {d}与{g}结构已经是有效产物，不会因为这里失败而回滚。
            </div>
          </section>
        )}

        {/* ── 纲内容未写入 ── */}
        {report.outlinePending && (
          <section className="mmcv-sec">
            <div className="mmcv-note danger">
              {retried ? (
                <>纲内容已重新写入。</>
              ) : (
                <>
                  纲内容未写入。
                  <span className="mmcv-note-sub">
                    {g}/{d}与角色、设定的条目已经建好，只是{d}纲里的文字这次没保存进去。
                    {canRetry
                      ? "点下面按钮可原样重试一次，不需要重新转换。"
                      : "目标作品没有回传 id，重试会写错地方，请打开那部作品后再点一次「转为…」补上。"}
                  </span>
                </>
              )}
              {canRetry && (
                <button className="mmcv-link" disabled={retrying} onClick={() => void retryOutline()}>
                  {retrying ? "正在重试…" : "重试写入纲"}
                </button>
              )}
              {retryError && <span className="mmcv-note-sub">重试失败：{retryError}</span>}
            </div>
          </section>
        )}
      </div>

      <div className="mmcv-foot">
        <span className="mmcv-foot-hint">脑图已保留，之后还可以再转一次。</span>
        <span className="mmcv-spacer" />
        <button className="tw-btn primary" onClick={onClose}>
          完成
        </button>
      </div>
    </div>
  );
}