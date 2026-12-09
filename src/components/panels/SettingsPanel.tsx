// 设定面板（文档 02 第 7.4 节：与角色同一套「资料卡」框架；不做表格模式）
//
// 照蓝本：目录区 = 右上图标行 → 搜索 → 按钮行 → 分类树（可折叠、hover 出「新建设定 / 更多」）；
//         分类右键 = 提及高亮开关 / 重命名 / 新建设定 / 删除分类；设定右键 = 重命名 / 删除设定；
//         详情 = 设定名 + 分类下拉 + 富文本正文 + 提及章节。
// 设定特有：子设定无限层（用户 2026-12-07 定）。
import { useEffect, useMemo, useState } from "react";
import RichText from "../RichText";
import {
  UNCLASSIFIED_ID,
  addSubSetting,
  castCharacters,
  castSettings,
  effectiveCategoryId,
  findParentId,
  findSetting,
  flattenSettings,
  isUnclassified,
  mapSetting,
  mentionsOf,
  moveSettingRoot,
  removeSetting,
  reorderChild,
  setSettingCategoryDeep,
  uid,
} from "../../roster";
import { textToHtml } from "../../outline";
import type { Setting, SettingCategory } from "../../types";
import {
  ContextMenu,
  GroupRow,
  Icons,
  LeafRow,
  ListArea,
  MiniModal,
  SearchBox,
  useConfirm,
  useContextMenu,
  type MenuItem,
} from "./PanelKit";
import { type PanelCommonProps, widthKey, withInspiration, withNewCharacter, withNewSetting } from "./shared";

function loadWidth(swap?: boolean) {
  const raw = Number(localStorage.getItem(widthKey("tw.panel.settings.width", swap)));
  return Number.isFinite(raw) && raw >= 160 ? raw : 240;
}

/** 旧数据的内容是纯文本：按行转成段落再进富文本（同一份数据，不丢换行） */
const toHtml = (content: string) => (!content ? "" : content.includes("<") ? content : textToHtml(content));

/** 新建设定自动命名「设定 N」（递增序号，不与已有重名） */
function nextSettingName(list: Setting[]): string {
  const taken = new Set(list.map((s) => s.name));
  let n = list.length + 1;
  while (taken.has(`设定 ${n}`)) n += 1;
  return `设定 ${n}`;
}

