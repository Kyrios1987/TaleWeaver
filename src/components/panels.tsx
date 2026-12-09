// 面板汇总出口
//
// 大纲 / 角色 / 设定 三块照蓝本重做后各自成文件（panels/ 目录），
// 这里保留灵感箱、历史面板，并统一导出。
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "../api/client";
import { requestLand } from "../api/sync";
import { diffLines, diffStats, type DiffRow, type InlineSpan } from "../diff";
import { ContextMenu, useConfirm, useContextMenu } from "./panels/PanelKit";
import { storyboardLines } from "./StoryboardCard";
import type { InspirationItem, RevisionSummary } from "../types";
import { jsonToText } from "./panels/shared";

export { default as OutlinePanel } from "./panels/OutlinePanel";
export { default as CharactersPanel, DEFAULT_CHARACTER_COLUMNS } from "./panels/CharactersPanel";
export { default as SettingsPanel } from "./panels/SettingsPanel";
export { joinedText, jsonToText, cleanNode } from "./panels/shared";
export type { PanelCommonProps } from "./panels/shared";

function uid() {
  return crypto.randomUUID();
}

// ===== 灵感面板 =====
// 文档 02 §7.5：三条核心动作——捕捉（本面板手动加 + Writer 的全局快捷键浮层）、
// 找得回（多标签 + 全文搜索 + 锚定到章）、落地（一键转伏笔/角色/设定/批注/状态）；
// 钉住替代蓝本的自由漂动便签（只显示锚定当前章 + 未锚定的）。
export type LandKind = "foreshadow" | "character" | "setting" | "comment" | "status";

const LAND_KINDS: { key: LandKind; label: string }[] = [
  { key: "foreshadow", label: "转伏笔" },
  { key: "character", label: "转角色" },
  { key: "setting", label: "转设定" },
  { key: "comment", label: "转批注" },
  { key: "status", label: "转状态" },
];

