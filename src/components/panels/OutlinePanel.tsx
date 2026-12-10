// 大纲面板（文档 02 第 7.1 节：目录树 1 级 + 内容区 2 级，两栏）
//
// 目录树 = 总纲 → 卷纲 → 章纲（结构由作品层级决定），章纲下挂该章的伏笔 / 批注 / 状态（只读，派生自正文标记）。
// 内容区 = 纲的富文本正文，默认显示当前章的章纲（切章跟随）；可勾选把其它纲并进来，按树的顺序排列。
// 导图只在独立窗可用（脑图 / 大纲导图），右栏固定文本两栏。
import { useEffect, useMemo, useState } from "react";
import RichText from "../RichText";
import { bodyIsEmpty, bodyLength, htmlToText, normalizeOutline, setOutlineBody } from "../../outline";
import {
  ContextMenu,
  GroupRow,
  Icons,
  LeafRow,
  ListArea,
  SearchBox,
  useContextMenu,
  useConfirm,
} from "./PanelKit";
import { api } from "../../api/client";
import { widthKey, withInspiration, withNewCharacter, withNewSetting, type PanelCommonProps } from "./shared";
import { castCharacters, castSettings, uid } from "../../roster";
import type { DocumentSummary, ManuscriptGroup, Marker, OutlineBody } from "../../types";

interface Props extends PanelCommonProps {
  projectId: string;
  groups: ManuscriptGroup[];
  documents: DocumentSummary[];
  /** 当前章：内容区默认显示它的章纲（切章跟随） */
  currentDocId?: string | null;
  /** 右栏「新建」：与左栏同一套新建章 / 卷入口 */
  onNewChapter?: () => void;
  onNewGroup?: () => void;
  /** 右栏「提取」：打开智能提取面板 */
  onExtract?: () => void;
}

type Filter = "all" | "foreshadow" | "comment" | "status";

const MARK_LABEL: Record<string, string> = { foreshadow: "伏笔", comment: "批注", status: "状态" };
const FILTER_LABEL: Record<Filter, string> = { all: "全部", foreshadow: "伏笔", comment: "批注", status: "状态" };

const shortTitle = (title: string, groupTitle?: string | null) => {
  if (!groupTitle) return title;
  const prefix = `${groupTitle}-`;
  return title.startsWith(prefix) ? title.slice(prefix.length) : title;
};

// ===== 删除标记（右键 → 确认 → 真的从数据里去掉）=====
//
// 面板列表里的 Marker 只是「摘要」（type / text / note），没有位置信息，
// 所以删除按「类型 + 批注内容 / 伏笔位别」在数据里找对应标记：
//   · 正文：文档 JSON 里 run.marks 的 { type, attrs }
//   · 大纲：planning.outline.trees 里节点上的 marks
// 两边用同一套匹配规则，正文与导图上的同一条会被一起清掉。

/** 正文/导图里的一条标记（{type, attrs}）与面板里的 Marker 对得上吗 */
function sameMark(mark: Record<string, unknown>, m: Marker): boolean {
  if (String(mark.type ?? "") !== m.type) return false;
  const attrs = (mark.attrs ?? {}) as Record<string, unknown>;
  if (m.type === "foreshadow") {
    const resolved = attrs.resolved === true;
    if (m.recovery === true) return resolved; // 回收处
    if (typeof m.note === "boolean") return resolved === m.note; // 已回收 / 未回收
    return !resolved;
  }
  const want = typeof m.note === "string" ? m.note : "";
  // 批注 / 状态必有内容；取不到内容时退化成「同类型全清」
  return want ? String(attrs.text ?? "") === want : true;
}

/** 深度遍历任意结构（文档 nodes / 导图 children），原地删掉匹配的标记，返回删除条数 */
function stripMarksDeep(root: unknown, pred: (mark: Record<string, unknown>) => boolean): number {
  let n = 0;
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj.marks)) {
      const marks = obj.marks as Record<string, unknown>[];
      const kept = marks.filter((mk) => !pred(mk));
      if (kept.length !== marks.length) {
        n += marks.length - kept.length;
        obj.marks = kept;
      }
    }
    for (const key of ["content", "children", "nodes"] as const) {
      const list = obj[key];
      if (Array.isArray(list)) (list as unknown[]).forEach(walk);
    }
  };
  walk(root);
  return n;
}

function loadWidth(swap?: boolean) {
  const raw = Number(localStorage.getItem(widthKey("tw.panel.outline.width", swap)));
  return Number.isFinite(raw) && raw >= 130 ? raw : 240;
}

