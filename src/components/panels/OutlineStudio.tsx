// 大纲独立窗：左侧目录 + 右侧「导图 / 文本」双模式
//
// 树是唯一主数据（planning.outline.trees），根固定不入库；导图向右展开，文本模式是树的视图。
// 节点标记与大纲正文选字标记同源；章节正文的伏笔/批注/状态只作为挂靠信息显示在根节点旁。
import { useEffect, useMemo, useRef, useState } from "react";
import {
  addOutlineNode,
  bodyIsEmpty,
  clearOutlineMarks,
  editOutlineNode,
  findOutlineNode,
  moveOutlineNode,
  normalizeOutline,
  removeOutlineNode,
  setOutlineMark,
  setOutlineTree,
  shiftOutlineNode,
  treeOf,
  OUTLINE_MAX_DEPTH,
} from "../../outline";
import type { DocumentSummary, Marker, ManuscriptGroup, OutlineMark, OutlineTreeNode, Planning } from "../../types";
import { ContextMenu, GroupRow, LeafRow, ListArea, MiniModal, SearchBox, useConfirm } from "./PanelKit";
import OutlineGraph from "./OutlineGraph";

interface Props {
  projectId: string;
  groups: ManuscriptGroup[];
  documents: DocumentSummary[];
  planning: Planning;
  update: (next: Planning) => void;
  markers: Marker[];
  currentDocId?: string | null;
}

type Mode = "graph" | "text";
/** 需要输入内容的三种标记；伏笔回收单独一档（选列表，不输文字） */
type MarkKind = "foreshadow" | "comment" | "status";
type MarkPrompt = MarkKind | "recover";

interface Pending {
  id: string;
  label: string;
  /** 同一棵树内的节点 id（可改写标记）；为空说明来自章节正文，只能记录回收位置 */
  nodeId?: string;
}

const MARK_LABEL: Record<string, string> = { foreshadow: "伏笔", comment: "批注", status: "状态" };
// 1.6.0 #10：层级色收编进 :root（--outline-level-1..5），DOM 内联直接引用变量，换肤自动跟随
const LEVEL_COLORS = [
  "var(--outline-level-1)",
  "var(--outline-level-2)",
  "var(--outline-level-3)",
  "var(--outline-level-4)",
  "var(--outline-level-5)",
];

function depthList(nodes: OutlineTreeNode[], depth = 1): { node: OutlineTreeNode; depth: number }[] {
  const out: { node: OutlineTreeNode; depth: number }[] = [];
  for (const n of nodes) {
    out.push({ node: n, depth });
    out.push(...depthList(n.children ?? [], depth + 1));
  }
  return out;
}