export default function SettingsPanel({
  planning,
  update,
  markers,
  independent,
  onOpenWindow,
  onJump,
  swap,
}: PanelCommonProps) {
  const categories = planning.settingCategories ?? [];
  const roots = planning.settings ?? [];
  const all = useMemo(() => flattenSettings(roots), [roots]);
  // 右键菜单「新建角色 / 新建设定」用到的名单（设定内容区与正文完全一致）
  const characters = useMemo(() => castCharacters(planning), [planning]);
  const settings = useMemo(() => castSettings(planning), [planning]);

  const [open, setOpen] = useState(true);
  const [width, setWidth] = useState(() => loadWidth(swap));
  // 互换布局切换时换成那一份记忆宽度
  useEffect(() => setWidth(loadWidth(swap)), [swap]);
  const [keyword, setKeyword] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<"set" | "mentions">("set");
  const [collapsedCats, setCollapsedCats] = useState<Set<string>>(new Set());
  const [collapsedSets, setCollapsedSets] = useState<Set<string>>(new Set());
  const [renaming, setRenaming] = useState<{ kind: "cat" | "set"; id: string } | null>(null);
  const [toast, setToast] = useState("");
  const [cateModal, setCateModal] = useState<{ name: string; highlight: boolean } | null>(null);
  // 拖拽状态：dragId = 被拖设定；dropTarget = "b:<条目id>" 插前 / "g:<分类id>" 入组
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const menu = useContextMenu();
  // 1.5.0 C1：删除类操作统一二次确认
  const { ask, dialog } = useConfirm();

  const say = (text: string) => {
    setToast(text);
    window.setTimeout(() => setToast((t) => (t === text ? "" : t)), 2200);
  };

  const selected = selectedId ? findSetting(roots, selectedId) ?? null : null;
  const q = keyword.trim().toLowerCase();
  const matches = (s: Setting): boolean =>
    !q || s.name.toLowerCase().includes(q) || (s.content ?? "").toLowerCase().includes(q);
  // 1.5.0 A4：搜索要穿透任意层级的子设定。命中后代时父链必须保持可见，
  // 否则「孙设定命中」会因为父不匹配而整枝被裁掉（旧实现只往下看一层）。
  const matchesDeep = (s: Setting): boolean => matches(s) || (s.children ?? []).some((c) => matchesDeep(c));

  // ===== 写数据 =====
  function patchSet(id: string, patch: Partial<Setting>) {
    update({
      ...planning,
      settings: mapSetting(roots, id, (s) => {
        const next = { ...s, ...patch };
        // 根换分类时全部后代递归同步（1.4.0 §2.3：子设定分类恒等于根）
        return "categoryId" in patch ? setSettingCategoryDeep(next, next.categoryId) : next;
      }),
    });
  }

  function patchCategory(id: string, patch: Partial<SettingCategory>) {
    update({
      ...planning,
      settingCategories: categories.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    });
  }

  /**
   * 新建设定（1.4.0 §2.3/§2.4）：
   * - 子设定：categoryId 写入时即归一为所在树根的分类（不再落 undefined）；
   * - 根设定：分类组头「＋」显式传该分类；未分类组头传 UNCLASSIFIED_ID；
   *   面板按钮无参 → 跟随当前选中设定（根）的分类，没选中进未分类。不再拦截「先新建分类」。
   */
  function addSetting(categoryId?: string, parentId?: string) {
    const name = nextSettingName(all);
    if (parentId) {
      const parent = findSetting(roots, parentId);
      const inherited = parent ? effectiveCategoryId(parent, roots, categories) : undefined;
      const next: Setting = { id: uid(), name, categoryId: inherited, content: "" };
      update({ ...planning, settings: addSubSetting(roots, parentId, next) });
      setCollapsedSets((prev) => {
        const n = new Set(prev);
        n.delete(parentId);
        return n;
      });
      setSelectedId(next.id);
      setTab("set");
      return;
    }
    const cat =
      categoryId === UNCLASSIFIED_ID
        ? undefined
        : categoryId ?? (selected ? effectiveCategoryId(selected, roots, categories) : undefined);
    const next: Setting = { id: uid(), name, categoryId: cat, content: "" };
    update({ ...planning, settings: [...roots, next] });
    setSelectedId(next.id);
    setTab("set");
  }

  /** 删除设定：整棵子树一起走，确认文案里点明连带几个子设定（1.5.0 C1） */
  function removeSet(id: string) {
    const target = findSetting(roots, id);
    if (!target) return;
    const countKids = (s: Setting): number =>
      (s.children ?? []).reduce((sum, c) => sum + 1 + countKids(c), 0);
    const kids = countKids(target);
    ask({
      title: "删除设定",
      message: (
        <>
          确定删除设定「{target.name || "未命名"}」？删除后无法恢复。
          {kids > 0 && <span className="tw-confirm-sub">它的 {kids} 个子设定（含各层下级）会一并删除。</span>}
        </>
      ),
      confirmText: kids > 0 ? `删除（含 ${kids} 个子设定）` : "删除",
      onConfirm: () => {
        update({ ...planning, settings: removeSetting(roots, id) });
        if (selectedId === id) setSelectedId(null);
      },
    });
  }

  function createCategory() {
    if (!cateModal) return;
    const name = cateModal.name.trim();
    if (!name) return say("分类名称不能为空");
    const cat: SettingCategory = { id: uid(), name, highlight: cateModal.highlight };
    update({ ...planning, settingCategories: [...categories, cat] });
    setCateModal(null);
  }

  function removeCategory(id: string) {
    const count = roots.filter((s) => s.categoryId === id).length;
    if (count > 0) return say(`该分类下还有 ${count} 个设定，先移走或删除`);
    const target = categories.find((c) => c.id === id);
    ask({
      title: "删除设定分类",
      message: `确定删除分类「${target?.name ?? ""}」？删除后无法恢复（该分类下已没有设定）。`,
      onConfirm: () => update({ ...planning, settingCategories: categories.filter((c) => c.id !== id) }),
    });
  }

  // ===== 菜单 =====
  const categoryMenu = (cat: SettingCategory): MenuItem[] => [
    {
      key: "highlight",
      render: (
        <label className="tw-switch-row">
          <input
            type="checkbox"
            checked={cat.highlight}
            onChange={(e) => {
              const highlight = e.target.checked;
              patchCategory(cat.id, { highlight });
              menu.refresh(categoryMenu({ ...cat, highlight }));
            }}
          />
          <span>此分类设定在正文中的提及高亮</span>
        </label>
      ),
    },
    { key: "rename", label: "重命名", onClick: () => setRenaming({ kind: "cat", id: cat.id }) },
    { key: "add", label: "新建设定", onClick: () => addSetting(cat.id) },
    { key: "del", label: "删除设定分类", danger: true, onClick: () => removeCategory(cat.id) },
  ];

  const settingMenu = (s: Setting): MenuItem[] => [
    { key: "rename", label: "重命名", onClick: () => setRenaming({ kind: "set", id: s.id }) },
    { key: "sub", label: "新建子设定", onClick: () => addSetting(undefined, s.id) },
    { key: "del", label: "删除设定", danger: true, line: true, onClick: () => removeSet(s.id) },
  ];

  // ===== 拖拽（1.4.0 §2.2）=====
  // 根设定：跨分类 / 同分类排序，整棵子树随走；子设定：仅同父兄弟间排序，拖出父级禁止；搜索态禁拖。
  const clearDrag = () => {
    setDragId(null);
    setDropTarget(null);
  };

  const leafDragProps = (s: Setting) => {
    const fromParent = findParentId(roots, s.id);
    return {
      draggable: !q,
      onDragStart: (e: React.DragEvent) => {
        setDragId(s.id);
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", s.id);
      },
      onDragEnd: clearDrag,
      onDragOver: (e: React.DragEvent) => {
        if (!dragId || dragId === s.id) return;
        // 拖子设定时只允许落在同父兄弟上（dragover 不 preventDefault → no-drop 光标）
        if (findParentId(roots, dragId) !== fromParent) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        const key = `b:${s.id}`;
        if (dropTarget !== key) setDropTarget(key);
      },
      onDrop: (e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        const from = dragId ?? e.dataTransfer.getData("text/plain");
        clearDrag();
        if (!from || from === s.id) return;
        const dragParent = findParentId(roots, from);
        if (dragParent !== fromParent) return;
        if (fromParent) {
          update({ ...planning, settings: reorderChild(roots, fromParent, from, s.id) });
        } else {
          const target = isUnclassified(s.categoryId, categories) ? undefined : s.categoryId;
          update({ ...planning, settings: moveSettingRoot(roots, from, target, s.id) });
        }
      },
      dropHint: dropTarget === `b:${s.id}` ? ("before" as const) : null,
    };
  };

  const groupDragProps = (catKey: string) => ({
    onDragOver: (e: React.DragEvent) => {
      // 子设定不能拖进分类组（只有根可换组）
      if (!dragId || findParentId(roots, dragId) !== null) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const key = `g:${catKey}`;
      if (dropTarget !== key) setDropTarget(key);
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const from = dragId ?? e.dataTransfer.getData("text/plain");
      clearDrag();
      if (!from || findParentId(roots, from) !== null) return;
      const target = catKey === UNCLASSIFIED_ID ? undefined : catKey;
      update({ ...planning, settings: moveSettingRoot(roots, from, target, null) });
    },
    dropHint: dropTarget === `g:${catKey}` ? ("into" as const) : null,
  });

  function renderSetting(s: Setting, depth: number): JSX.Element | null {
    const hasChildren = (s.children?.length ?? 0) > 0;
    const childVisible = (s.children ?? []).some((c) => matchesDeep(c));
    if (q && !matches(s) && !childVisible) return null;
    const isCollapsed = !q && collapsedSets.has(s.id);
    return (
      <div key={s.id}>
        <LeafRow
          {...leafDragProps(s)}
          title={s.name}
          depth={depth}
          active={s.id === selectedId}
          leading={
            hasChildren ? (
              <button
                className={`tw-caret-btn${isCollapsed ? " collapsed" : ""}`}
                title={isCollapsed ? "展开" : "折叠"}
                onClick={(e) => {
                  e.stopPropagation();
                  setCollapsedSets((prev) => {
                    const n = new Set(prev);
                    if (n.has(s.id)) n.delete(s.id);
                    else n.add(s.id);
                    return n;
                  });
                }}
              >
                {Icons.expand}
              </button>
            ) : (
              <span className="tw-caret-btn placeholder" />
            )
          }
          info={hasChildren ? `${s.children!.length}子设定` : undefined}
          renaming={renaming?.kind === "set" && renaming.id === s.id}
          onRename={(name) => {
            const n = name.trim();
            if (n) patchSet(s.id, { name: n });
            setRenaming(null);
          }}
          onRenameCancel={() => setRenaming(null)}
          onClick={() => setSelectedId(s.id)}
          onDoubleClick={() => setRenaming({ kind: "set", id: s.id })}
          onContextMenu={(e) => menu.open(e, settingMenu(s))}
        />
        {!isCollapsed && (s.children ?? []).map((c) => renderSetting(c, depth + 1))}
      </div>
    );
  }

  const mentions = selected ? mentionsOf(markers, "setting", selected.id) : [];

  return (
    <div className={`tw-panel set${independent ? " independent" : ""}`}>
      <ListArea
        swap={swap}
        open={open}
        onToggle={() => setOpen((v) => !v)}
        width={width}
        minWidth={160}
        onResize={(w) => {
          setWidth(w);
          localStorage.setItem(widthKey("tw.panel.settings.width", swap), String(w));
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
        <SearchBox value={keyword} onChange={setKeyword} placeholder="搜索设定" />

        <div className="tw-list-buttons">
          <button className="tw-btn" onClick={() => addSetting()}>
            新建设定
          </button>
          <button className="tw-btn" onClick={() => setCateModal({ name: "", highlight: true })}>
            新建分类
          </button>
          {/* 设定提取已按用户要求取消 */}
        </div>

        <div className="tw-tree">
          {categories.map((cat) => {
            const list = roots.filter((s) => s.categoryId === cat.id);
            const visible = list.filter((s) => matchesDeep(s));
            if (q && visible.length === 0) return null;
            const isCollapsed = !q && collapsedCats.has(cat.id);
            return (
              <div key={cat.id}>
                <GroupRow
                  {...groupDragProps(cat.id)}
                  title={cat.name}
                  collapsed={isCollapsed}
                  onToggle={() =>
                    setCollapsedCats((prev) => {
                      const n = new Set(prev);
                      if (n.has(cat.id)) n.delete(cat.id);
                      else n.add(cat.id);
                      return n;
                    })
                  }
                  onContextMenu={(e) => menu.open(e, categoryMenu(cat))}
                  leading={<span className="tw-color-dot" style={{ background: "var(--setting)" }} />}
                  info={`${list.length}个`}
                  renaming={renaming?.kind === "cat" && renaming.id === cat.id}
                  onRename={(name) => {
                    const n = name.trim();
                    if (n) patchCategory(cat.id, { name: n });
                    setRenaming(null);
                  }}
                  onRenameCancel={() => setRenaming(null)}
                  actions={
                    <>
                      <button className="tw-row-op" title="新建设定" onClick={() => addSetting(cat.id)}>
                        {Icons.plus}
                      </button>
                      <button className="tw-row-op" title="更多" onClick={(e) => menu.open(e, categoryMenu(cat))}>
                        {Icons.more}
                      </button>
                    </>
                  }
                />
                {!isCollapsed && list.map((s) => renderSetting(s, 1))}
              </div>
            );
          })}
          {(() => {
            // 未分类系统组（1.4.0）：常驻树底、空组也显示；不可删不可改名；可接收拖入
            const loose = roots.filter((s) => isUnclassified(s.categoryId, categories));
            const visible = loose.filter((s) => matchesDeep(s));
            if (q && visible.length === 0) return null;
            const key = UNCLASSIFIED_ID;
            const isCollapsed = !q && collapsedCats.has(key);
            return (
              <div key={key}>
                <GroupRow
                  {...groupDragProps(key)}
                  title="未分类"
                  collapsed={isCollapsed}
                  onToggle={() =>
                    setCollapsedCats((prev) => {
                      const next = new Set(prev);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    })
                  }
                  onContextMenu={(e) =>
                    menu.open(e, [{ key: "add", label: "新建设定", onClick: () => addSetting(UNCLASSIFIED_ID) }])
                  }
                  leading={<span className="tw-color-dot" style={{ background: "var(--text-dim)" }} />}
                  info={`${loose.length}个`}
                  actions={
                    <button className="tw-row-op" title="新建设定（未分类）" onClick={() => addSetting(UNCLASSIFIED_ID)}>
                      {Icons.plus}
                    </button>
                  }
                />
                {!isCollapsed && visible.map((s) => renderSetting(s, 1))}
              </div>
            );
          })()}
          {all.length === 0 && <div className="tw-empty">还没有设定</div>}
          {q && all.every((s) => !matchesDeep(s)) && <div className="tw-empty">没有匹配「{keyword.trim()}」的设定</div>}
        </div>
      </ListArea>

      <div className="tw-content">
        {!selected ? (
          <div className="tw-empty">在右侧选一条设定</div>
        ) : (
          <>
            <div className="tw-content-head">
              <div className="tw-title" title="设定名">
                {selected.name}
              </div>
              <div className="tw-content-tools">
                {findParentId(roots, selected.id) ? (
                  // 子设定没有独立分类（R6 拍板）：只读展示继承的分类，换组请动根设定
                  <span className="tw-select tw-select-readonly" title="子设定跟随上级分类（改分类请选根设定）">
                    {categories.find((cat) => cat.id === effectiveCategoryId(selected, roots, categories))?.name ?? "未分类"}
                  </span>
                ) : (
                  <select
                    className="tw-select"
                    value={isUnclassified(selected.categoryId, categories) ? "" : selected.categoryId}
                    title="所属分类"
                    onChange={(e) => patchSet(selected.id, { categoryId: e.target.value || undefined })}
                  >
                    <option value="">未分类</option>
                    {categories.map((cat) => (
                      <option key={cat.id} value={cat.id}>
                        {cat.name}
                      </option>
                    ))}
                  </select>
                )}
                {/* 完善类 AI 已按用户要求移除；#7 起目录收放只留接缝开关，头部不放 X / 箭头 */}
              </div>
            </div>

            <div className="tw-tabs">
              <button className={tab === "set" ? "active" : ""} onClick={() => setTab("set")}>
                设定
              </button>
              <button className={tab === "mentions" ? "active" : ""} onClick={() => setTab("mentions")}>
                提及章节{mentions.length > 0 ? `（${mentions.length}）` : ""}
              </button>
            </div>

            {tab === "mentions" ? (
              <div className="tw-mentions">
                {mentions.map((m) => (
                  <button key={m.documentId} className="tw-mention-row" onClick={() => onJump?.(m.documentId)}>
                    <span className="tw-row-title">{m.documentTitle}</span>
                    <span className="tw-row-info">{m.count} 处</span>
                  </button>
                ))}
                {mentions.length === 0 && (
                  <div className="tw-empty">正文里还没有出现过这个名字（名字写进正文后自动统计）</div>
                )}
              </div>
            ) : (
              <RichText
                value={toHtml(selected.content ?? "")}
                onChange={(html) => patchSet(selected.id, { content: html })}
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
                onAddInspiration={(text) => update(withInspiration(planning, text))}
                placeholder="写这条设定的内容…"
              />
            )}
          </>
        )}
      </div>

      {menu.menu && <ContextMenu x={menu.menu.x} y={menu.menu.y} items={menu.menu.items} onClose={menu.close} />}

      {cateModal && (
        <MiniModal title="新建分类" onClose={() => setCateModal(null)}>
          <label className="tw-field">
            <span>分类名称</span>
            <input
              className="tw-input"
              autoFocus
              maxLength={20}
              value={cateModal.name}
              placeholder="如：世界观 / 势力 / 道具"
              onChange={(e) => setCateModal({ ...cateModal, name: e.target.value })}
              onKeyDown={(e) => e.key === "Enter" && createCategory()}
            />
          </label>
          <label className="tw-switch-row">
            <input
              type="checkbox"
              checked={cateModal.highlight}
              onChange={(e) => setCateModal({ ...cateModal, highlight: e.target.checked })}
            />
            <span>此分类设定在正文中的提及高亮</span>
          </label>
          <div className="tw-modal-ops">
            <button className="tw-btn" onClick={() => setCateModal(null)}>
              取消
            </button>
            <button className="tw-btn primary" onClick={createCategory}>
              保存
            </button>
          </div>
        </MiniModal>
      )}

      {dialog}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