export default function OutlinePanel({
  projectId,
  groups,
  documents,
  planning,
  update,
  markers,
  currentDocId,
  independent,
  onOpenWindow,
  onJump,
  onNewChapter,
  onNewGroup,
  onExtract,
  swap,
}: Props) {
  const outline = useMemo(() => normalizeOutline(planning.outline), [planning.outline]);
  // 右键菜单「新建角色 / 新建设定」用到的名单（大纲编辑区与正文完全一致）
  const characters = useMemo(() => castCharacters(planning), [planning]);
  const settings = useMemo(() => castSettings(planning), [planning]);
  const [open, setOpen] = useState(true);
  const [width, setWidth] = useState(() => loadWidth(swap));
  // 互换布局切换时换成那一份记忆宽度
  useEffect(() => setWidth(loadWidth(swap)), [swap]);
  const [keyword, setKeyword] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState<string>("total");
  const [merged, setMerged] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const filterMenu = useContextMenu();
  const markMenu = useContextMenu();
  const confirm = useConfirm();
  // 删除成功后先把这一条从列表里摘掉（真正的数据在 removeMark 里删）；
  // 关掉面板再打开就只剩已删掉的数据，不会出现「删了还在」。
  const [gone, setGone] = useState<Set<string>>(new Set());
  const markKey = (m: Marker) =>
    `${m.documentId}|${m.type}|${m.text}|${String(m.note)}|${m.recovery === true ? "r" : ""}`;

  /** 真删：正文里的 run.marks + 大纲导图节点上的 marks，两处都清 */
  async function removeMark(m: Marker) {
    let inText = 0;
    try {
      const work = await api.loadWork(projectId, m.documentId);
      const doc = work.document as unknown;
      inText = stripMarksDeep(doc, (mk) => sameMark(mk, m));
      if (inText > 0) {
        await api.saveWork(projectId, m.documentId, work.generation, `del-mark-${Date.now()}`, doc);
      }
    } catch {
      // 章可能已被删：正文这步跳过，下面还有导图节点
    }
    const trees = (outline.trees ?? {}) as Record<string, unknown>;
    const copy = JSON.parse(JSON.stringify(trees)) as Record<string, unknown>;
    let inTree = 0;
    for (const [key, nodes] of Object.entries(copy)) {
      const docId = key.startsWith("c:") || key.startsWith("g:") ? key.slice(2) : key;
      if (docId !== m.documentId) continue;
      inTree += stripMarksDeep(nodes, (mk) => sameMark(mk, m));
    }
    if (inTree > 0) {
      update({ ...planning, outline: { ...outline, trees: copy as typeof outline.trees } });
    }
    setGone((prev) => new Set(prev).add(markKey(m)));
  }

  /** 右键菜单里那一项：先问，再删 */
  const askDelete = (m: Marker) => {
    const label = MARK_LABEL[m.type] ?? m.type;
    const shown = m.type === "comment" || m.type === "status" ? String(m.note ?? "") : m.text;
    confirm.ask({
      title: `删除这条${label}？`,
      message: (
        <>
          <div>
            {label}：<b>{shown}</b>
          </div>
          <div style={{ marginTop: 6 }}>
            只去掉标记，正文文字保持原样。同一章里内容相同的{label}会一起清掉，删除后无法撤销。
          </div>
        </>
      ),
      confirmText: "删除",
      onConfirm: () => void removeMark(m),
    });
  };

  // 切章跟随：换章后内容区默认显示新章的章纲
  useEffect(() => {
    if (currentDocId) setSelected(`c:${currentDocId}`);
  }, [currentDocId]);

  const docsOf = (groupId: string) => documents.filter((d) => d.group_id === groupId);
  const loose = documents.filter((d) => !groups.some((g) => g.id === d.group_id));

  // 树的顺序（内容区并入时也按这个顺序排）
  const order = useMemo(() => {
    const keys: string[] = ["total"];
    for (const g of groups) {
      keys.push(`g:${g.id}`);
      for (const d of docsOf(g.id)) keys.push(`c:${d.id}`);
    }
    for (const d of loose) keys.push(`c:${d.id}`);
    return keys;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, documents]);

  const titleOf = (key: string) => {
    if (key === "total") return "总纲";
    if (key.startsWith("g:")) return groups.find((g) => g.id === key.slice(2))?.title ?? "（已删除的卷）";
    const doc = documents.find((d) => d.id === key.slice(2));
    if (!doc) return "（已删除的章）";
    return shortTitle(doc.title, groups.find((g) => g.id === doc.group_id)?.title);
  };

  const bodyOf = (key: string): OutlineBody => {
    if (key === "total") return outline.total ?? "";
    if (key.startsWith("g:")) return outline.groups?.[key.slice(2)] ?? "";
    return outline.chapters?.[key.slice(2)] ?? "";
  };

  function setBody(key: string, html: OutlineBody) {
    // 正文改动同步回导图树（保住已有层级），两边始终是同一份数据
    update({ ...planning, outline: setOutlineBody(outline, key, html) });
  }

  // 大纲导图节点上打的标记与正文标记同源，一起进入左树筛选（挂靠的正文标记仍在 markers 里）
  const allMarkers = useMemo<Marker[]>(() => {
    const list = [...markers];
    for (const [key, nodes] of Object.entries(outline.trees ?? {})) {
      const docId = key.startsWith("c:") ? key.slice(2) : key.startsWith("g:") ? key.slice(2) : key;
      const walk = (items: typeof nodes) => {
        for (const n of items) {
          for (const m of n.marks ?? []) {
            if (m.type === "foreshadow" || m.type === "comment" || m.type === "status") {
              list.push({
                type: m.type,
                text: n.text || "空",
                note: m.type === "foreshadow" ? Boolean(m.resolved) : m.text,
                foreshadowId: m.resolved ? undefined : n.id,
                recoveredText: m.recoveredText,
                documentId: docId,
                documentTitle: titleOf(key),
              });
            }
          }
          walk(n.children ?? []);
        }
      };
      walk(nodes);
    }
    return list;
  }, [markers, outline.trees, documents, groups]);

  const marksByDoc = useMemo(() => {
    const map = new Map<string, Marker[]>();
    for (const m of allMarkers) {
      // 大纲树只挂「伏笔 / 批注 / 状态」；高亮走左栏筛选，角色 / 设定走各自面板的「提及章节」
      if (m.type !== "foreshadow" && m.type !== "comment" && m.type !== "status") continue;
      const arr = map.get(m.documentId) ?? [];
      arr.push(m);
      map.set(m.documentId, arr);
    }
    return map;
  }, [allMarkers]);

  const visibleMarks = (docId: string) =>
    (marksByDoc.get(docId) ?? []).filter(
      (m) => (filter === "all" || m.type === filter) && !gone.has(markKey(m)),
    );

  const q = keyword.trim().toLowerCase();

  // 筛选模式（照蓝本）：直接列「标记内容 + 对应章节」，点条目回那一章；不再挂在章节点下面。
  const filteredMarks = useMemo(() => {
    const docOrder = new Map(documents.map((d, i) => [d.id, i]));
    // 1.5.0 A5：筛选列表必须用 allMarkers（含大纲树上挂的标记），
    // 用 markers（仅正文）会漏掉大纲节点上的伏笔 / 批注 / 状态。
    return allMarkers
      .filter((m) => m.type === "foreshadow" || m.type === "comment" || m.type === "status")
      .filter((m) => !gone.has(markKey(m)))
      .filter((m) => filter === "all" || m.type === filter)
      .filter((m) => !q || m.text.toLowerCase().includes(q) || (m.note && String(m.note).toLowerCase().includes(q)))
      .sort((a, b) => (docOrder.get(a.documentId) ?? 9999) - (docOrder.get(b.documentId) ?? 9999));
  }, [allMarkers, filter, documents, q]);

  const matchKey = (key: string) =>
    !q || titleOf(key).toLowerCase().includes(q) || htmlToText(bodyOf(key)).toLowerCase().includes(q);

  const toggleMerged = (key: string) =>
    setMerged((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const toggleCollapsed = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const shown = order.filter((k) => k === selected || merged.has(k));

  const renderCheck = (key: string) => (
    <input
      className="tw-merge-check"
      type="checkbox"
      title="并入内容区一起显示"
      checked={merged.has(key)}
      onClick={(e) => e.stopPropagation()}
      onChange={() => toggleMerged(key)}
    />
  );

  const renderChapter = (d: DocumentSummary, depth: number) => {
    const key = `c:${d.id}`;
    if (!matchKey(key)) return null;
    const marks = visibleMarks(d.id);
    return (
      <div key={key}>
        <LeafRow
          title={titleOf(key)}
          depth={depth}
          active={selected === key}
          leading={renderCheck(key)}
          info={bodyIsEmpty(bodyOf(key)) ? undefined : `${bodyLength(bodyOf(key))}字`}
          onClick={() => setSelected(key)}
        />
        {marks.map((m, i) => (
          <LeafRow
            key={`${key}:${i}`}
            depth={depth + 1}
            title={m.text}
            leading={
              <>
                <span className={`tw-mark-type ${m.type}`}>{MARK_LABEL[m.type] ?? m.type}</span>
                {m.type === "comment" && m.note ? (
                  <span className="tw-mark-note" title={String(m.note)}>{String(m.note)}</span>
                ) : null}
                {m.type === "status" && m.note ? (
                  <span className="tw-mark-tag" title={String(m.note)}>{String(m.note)}</span>
                ) : null}
              </>
            }
            extra={
              <>
                {/* 1.4.0 #5：填坑处（recovery）标「回收处」，没有可跳转的回收位置 */}
                {m.type === "foreshadow" && m.recovery === true && (
                  <span className="tw-mark-done">回收处</span>
                )}
                {m.type === "foreshadow" && m.note === true && m.recovery !== true && (
                  <>
                    <span className="tw-mark-done">已回收</span>
                    {m.recoveredDoc && (
                      <button
                        className="tw-mark-recovered"
                        title={`跳到回收位置：${m.recoveredText ?? ""}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onJump?.(m.recoveredDoc!);
                        }}
                      >
                        → {m.recoveredText || "回收位置"}
                      </button>
                    )}
                  </>
                )}
              </>
            }
            onClick={() => onJump?.(d.id)}
            onContextMenu={(e) =>
              markMenu.open(e, [
                {
                  key: "del-mark",
                  label: `删除这条${MARK_LABEL[m.type] ?? m.type}`,
                  onClick: () => askDelete(m),
                },
              ])
            }
          />
        ))}
      </div>
    );
  };

  const totalMatch = matchKey("total");
  const totalCollapsed = !q && collapsed.has("total");

  return (
    <div className={`tw-panel outline${independent ? " independent" : ""}`}>
      <ListArea
        swap={swap}
        open={open}
        onToggle={() => setOpen((v) => !v)}
        width={width}
        minWidth={130}
        onResize={(w) => {
          setWidth(w);
          localStorage.setItem(widthKey("tw.panel.outline.width", swap), String(w));
        }}
        controls={
          // 1.4.0 #7：面板开合只由右栏图标栏管，头部不再放 X / 箭头；
          // 目录收放只留目录与内容接缝上的 .tw-side-toggle；独立窗入口改文字按钮。
          // 1.7.4：独立窗按钮改用 .panel-expand，与 AI 助手 / 资料库同一款样式。
          onOpenWindow ? (
            <button className="panel-expand" title="在独立窗口中打开此面板" onClick={onOpenWindow}>
              独立窗
            </button>
          ) : undefined
        }
      >
        <SearchBox value={keyword} onChange={setKeyword} placeholder="搜索大纲" />

        <div className="tw-list-buttons">
          <button className="tw-text-btn" title="新建章（与左栏一致）" onClick={onNewChapter} disabled={!onNewChapter}>新建章</button>
          <button className="tw-text-btn" title="新建卷（与左栏一致）" onClick={onNewGroup} disabled={!onNewGroup}>新建卷</button>
          <button className="tw-text-btn" title="智能提取（章纲 / 角色）" onClick={onExtract} disabled={!onExtract}>提取</button>
        </div>

        <div className="tw-list-filter">
          <span>目录</span>
          <button
            className={`tw-filter-btn${filter === "all" ? "" : " active"}`}
            onClick={(e) =>
              filterMenu.open(e, (["all", "foreshadow", "comment", "status"] as Filter[]).map((f) => ({
                key: f,
                label: FILTER_LABEL[f],
                render: (
                  <span className="tw-menu-label">
                    {FILTER_LABEL[f]}
                    {filter === f ? " ✓" : ""}
                  </span>
                ),
                onClick: () => setFilter(f),
              })))
            }
          >
            {Icons.filter}
            <span>{filter === "all" ? "筛选" : FILTER_LABEL[filter]}</span>
          </button>
        </div>

        <div className="tw-tree">
          {filter !== "all" ? (
            filteredMarks.length === 0 ? (
              <div className="tw-empty">没有{FILTER_LABEL[filter]}标记</div>
            ) : (
              filteredMarks.map((m, i) => {
                const doc = documents.find((d) => d.id === m.documentId);
                const docTitle = doc
                  ? shortTitle(doc.title, groups.find((g) => g.id === doc.group_id)?.title)
                  : m.documentTitle;
                return (
                  <div
                    key={`${m.documentId}:${i}`}
                    className="tw-mark-card"
                    title="回到对应章节"
                    onClick={() => onJump?.(m.documentId)}
                    onContextMenu={(e) =>
                      markMenu.open(e, [
                        {
                          key: "del-mark",
                          label: `删除这条${MARK_LABEL[m.type] ?? m.type}`,
                          onClick: () => askDelete(m),
                        },
                      ])
                    }
                  >
                    <div className="tw-mark-card-title">
                      {docTitle}的{FILTER_LABEL[filter]}
                      {m.type === "foreshadow" && m.recovery === true && (
                        <span className="tw-mark-done">回收处</span>
                      )}
                      {m.type === "foreshadow" && m.note === true && m.recovery !== true && (
                        <>
                          <span className="tw-mark-done">已回收</span>
                          {m.recoveredDoc && (
                            <button
                              className="tw-mark-recovered"
                              title={`跳到回收位置：${m.recoveredText ?? ""}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onJump?.(m.recoveredDoc!);
                              }}
                            >
                              → {m.recoveredText || "回收位置"}
                            </button>
                          )}
                        </>
                      )}
                    </div>
                    <div className="tw-mark-card-body">{m.text}</div>
                    {m.type === "comment" && m.note ? <div className="tw-mark-card-note">{String(m.note)}</div> : null}
                    {m.type === "status" && m.note ? <div className="tw-mark-card-note">{String(m.note)}</div> : null}
                  </div>
                );
              })
            )
          ) : (
            <>
          {totalMatch && (
            <GroupRow
              title="总纲"
              collapsed={totalCollapsed}
              onToggle={() => toggleCollapsed("total")}
              onSelect={() => setSelected("total")}
              leading={renderCheck("total")}
              active={selected === "total"}
              info={groups.length > 0 ? `${groups.length}卷` : `${documents.length}章`}
            />
          )}
          {!totalCollapsed &&
            groups.map((g) => {
              const gkey = `g:${g.id}`;
              const docs = docsOf(g.id);
              const groupVisible = matchKey(gkey) || docs.some((d) => matchKey(`c:${d.id}`));
              if (!groupVisible) return null;
              const gCollapsed = !q && collapsed.has(gkey);
              return (
                <div key={gkey}>
                  <GroupRow
                    title={g.title}
                    depth={1}
                    collapsed={gCollapsed}
                    onToggle={() => toggleCollapsed(gkey)}
                    onSelect={() => setSelected(gkey)}
                    leading={renderCheck(gkey)}
                    active={selected === gkey}
                    info={`${docs.length}章`}
                  />
                  {!gCollapsed && docs.map((d) => renderChapter(d, 2))}
                </div>
              );
            })}
          {!totalCollapsed && loose.map((d) => renderChapter(d, 1))}
          {q && order.every((k) => !matchKey(k)) && <div className="tw-empty">没有匹配「{keyword.trim()}」的大纲</div>}
            </>
          )}
        </div>
      </ListArea>

      <div className="tw-content">
        {shown.length === 0 && <div className="tw-empty">在右侧选一份大纲</div>}
        {shown.map((key) => (
          <section key={key} className="tw-outline-section">
            <div className="tw-content-head">
              <div className="tw-title">{titleOf(key)}</div>
              <div className="tw-content-tools">
                {key !== selected && (
                  <button className="tw-text-btn" title="从内容区移除" onClick={() => toggleMerged(key)}>
                    取消并入
                  </button>
                )}
              </div>
            </div>
            <RichText
              value={bodyOf(key)}
              onChange={(html) => setBody(key, html)}
              characters={characters}
              settings={settings}
              onNewCharacter={(name) => {
                // 先建条目拿 id 返回给右键菜单，正文标记 refId 一步到位（1.4.0 §2.5）
                const id = uid();
                update(withNewCharacter(planning, name, id));
                return id;
              }}
              onNewSetting={(name) => {
                const id = uid();
                update(withNewSetting(planning, name, id));
                return id;
              }}
              onAddInspiration={(text) => update(withInspiration(planning, text, currentDocId))}
              placeholder={
                key === "total"
                  ? "写全书总纲…"
                  : key.startsWith("g:")
                    ? "写这一卷的卷纲…"
                    : "写这一章的章纲…"
              }
            />
          </section>
        ))}
      </div>

      {filterMenu.menu && (
        <ContextMenu x={filterMenu.menu.x} y={filterMenu.menu.y} items={filterMenu.menu.items} onClose={filterMenu.close} />
      )}
      {markMenu.menu && (
        <ContextMenu x={markMenu.menu.x} y={markMenu.menu.y} items={markMenu.menu.items} onClose={markMenu.close} />
      )}
      {confirm.dialog}
    </div>
  );
}