export function InspirationPanel({
  projectId,
  planning,
  update,
  chapters = [],
  currentDoc = null,
}: {
  projectId: string;
  planning: { inspiration?: InspirationItem[] };
  update: (next: { inspiration?: InspirationItem[] }) => void;
  chapters?: { id: string; title: string }[];
  currentDoc?: string | null;
}) {
  const items = planning.inspiration ?? [];
  const [text, setText] = useState("");
  const [tags, setTags] = useState("");
  const [query, setQuery] = useState("");
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  const [anchorHere, setAnchorHere] = useState(false);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  // 1.5.0 C1：删除灵感前二次确认
  const { ask, dialog } = useConfirm();

  const titleOf = (id?: string | null) => (id ? chapters.find((c) => c.id === id)?.title ?? "" : "");

  /** 全部标签（按出现次数排序） */
  const allTags = useMemo(() => {
    const count = new Map<string, number>();
    for (const i of items) for (const t of i.tags ?? []) count.set(t, (count.get(t) ?? 0) + 1);
    return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [items]);

  function save(next: InspirationItem[]) {
    update({ ...planning, inspiration: next });
  }

  function patch(id: string, next: Partial<InspirationItem>) {
    save(items.map((i) => (i.id === id ? { ...i, ...next } : i)));
  }

  function add() {
    const t = text.trim();
    if (!t) return;
    const item: InspirationItem = {
      id: uid(),
      text: t,
      tags: tags
        .split(/[,，、\s]+/)
        .map((x) => x.trim())
        .filter(Boolean),
      anchor: anchorHere && currentDoc ? { document_id: currentDoc } : null,
      created_at: new Date().toISOString(),
    };
    save([...items, item]);
    setText("");
    setTags("");
  }

  function remove(id: string) {
    const target = items.find((i) => i.id === id);
    if (!target) return;
    const preview = target.text.length > 40 ? `${target.text.slice(0, 40)}…` : target.text;
    ask({
      title: "删除灵感",
      message: (
        <>
          确定删除这条灵感？删除后无法恢复。
          <span className="tw-confirm-sub">{preview}</span>
        </>
      ),
      onConfirm: () => save(items.filter((i) => i.id !== id)),
    });
  }

  // 落地交给写作窗：它才有编辑器实例与章节切换能力。
  // 同窗口（右栏面板）走本地事件，独立窗走 Tauri 跨窗事件，两条都发，写作窗都监听。
  function land(item: InspirationItem, kind: LandKind) {
    setMenuFor(null);
    requestLand({ projectId, itemId: item.id, kind });
    window.dispatchEvent(
      new CustomEvent("tw:land-inspiration", { detail: { itemId: item.id, kind } }),
    );
  }

  const q = query.trim().toLowerCase();
  const filtered = items.filter((i) => {
    if (tagFilter.length && !tagFilter.every((t) => (i.tags ?? []).includes(t))) return false;
    if (!q) return true;
    return (
      i.text.toLowerCase().includes(q) ||
      (i.tags ?? []).some((t) => t.toLowerCase().includes(q)) ||
      titleOf(i.anchor?.document_id).toLowerCase().includes(q)
    );
  });
  // 钉住区：只放「锚定当前章」和「未锚定」的钉住项
  const pinned = filtered.filter(
    (i) => i.pinned && (!i.anchor?.document_id || i.anchor.document_id === currentDoc),
  );
  const rest = filtered.filter((i) => !pinned.includes(i));

  function Row({ item }: { item: InspirationItem }) {
    const anchored = titleOf(item.anchor?.document_id);
    return (
      <div className={`insp-item${item.pinned ? " pinned" : ""}`}>
        <div className="panel-item-name">{item.text}</div>
        <div className="insp-meta">
          {(item.tags ?? []).map((t) => (
            <button
              key={t}
              className={`tag tag-btn${tagFilter.includes(t) ? " on" : ""}`}
              onClick={() =>
                setTagFilter((prev) => (prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t]))
              }
            >
              {t}
            </button>
          ))}
          {anchored && <span className="insp-anchor">锚定：{anchored}</span>}
        </div>
        <div className="insp-ops">
          <button onClick={() => patch(item.id, { pinned: !item.pinned })}>
            {item.pinned ? "取消钉住" : "钉住"}
          </button>
          <button
            onClick={() =>
              patch(item.id, {
                anchor: item.anchor?.document_id === currentDoc || !currentDoc
                  ? null
                  : { document_id: currentDoc },
              })
            }
            disabled={!currentDoc}
            title={!currentDoc ? "先打开一章" : "锚定到当前章 / 取消锚定"}
          >
            {item.anchor?.document_id === currentDoc && currentDoc ? "取消锚定" : "锚到本章"}
          </button>
          <button onClick={() => setMenuFor(menuFor === item.id ? null : item.id)}>落地 ▾</button>
          <button className="danger" onClick={() => remove(item.id)}>
            删除
          </button>
        </div>
        {menuFor === item.id && (
          <div className="insp-land">
            {LAND_KINDS.map((k) => (
              <button key={k.key} onClick={() => land(item, k.key)}>
                {k.label}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="panel-list">
      <div className="insp-search">
        <input
          value={query}
          placeholder="搜灵感正文 / 标签 / 锚定章"
          onChange={(e) => setQuery(e.target.value)}
        />
        {(query || tagFilter.length > 0) && (
          <button
            onClick={() => {
              setQuery("");
              setTagFilter([]);
            }}
          >
            清空
          </button>
        )}
      </div>

      {allTags.length > 0 && (
        <div className="insp-tags">
          {allTags.map(([t, n]) => (
            <button
              key={t}
              className={`tag tag-btn${tagFilter.includes(t) ? " on" : ""}`}
              onClick={() =>
                setTagFilter((prev) => (prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t]))
              }
            >
              {t} {n}
            </button>
          ))}
        </div>
      )}

      <div className="panel-add-col">
        <textarea
          value={text}
          placeholder="记下一个点子…（Ctrl+Enter 存入）"
          rows={2}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              add();
            }
          }}
        />
        <input value={tags} placeholder="标签（逗号分隔）" onChange={(e) => setTags(e.target.value)} />
        <label className="insp-anchor-check">
          <input
            type="checkbox"
            checked={anchorHere}
            disabled={!currentDoc}
            onChange={(e) => setAnchorHere(e.target.checked)}
          />
          锚定到当前章
        </label>
        <button onClick={add}>收进灵感箱</button>
      </div>

      {pinned.length > 0 && (
        <div className="insp-pinned">
          <div className="insp-sec-title">钉住 · 本章相关</div>
          {pinned.map((i) => (
            <Row key={i.id} item={i} />
          ))}
        </div>
      )}

      {rest.map((i) => (
        <Row key={i.id} item={i} />
      ))}
      {items.length === 0 && <div className="empty-mini">灵感箱空着，想到什么就记下来</div>}
      {items.length > 0 && filtered.length === 0 && (
        <div className="empty-mini">没有匹配的灵感</div>
      )}
      {dialog}
    </div>
  );
}

// ===== 版本面板（章节级版本）=====
interface HistoryProps {
  projectId: string;
  documentId: string;
  history: RevisionSummary[];
  /** 取当前工作稿的实时内容（编辑器改动只在 ref 里，传快照会过时） */
  getCurrentDocument?: () => unknown;
  onFinalize: () => void;
  /** 恢复某版本为当前工作稿（调用方负责二次确认与落盘） */
  onRestore: (revisionId: string, label: string) => Promise<void>;
  /** 删除一条手动定稿版本（失败时抛错，面板据此保持确认框） */
  onDelete?: (revisionId: string) => Promise<void>;
}

/**
 * 改动行的行内渲染：有字级 span 就逐段标记（替换黄 / 纯增绿 / 纯删红划线），
 * 未变的字不加标记；没有 span（超长行退化）时整行维持黄底原样输出。
 */
function renderSide(r: DiffRow, side: "left" | "right"): ReactNode {
  const text = side === "left" ? r.left : r.right;
  if (text === undefined) return "";
  const spans: InlineSpan[] | undefined = r.inline?.[side];
  if (r.kind !== "change" || !spans) return text;
  return spans.map((s, i) =>
    s.kind === "equal" ? (
      <Fragment key={i}>{s.text}</Fragment>
    ) : (
      <span key={i} className={`diff-ch-${s.kind}`}>
        {s.text}
      </span>
    ),
  );
}

/** 并排对比里某一侧该用什么底色 */
function sideClass(r: DiffRow, side: "left" | "right"): string {
  const text = side === "left" ? r.left : r.right;
  if (text === undefined) return "dc-gap";
  if (r.kind === "same") return "";
  if (r.kind === "change") return "dc-change";
  return side === "left" ? "dc-del" : "dc-add";
}

export function HistoryPanel({
  projectId,
  documentId,
  history,
  getCurrentDocument,
  onFinalize,
  onRestore,
  onDelete,
}: HistoryProps) {
  const [viewing, setViewing] = useState<{ id: string; label: string; text: string } | null>(null);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [restoring, setRestoring] = useState(false);
  // 并排对比（文档 05 §8）：左右各选一版，「当前工作稿」也算一个可选对象
  const [compare, setCompare] = useState(false);
  const [leftId, setLeftId] = useState("current");
  const [rightId, setRightId] = useState("");
  const [rows, setRows] = useState<DiffRow[]>([]);
  // 删除单版（文档 06 §5.3：不可恢复，二次确认）
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  // 右键菜单：文档 2026-12-07 定「悬停删除按钮 + 右键菜单，两处都要」
  const revMenu = useContextMenu();

  async function doDelete(id: string) {
    if (!onDelete) return;
    setDeleting(true);
    try {
      await onDelete(id);
      setConfirmDelete(null);
    } catch {
      // 失败时保持确认框（错误提示由调用方 toast）
    } finally {
      setDeleting(false);
    }
  }
  const [cmpBusy, setCmpBusy] = useState(false);
  // 对比开着时正文继续改不会自动跟随（否则逐键重算），给一个手动刷新
  const [reloadTick, setReloadTick] = useState(0);
  // 取数函数用 ref 存：Writer 每次重渲染都会传新的内联箭头函数，
  // 直接进依赖数组会让「打字 → 字数变 → 父组件重渲染 → 对比重跑」逐键抖动
  const getDocRef = useRef(getCurrentDocument);
  getDocRef.current = getCurrentDocument;
  const stats = useMemo(() => diffStats(rows), [rows]);
  const identical = stats.added === 0 && stats.removed === 0 && stats.changed === 0;

  useEffect(() => {
    setCompare(false);
    setViewing(null);
    setLeftId("current");
    setRightId("");
    setRows([]);
    setConfirmDelete(null);
    revMenu.close();
    // 只跟章走：换章后旧章的版本 id 全部失效
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentId]);

  function openCompare() {
    setViewing(null);
    setLeftId("current");
    setRightId(history[0]?.id ?? "current");
    setCompare(true);
  }

  /** 文本 + 分镜摘要（分镜图 / 时长是节点 attrs，单看文本会把「只改了分镜」显示成内容一致） */
  function toComparable(doc: unknown): string {
    const text = jsonToText(doc);
    const sb = storyboardLines(doc);
    return sb.length ? `${sb.join("\n")}\n${text}` : text;
  }

  async function textOf(id: string): Promise<string> {
    if (id === "current") return toComparable(getDocRef.current?.());
    const doc = await api.loadRevision(projectId, documentId, id);
    return toComparable(doc);
  }

  useEffect(() => {
    if (!compare) return;
    let alive = true;
    setCmpBusy(true);
    void (async () => {
      try {
        const [lt, rt] = await Promise.all([textOf(leftId), textOf(rightId)]);
        if (!alive) return;
        setRows(diffLines(lt.split("\n"), rt.split("\n")));
      } catch (e) {
        console.error(e);
        if (alive) setRows([]);
      } finally {
        if (alive) setCmpBusy(false);
      }
    })();
    return () => {
      alive = false;
    };
    // textOf 依赖 currentDocument / projectId / documentId，一并列入
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // 不依赖 getDocRef（ref 身份稳定，值每次渲染刷新）
  }, [compare, leftId, rightId, projectId, documentId, reloadTick]);

  async function view(id: string, label: string) {
    try {
      const doc = await api.loadRevision(projectId, documentId, id);
      setViewing({ id, label, text: jsonToText(doc) });
      setConfirmRestore(false);
    } catch (e) {
      console.error(e);
    }
  }

  async function doRestore() {
    if (!viewing) return;
    setRestoring(true);
    try {
      await onRestore(viewing.id, viewing.label);
      setViewing(null);
      setConfirmRestore(false);
    } finally {
      setRestoring(false);
    }
  }

  return (
    <div className="panel-list">
      <div className="rev-top">
        <button className="btn-primary" onClick={onFinalize}>
          定稿当前章
        </button>
        <button className="btn-mini" onClick={openCompare} disabled={history.length === 0}>
          对比版本
        </button>
      </div>
      {compare && (
        <div className="rev-compare">
          <button className="rev-close" onClick={() => setCompare(false)}>
            ← 返回版本列表
          </button>
          <div className="rev-cmp-selects">
            <select value={leftId} onChange={(e) => setLeftId(e.target.value)} title="左侧版本">
              <option value="current">当前工作稿</option>
              {history.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
            <span className="rev-cmp-arrow">↔</span>
            <select value={rightId} onChange={(e) => setRightId(e.target.value)} title="右侧版本">
              {history.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
              <option value="current">当前工作稿</option>
            </select>
          </div>
          {leftId === rightId && (
            <div className="rev-cmp-note">左右选的是同一版</div>
          )}
          {cmpBusy ? (
            <div className="empty-mini">对比中…</div>
          ) : identical ? (
            <div className="empty-mini">
              {rows.length === 0 ? "读不到版本内容" : "两版内容一致"}
            </div>
          ) : (
            <>
              <div className="rev-cmp-stat">
                <button className="btn-mini rev-cmp-refresh" onClick={() => setReloadTick((t) => t + 1)}>
                  刷新
                </button>
                {[
                  stats.added ? `新增 ${stats.added} 行` : "",
                  stats.removed ? `删除 ${stats.removed} 行` : "",
                  stats.changed ? `改动 ${stats.changed} 行` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
              <div className="rev-cmp-cols">
                {rows.map((r, i) => (
                  <Fragment key={i}>
                    <div className={`dc-row ${sideClass(r, "left")}`}>{renderSide(r, "left")}</div>
                    <div className={`dc-row ${sideClass(r, "right")}`}>{renderSide(r, "right")}</div>
                  </Fragment>
                ))}
              </div>
            </>
          )}
        </div>
      )}
      {!compare && viewing && (
        <div className="revision-view">
          <button className="rev-close" onClick={() => setViewing(null)}>
            ← 返回版本列表
          </button>
          <div className="rev-view-title">{viewing.label}</div>
          <pre>{viewing.text}</pre>
          {!confirmRestore ? (
            <button className="btn-mini" onClick={() => setConfirmRestore(true)}>
              恢复这一版为当前稿
            </button>
          ) : (
            <div className="rev-confirm">
              <p className="confirm-text">
                恢复「{viewing.label}」会覆盖当前工作稿。此操作不可撤销，确定继续？
              </p>
              <div className="rev-confirm-ops">
                <button onClick={() => setConfirmRestore(false)} disabled={restoring}>
                  取消
                </button>
                <button className="btn-danger" onClick={doRestore} disabled={restoring}>
                  {restoring ? "恢复中…" : "确认恢复"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      {!compare &&
        !viewing &&
        history.map((r) => (
          <div key={r.id} className="rev-row">
            <button
              className="rev-item"
              onClick={() => view(r.id, r.label)}
              onContextMenu={(e) => {
                if (r.source !== "manual" || !onDelete) return;
                revMenu.open(e, [
                  { key: "del", label: "删除此版本", onClick: () => setConfirmDelete(r.id) },
                ]);
              }}
            >
              <span className="rev-label">{r.label}</span>
              <span className="rev-meta">
                {r.source === "manual" ? "定稿" : "自动"} · {r.created_at.slice(0, 16).replace("T", " ")}
              </span>
            </button>
            {r.source === "manual" && onDelete && (
              <button
                className="rev-del"
                title="删除该版本（不可恢复）"
                onClick={() => setConfirmDelete(r.id)}
              >
                ×
              </button>
            )}
          </div>
        ))}
      {confirmDelete && (
        <div className="modal-mask" onClick={() => !deleting && setConfirmDelete(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>删除历史版本</h2>
            <p className="confirm-text">删除后不可恢复（正文与当前工作稿不受影响）。确定删除这一版？</p>
            <div className="modal-actions">
              <button onClick={() => setConfirmDelete(null)} disabled={deleting}>
                取消
              </button>
              <button className="btn-danger" onClick={() => void doDelete(confirmDelete)} disabled={deleting}>
                {deleting ? "删除中…" : "确认删除"}
              </button>
            </div>
          </div>
        </div>
      )}
      {!compare && !viewing && history.length === 0 && (
        <div className="empty-mini">还没有版本记录，定稿后这里会出现</div>
      )}
      {revMenu.menu && (
        <ContextMenu
          x={revMenu.menu.x}
          y={revMenu.menu.y}
          items={revMenu.menu.items}
          onClose={revMenu.close}
        />
      )}
    </div>
  );
}