export default function OutlineStudio({ groups, documents, planning, update, markers, currentDocId }: Props) {
  const outline = useMemo(() => normalizeOutline(planning.outline), [planning.outline]);
  const [selected, setSelected] = useState<string>("total");
  const [mode, setMode] = useState<Mode>("graph");
  const [keyword, setKeyword] = useState("");
  const [dirOpen, setDirOpen] = useState(true);
  const [dirWidth, setDirWidth] = useState(() => {
    const raw = Number(localStorage.getItem("tw.studio.dirWidth"));
    return Number.isFinite(raw) && raw >= 130 ? raw : 240;
  });
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<{ x: number; y: number; nodeId: string } | null>(null);
  /**
   * 1.5.0 B5（P0）：弹窗必须自带目标节点，不能依赖 menu。
   *
   * 缺陷现场：ContextMenu 的 onClick 是 `onClose(); it.onClick();` —— 先 setMenu(null)
   * 再 setPrompt(...)。重渲染后弹窗「保存」调用的 applyMark 闭包里 menu 已是 null，
   * 首行 `if (!menu) return` 直接早退：既不落库也不关弹窗，全程静默。
   * 「新建节点」走独立 newNode state 所以只有它正常 —— 这就是对照证据。
   */
  const [prompt, setPrompt] = useState<{ type: MarkPrompt; nodeId: string } | null>(null);
  const [promptText, setPromptText] = useState("");
  const [dragId, setDragId] = useState<string | null>(null);
  const [newNode, setNewNode] = useState<{ parentId: string | null; text: string } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const { ask, dialog } = useConfirm();

  useEffect(() => {
    if (currentDocId) setSelected(`c:${currentDocId}`);
  }, [currentDocId]);

  useEffect(() => () => window.clearTimeout(toastTimer.current), []);
  const showToast = (t: string) => {
    setToast(t);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2000);
  };

  const titleOf = (key: string) => {
    if (key === "total") return "总纲";
    if (key.startsWith("g:")) return groups.find((g) => g.id === key.slice(2))?.title ?? "（已删除的卷）";
    return documents.find((d) => d.id === key.slice(2))?.title ?? "（已删除的章）";
  };
  const bodyOf = (key: string) => {
    if (key === "total") return outline.total ?? "";
    if (key.startsWith("g:")) return outline.groups?.[key.slice(2)] ?? "";
    return outline.chapters?.[key.slice(2)] ?? "";
  };
  const nodes = useMemo(() => treeOf(outline, selected, bodyOf(selected)), [outline, selected]);
  const flat = useMemo(() => depthList(nodes), [nodes]);

  function commit(next: OutlineTreeNode[]) {
    update({ ...planning, outline: setOutlineTree(outline, selected, next) });
  }

  const q = keyword.trim().toLowerCase();
  const docsOf = (gid: string) => documents.filter((d) => d.group_id === gid);
  const loose = documents.filter((d) => !groups.some((g) => g.id === d.group_id));
  const markedDoc = (id: string) => (markers ?? []).some((m) => m.documentId === id && ["foreshadow", "comment", "status"].includes(m.type));

  // 章节正文挂靠的标记（不进树、不参与拖拽）
  const attached = useMemo(
    () => (markers ?? []).filter((m) => m.documentId === selected.slice(2) && !selected.startsWith("g:") && selected !== "total"),
    [markers, selected],
  );

  const pending = useMemo<Pending[]>(() => {
    const out: Pending[] = [];
    const collect = (list: OutlineTreeNode[]) => {
      for (const n of list) {
        const f = (n.marks ?? []).find((m) => m.type === "foreshadow");
        if (f && !f.resolved) out.push({ id: n.id, label: n.text || "空", nodeId: n.id });
        collect(n.children ?? []);
      }
    };
    collect(nodes);
    for (const m of markers ?? []) {
      // recovery=true 是填坑处（1.4.0 #5），不是待回收的坑
      if (m.type === "foreshadow" && m.note !== true && m.recovery !== true) {
        out.push({ id: `body:${m.documentId}:${m.text}`, label: `${m.documentTitle} · ${m.text}` });
      }
    }
    return out;
  }, [nodes, markers]);

  /** 打开标记弹窗：把目标节点一起存进 prompt，脱离 menu 生命周期（1.5.0 B5）。 */
  function openPrompt(type: MarkPrompt, nodeId: string) {
    setPromptText("");
    setPrompt({ type, nodeId });
  }

  function applyMark(type: MarkPrompt, text: string, nodeId: string) {
    if (!nodeId || type === "recover") return;
    // 批注 / 状态必须有内容，空字符串等于打了个看不见的标记
    if (type !== "foreshadow" && !text.trim()) {
      showToast(type === "comment" ? "批注内容不能为空" : "状态标签不能为空");
      return;
    }
    const mark: OutlineMark =
      type === "foreshadow"
        ? // 伏笔直接打标：节点文字就是伏笔内容，不再多问一遍（1.5.0 B5 口径）。
          // text 仍写进去：大纲面板 / 提及列表读的是 mark.text，丢了就只剩一个「伏」字。
          { type, resolved: false, text: text || findOutlineNode(nodes, nodeId)?.text || "" }
        : { type, text };
    commit(setOutlineMark(nodes, nodeId, mark));
    setMenu(null);
    setPrompt(null);
    setPromptText("");
    showToast(type === "foreshadow" ? "已标记伏笔" : `已标记${MARK_LABEL[type]}`);
  }

  function applyRecover(item: Pending, nodeId: string) {
    if (!nodeId) return;
    let next = nodes;
    if (item.nodeId) {
      next = setOutlineMark(next, item.nodeId, {
        type: "foreshadow",
        resolved: true,
        recoveredText: findOutlineNode(next, nodeId)?.text ?? "空",
        recoveredAt: selected,
      });
    }
    next = setOutlineMark(next, nodeId, {
      type: "foreshadow",
      resolved: false,
      recoveredText: item.label,
      recoveredAt: item.nodeId ? selected : item.id.split(":")[1],
    });
    commit(next);
    setMenu(null);
    setPrompt(null);
    showToast("已回收伏笔");
  }

  /** 删除节点（含下级）：不可恢复且连带子树，先确认（1.5.0 C1） */
  function doDelete(id: string) {
    const target = findOutlineNode(nodes, id);
    setMenu(null);
    if (!target) return;
    const countKids = (list: OutlineTreeNode[]): number =>
      list.reduce((n, k) => n + 1 + countKids(k.children ?? []), 0);
    const kids = countKids(target.children ?? []);
    ask({
      title: "删除节点",
      message: (
        <>
          确定删除节点「{target.text || "空"}」？删除后无法恢复。
          {kids > 0 && <span className="tw-confirm-sub">它的 {kids} 个下级节点会一并删除。</span>}
        </>
      ),
      confirmText: kids > 0 ? `删除（含 ${kids} 个下级）` : "删除",
      onConfirm: () => commit(removeOutlineNode(nodes, id)),
    });
  }

  /** 清除标记：只清当前节点，不动文字与下级（1.5.0 A3） */
  function doClearMarks(id: string) {
    commit(clearOutlineMarks(nodes, id));
    setMenu(null);
    showToast("已清除该节点的标记");
  }

  function drop(targetId: string, mode: "child" | "before" | "after") {
    if (!dragId) return;
    const next = moveOutlineNode(nodes, dragId, targetId, mode);
    if (next === nodes) showToast("已到最底层或不能拖进自己的子级");
    commit(next);
    setDragId(null);
  }

  function addSibling(id: string) {
    const hit = findOutlineNode(nodes, id);
    const parent = flat.find((f) => f.node.children?.some((c) => c.id === id));
    if (!hit) return;
    if (parent) {
      const kids = parent.node.children ?? [];
      const at = kids.findIndex((k) => k.id === id) + 1;
      const inserted = [...kids.slice(0, at), { id: crypto.randomUUID(), text: "", children: [], marks: [] }, ...kids.slice(at)];
      commit(editOutlineNode(nodes, parent.node.id, parent.node.text).map((n) => (n.id === parent.node.id ? { ...n, children: inserted } : n)));
      showToast("已新建同级节点");
    } else {
      commit(addOutlineNode(nodes, null, ""));
    }
    void hit;
  }

  const nodeMenu = menu
    ? menu.nodeId === "__outline_root__"
      ? [
          { key: "child", label: "新建下级节点", onClick: () => setNewNode({ parentId: null, text: "" }) },
          { key: "tip", label: "根节点跟随标题，不可改名 / 删除", disabled: true },
        ]
      : [
        { key: "child", label: "新建下级节点", onClick: () => setNewNode({ parentId: menu.nodeId, text: "" }) },
        { key: "sibling", label: "新建同级节点", onClick: () => addSibling(menu.nodeId) },
        { key: "line", label: "", line: true, disabled: true },
        { key: "foreshadow", label: "标记伏笔", onClick: () => applyMark("foreshadow", "", menu.nodeId) },
        { key: "recover", label: "伏笔回收", onClick: () => openPrompt("recover", menu.nodeId) },
        { key: "comment", label: "标记批注", onClick: () => openPrompt("comment", menu.nodeId) },
        { key: "status", label: "标记状态", onClick: () => openPrompt("status", menu.nodeId) },
        { key: "clear", label: "清除标记", onClick: () => doClearMarks(menu.nodeId) },
        { key: "line2", label: "", line: true, disabled: true },
        { key: "delete", label: "删除节点（含下级）", danger: true, onClick: () => doDelete(menu.nodeId) },
      ]
    : [];

  return (
    <div className="os-studio">
      <ListArea
        open={dirOpen}
        onToggle={() => setDirOpen((v) => !v)}
        width={dirWidth}
        minWidth={130}
        onResize={(w) => {
          setDirWidth(w);
          localStorage.setItem("tw.studio.dirWidth", String(w));
        }}
      >
        <SearchBox value={keyword} onChange={setKeyword} placeholder="搜索大纲" />
        <div className="tw-list-buttons">
          <button className="tw-text-btn" title="在总纲上新建节点" onClick={() => { setSelected("total"); setNewNode({ parentId: null, text: "" }); }}>新建</button>
        </div>
        <div className="tw-tree">
          {(!q || "总纲".includes(q)) && (
            <GroupRow title="总纲" active={selected === "total"} onSelect={() => setSelected("total")} info={bodyIsEmpty(outline.total) ? undefined : "有内容"} />
          )}
          {groups.map((g) => {
            const gkey = `g:${g.id}`;
            const docs = docsOf(g.id);
            const collapsedNow = collapsed.has(gkey);
            return (
              <div key={gkey}>
                <GroupRow
                  title={g.title}
                  depth={1}
                  collapsed={collapsedNow}
                  active={selected === gkey}
                  onToggle={() => setCollapsed((prev) => { const n = new Set(prev); n.has(gkey) ? n.delete(gkey) : n.add(gkey); return n; })}
                  onSelect={() => setSelected(gkey)}
                  info={`${docs.length}章`}
                />
                {!collapsedNow && docs.map((d) => (
                  <LeafRow
                    key={d.id}
                    title={d.title}
                    depth={2}
                    active={selected === `c:${d.id}`}
                    onClick={() => setSelected(`c:${d.id}`)}
                    extra={markedDoc(d.id) ? <span className="os-dir-mark" title="这一章有标记">•</span> : undefined}
                  />
                ))}
              </div>
            );
          })}
          {loose.map((d) => (
            <LeafRow key={d.id} title={d.title} depth={1} active={selected === `c:${d.id}`} onClick={() => setSelected(`c:${d.id}`)} />
          ))}
        </div>
      </ListArea>

      <div className="os-main">
        <div className="os-head">
          <span className="os-title">{titleOf(selected)}</span>
          <div className="os-mode">
            <button className={mode === "graph" ? "active" : ""} onClick={() => setMode("graph")}>导图</button>
            <button className={mode === "text" ? "active" : ""} onClick={() => setMode("text")}>文本模式 ▾</button>
          </div>
          <button className="os-new" title="在根节点下新建一级节点" onClick={() => setNewNode({ parentId: null, text: "" })}>＋ 新建</button>
        </div>

        {mode === "graph" ? (
          <OutlineGraph
            nodes={nodes}
            rootTitle={titleOf(selected)}
            attachedCount={attached.length}
            onChange={commit}
            onNodeMenu={(x, y, nodeId) => setMenu({ x, y, nodeId })}
            onToast={showToast}
          />
        ) : (
          <div className="os-text-wrap">
            <div className="os-text">
              {attached.length > 0 && (
                <div className="os-attached-row" title="章节正文的挂靠标记，只读，不参与导图结构调整">
                  <span>挂靠标记（来自章节正文）：</span>
                  {attached.map((m, i) => (
                    <span key={i} className={`os-node-mark ${m.type}`} title={String(m.note ?? m.text)}>
                      {MARK_LABEL[m.type] ?? m.type} · {m.text}
                    </span>
                  ))}
                </div>
              )}
              {flat.map(({ node, depth }, i) => {
                const marks = node.marks ?? [];
                const prevDepth = i > 0 ? flat[i - 1].depth : 0;
                const nextDepth = i < flat.length - 1 ? flat[i + 1].depth : 0;
                return (
                  <div
                    key={node.id}
                    className={`os-row${depth === 1 && i > 0 ? " group-gap" : ""}${depth === 5 && nextDepth <= 5 ? " last-gap" : ""}`}
                    style={{ paddingLeft: 12 + (depth - 1) * 28 }}
                    draggable
                    onDragStart={() => setDragId(node.id)}
                    onDragEnd={() => setDragId(null)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      const r = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
                      drop(node.id, e.clientY < r.top + r.height / 2 ? "before" : "after");
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu({ x: e.clientX, y: e.clientY, nodeId: node.id });
                    }}
                  >
                    <span className="os-level" style={{ color: LEVEL_COLORS[(depth - 1) % LEVEL_COLORS.length] }} title={`${depth} 级节点`}>
                      {depth}
                    </span>
                    <input
                      className={`os-row-input${depth <= 4 ? " major" : ""}${marks.some((m) => m.type === "foreshadow") ? " foreshadow" : ""}`}
                      value={node.text}
                      placeholder="空"
                      onChange={(e) => commit(editOutlineNode(nodes, node.id, e.target.value))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addSibling(node.id);
                        } else if (e.key === "Tab") {
                          e.preventDefault();
                          commit(shiftOutlineNode(nodes, node.id, e.shiftKey ? -1 : 1));
                        }
                      }}
                    />
                    {marks.map((m, i2) => (
                      <span key={i2} className={`os-node-mark ${m.type}`} title={m.text || MARK_LABEL[m.type]}>
                        {m.type === "foreshadow" ? (m.resolved ? "已回收" : "伏") : m.type === "comment" ? "批" : "状"}
                      </span>
                    ))}
                    <span className="os-row-ops">
                      <button title="新建下级节点" onClick={() => setNewNode({ parentId: node.id, text: "" })}>＋下级</button>
                      <button title="升一级（Shift+Tab）" disabled={depth <= 1} onClick={() => commit(shiftOutlineNode(nodes, node.id, -1))}>↑</button>
                      <button title="降一级（Tab）" disabled={depth >= OUTLINE_MAX_DEPTH || prevDepth < depth - 1} onClick={() => commit(shiftOutlineNode(nodes, node.id, 1))}>↓</button>
                      <button title="删除节点" onClick={() => doDelete(node.id)}>✕</button>
                    </span>
                  </div>
                );
              })}
            </div>
            <div className="os-help">
              <div className="os-help-title">操作提示（层级由导图树决定，改文字不会掉级）</div>
              <div><b>Enter</b> 在当前节点后新建同级；<b>Tab</b> 降一级；<b>Shift+Tab</b> 升一级（连按可回到 1 级）</div>
              <div><b>鼠标</b>：每行右侧「＋下级 / ↑ / ↓ / ✕」新建下级、升级、降级、删除；拖动整行到目标行上半 = 插到它前面，下半 = 插到它后面</div>
              <div><b>导图</b>：双击节点改名，拖到别的节点上成为它的下级；右键节点可打伏笔 / 回收 / 批注 / 状态标记</div>
              <div><b>画布</b>：和脑图一样，滚轮缩放、拖空白处平移，右下角可适应窗口 / 放大 / 缩小；悬停或选中节点有「＋」建下级 / 同级</div>
              <div>根（{titleOf(selected)}）固定不可改；最多 5 层子节点；不允许跨章拖动</div>
            </div>
          </div>
        )}
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={nodeMenu} onClose={() => setMenu(null)} />}

      {prompt && (
        <MiniModal title={prompt.type === "recover" ? "伏笔回收" : `新建${MARK_LABEL[prompt.type]}`} onClose={() => setPrompt(null)}>
          {prompt.type === "recover" ? (
            <div className="os-recover">
              <div className="tw-set-hint">选择要回收的伏笔；回收位置 = 当前节点「{findOutlineNode(nodes, prompt.nodeId)?.text || "空"}」</div>
              {pending.length === 0 && <div className="tw-empty">还没有待回收的伏笔</div>}
              {pending.map((p) => (
                <button key={p.id} className="os-recover-item" onClick={() => applyRecover(p, prompt.nodeId)}>{p.label}</button>
              ))}
            </div>
          ) : (
            <div className="os-prompt">
              <input
                autoFocus
                className="tw-input"
                value={promptText}
                placeholder={prompt.type === "comment" ? "批注内容（必填）" : "状态标签（必填）"}
                onChange={(e) => setPromptText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") applyMark(prompt.type, promptText.trim(), prompt.nodeId);
                  if (e.key === "Escape") setPrompt(null);
                }}
              />
              <button className="tw-btn primary" onClick={() => applyMark(prompt.type, promptText.trim(), prompt.nodeId)}>保存</button>
            </div>
          )}
        </MiniModal>
      )}

      {newNode && (
        <MiniModal title="新建节点" onClose={() => setNewNode(null)}>
          <div className="os-prompt">
            <input
              autoFocus
              className="tw-input"
              value={newNode.text}
              placeholder="节点文字（可留空，显示「空」）"
              onChange={(e) => setNewNode({ ...newNode, text: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  commit(addOutlineNode(nodes, newNode.parentId, newNode.text));
                  setNewNode(null);
                }
              }}
            />
            <button
              className="tw-btn primary"
              onClick={() => {
                commit(addOutlineNode(nodes, newNode.parentId, newNode.text));
                setNewNode(null);
              }}
            >
              新建
            </button>
          </div>
        </MiniModal>
      )}

      {dialog}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
