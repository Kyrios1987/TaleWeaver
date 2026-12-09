// 角色面板（文档 02 第 7.3 节：分类树 + 角色列表 + 详情卡；独立窗内可切「文本 / 表格」）
//
// 照蓝本：目录区 = 右上图标行 → 搜索 → 按钮行 → 分类树（可折叠、hover 出「新建角色 / 更多」）；
//         分类右键 = 提及高亮开关 + 分类色 / 重命名 / 新建角色 / 删除分类；角色右键 = 重命名 / 删除角色；
//         详情 = 角色名 + 分类下拉 + 视图切换 + 属性卡列表 + 「新建角色属性」（8 字上限）。
// 内容按我们文档：称谓表、背景 / 性格 / 外貌 / 其他、当前状态、提及章节、字段可扩展；不做头像。
import { useEffect, useMemo, useState } from "react";
import { CATEGORY_COLORS } from "../../marks";
import { UNCLASSIFIED_ID, castCharacters, isUnclassified, mentionsOf, moveCharacter, uid } from "../../roster";
import type { Alias, AliasType, Character, CharacterCategory, Planning } from "../../types";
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
import { type PanelCommonProps, widthKey } from "./shared";

export const DEFAULT_CHARACTER_COLUMNS = ["背景", "性格", "外貌", "其他"];
const ALIAS_TYPES: AliasType[] = ["本名", "昵称", "尊称", "化名", "绰号", "代号", "编号", "自定义"];

function loadWidth(swap?: boolean) {
  const raw = Number(localStorage.getItem(widthKey("tw.panel.characters.width", swap)));
  return Number.isFinite(raw) && raw >= 160 ? raw : 240;
}

/** 新建角色自动命名「角色 N」（递增序号，不与已有重名） */
function nextRoleName(list: Character[]): string {
  let n = list.length + 1;
  const taken = new Set(list.map((c) => c.name));
  while (taken.has(`角色 ${n}`)) n += 1;
  return `角色 ${n}`;
}

export default function CharactersPanel({
  planning,
  update,
  markers,
  independent,
  onOpenWindow,
  onJump,
  onExtract,
  swap,
}: PanelCommonProps) {
  const categories = planning.characterCategories ?? [];
  const characters = useMemo(() => castCharacters(planning), [planning]);
  const columns = planning.characterColumns ?? DEFAULT_CHARACTER_COLUMNS;
  const customColumns = columns.filter((c) => !DEFAULT_CHARACTER_COLUMNS.includes(c));

  const [open, setOpen] = useState(true);
  const [width, setWidth] = useState(() => loadWidth(swap));
  // 互换布局切换时换成那一份记忆宽度
  useEffect(() => setWidth(loadWidth(swap)), [swap]);
  const [keyword, setKeyword] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<"role" | "mentions">("role");
  const [view, setView] = useState<"text" | "table">("text");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [renaming, setRenaming] = useState<{ kind: "cat" | "char"; id: string } | null>(null);
  const [newAttr, setNewAttr] = useState("");
  const [toast, setToast] = useState("");
  const [cateModal, setCateModal] = useState<{ name: string; color: string; highlight: boolean } | null>(null);
  // 拖拽状态（照卷章树模式）：dragId = 被拖角色；dropTarget = "b:<条目id>" 插前 / "g:<分类id>" 入组
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const menu = useContextMenu();
  // 1.5.0 C1：删除类操作统一二次确认
  const { ask, dialog } = useConfirm();

  const say = (text: string) => {
    setToast(text);
    window.setTimeout(() => setToast((t) => (t === text ? "" : t)), 2200);
  };

  const selected = characters.find((c) => c.id === selectedId) ?? null;
  const q = keyword.trim().toLowerCase();
  const matches = (c: { name: string; aliases: Alias[] }) =>
    !q || c.name.toLowerCase().includes(q) || (c.aliases ?? []).some((a) => a.text.toLowerCase().includes(q));

  // ===== 写数据 =====
  function patchChar(id: string, patch: Partial<Character>) {
    update({
      ...planning,
      characters: (planning.characters ?? []).map((c) => (c.id === id ? { ...c, ...patch } : c)),
    });
  }

  function patchCategory(id: string, patch: Partial<CharacterCategory>) {
    update({
      ...planning,
      characterCategories: categories.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    });
  }

  /**
   * 新建角色（1.4.0 §2.4）：分类组头「＋」显式传该分类；未分类组头传 UNCLASSIFIED_ID；
   * 面板「新建角色」按钮无参 → 跟随当前选中角色的分类，没选中进未分类。不再拦截「先新建分类」。
   */
  function addCharacter(categoryId?: string) {
    const cat =
      categoryId === UNCLASSIFIED_ID
        ? undefined
        : categoryId ??
          (selected && !isUnclassified(selected.categoryId, categories) ? selected.categoryId : undefined);
    const name = nextRoleName(planning.characters ?? []);
    const next: Character = { id: uid(), name, categoryId: cat, aliases: [{ text: name, type: "本名" }], fields: {} };
    update({ ...planning, characters: [...(planning.characters ?? []), next] });
    setSelectedId(next.id);
    setTab("role");
  }

  /** 删除角色：先确认（1.5.0 C1），正文里已有的提及标记不受影响 */
  function removeCharacter(id: string) {
    const target = characters.find((c) => c.id === id);
    if (!target) return;
    const mentionsCount = mentionsOf(markers, "character", id).length;
    ask({
      title: "删除角色",
      message: (
        <>
          确定删除角色「{target.name || "未命名"}」？它的称谓与全部属性会一并删除，删除后无法恢复。
          {mentionsCount > 0 && (
            <span className="tw-confirm-sub">正文里已有的 {mentionsCount} 处提及标记会保留，只是不再关联到角色卡。</span>
          )}
        </>
      ),
      onConfirm: () => {
        update({ ...planning, characters: (planning.characters ?? []).filter((c) => c.id !== id) });
        if (selectedId === id) setSelectedId(null);
      },
    });
  }

  function createCategory() {
    if (!cateModal) return;
    const name = cateModal.name.trim();
    if (!name) return say("分类名称不能为空");
    const cat: CharacterCategory = { id: uid(), name, color: cateModal.color, highlight: cateModal.highlight };
    update({ ...planning, characterCategories: [...categories, cat] });
    setCateModal(null);
  }

  function removeCategory(id: string) {
    const count = (planning.characters ?? []).filter((c) => c.categoryId === id).length;
    if (count > 0) return say(`该分类下还有 ${count} 个角色，先移走或删除`);
    const target = categories.find((c) => c.id === id);
    ask({
      title: "删除角色分类",
      message: `确定删除分类「${target?.name ?? ""}」？删除后无法恢复（该分类下已没有角色）。`,
      onConfirm: () => update({ ...planning, characterCategories: categories.filter((c) => c.id !== id) }),
    });
  }

  function addColumn() {
    const name = newAttr.trim().slice(0, 8);
    if (!name) return;
    if (columns.includes(name)) return say("已有同名字段");
    update({ ...planning, characterColumns: [...columns, name] });
    setNewAttr("");
  }

  // ===== 拖拽（1.4.0 §2.2：拖到条目上 = 插到它前面；拖到组头 = 移入该组末尾；搜索态禁拖）=====
  const clearDrag = () => {
    setDragId(null);
    setDropTarget(null);
  };

  const leafDragProps = (c: Character) => ({
    draggable: !q,
    onDragStart: (e: React.DragEvent) => {
      setDragId(c.id);
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", c.id);
    },
    onDragEnd: clearDrag,
    onDragOver: (e: React.DragEvent) => {
      if (!dragId || dragId === c.id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const key = `b:${c.id}`;
      if (dropTarget !== key) setDropTarget(key);
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const from = dragId ?? e.dataTransfer.getData("text/plain");
      clearDrag();
      if (!from || from === c.id) return;
      const target = isUnclassified(c.categoryId, categories) ? undefined : c.categoryId;
      update({ ...planning, characters: moveCharacter(planning.characters ?? [], from, target, c.id) });
    },
    dropHint: dropTarget === `b:${c.id}` ? ("before" as const) : null,
  });

  const groupDragProps = (catKey: string) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!dragId) return;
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
      if (!from) return;
      const target = catKey === UNCLASSIFIED_ID ? undefined : catKey;
      update({ ...planning, characters: moveCharacter(planning.characters ?? [], from, target, null) });
    },
    dropHint: dropTarget === `g:${catKey}` ? ("into" as const) : null,
  });

  // ===== 菜单 =====
  function categoryMenu(cat: CharacterCategory): MenuItem[] {
    return [
      {
        key: "highlight",
        render: (
          <div className="tw-cate-switch">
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
              <span>此分类角色在正文中的提及高亮</span>
            </label>
            <div className="tw-swatch-row">
              {CATEGORY_COLORS.map((color) => (
                <button
                  key={color}
                  className={`tw-swatch${cat.color === color ? " active" : ""}`}
                  style={{ background: color }}
                  title={color}
                  onClick={() => {
                    patchCategory(cat.id, { color });
                    menu.refresh(categoryMenu({ ...cat, color }));
                  }}
                />
              ))}
            </div>
          </div>
        ),
      },
      { key: "rename", label: "重命名", onClick: () => setRenaming({ kind: "cat", id: cat.id }) },
      { key: "add", label: "新建角色", onClick: () => addCharacter(cat.id) },
      { key: "del", label: "删除角色分类", danger: true, onClick: () => removeCategory(cat.id) },
    ];
  }

  const characterMenu = (c: Character): MenuItem[] => [
    { key: "rename", label: "重命名", onClick: () => setRenaming({ kind: "char", id: c.id }) },
    { key: "del", label: "删除角色", danger: true, line: true, onClick: () => removeCharacter(c.id) },
  ];

  // ===== 详情：称谓表 =====
  function setAliases(next: Alias[]) {
    if (!selected) return;
    patchChar(selected.id, { aliases: next });
  }

  const mentions = selected ? mentionsOf(markers, "character", selected.id) : [];

  return (
    <div className={`tw-panel role${independent ? " independent" : ""}`}>
      <ListArea
        swap={swap}
        open={open}
        onToggle={() => setOpen((v) => !v)}
        width={width}
        minWidth={160}
        onResize={(w) => {
          setWidth(w);
          localStorage.setItem(widthKey("tw.panel.characters.width", swap), String(w));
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
        <SearchBox value={keyword} onChange={setKeyword} placeholder="搜索角色 / 称谓" />

        <div className="tw-list-buttons">
          <button className="tw-btn" onClick={() => addCharacter()}>
            新建角色
          </button>
          <button
            className="tw-btn"
            onClick={() => setCateModal({ name: "", color: CATEGORY_COLORS[categories.length % CATEGORY_COLORS.length], highlight: true })}
          >
            新建分类
          </button>
          {onExtract && (
            <button className="tw-btn" title="智能提取（章纲 / 角色）" onClick={onExtract}>提取</button>
          )}
        </div>

        <div className="tw-tree">
          {categories.map((cat) => {
            const list = characters.filter((c) => c.categoryId === cat.id && matches(c));
            if (q && list.length === 0) return null;
            const isCollapsed = !q && collapsed.has(cat.id);
            return (
              <div key={cat.id}>
                <GroupRow
                  {...groupDragProps(cat.id)}
                  title={cat.name}
                  collapsed={isCollapsed}
                  onToggle={() =>
                    setCollapsed((prev) => {
                      const next = new Set(prev);
                      if (next.has(cat.id)) next.delete(cat.id);
                      else next.add(cat.id);
                      return next;
                    })
                  }
                  onContextMenu={(e) => menu.open(e, categoryMenu(cat))}
                  leading={<span className="tw-color-dot" style={{ background: cat.color }} />}
                  info={`${characters.filter((c) => c.categoryId === cat.id).length}个`}
                  renaming={renaming?.kind === "cat" && renaming.id === cat.id}
                  onRename={(name) => {
                    const n = name.trim();
                    if (n) patchCategory(cat.id, { name: n });
                    setRenaming(null);
                  }}
                  onRenameCancel={() => setRenaming(null)}
                  actions={
                    <>
                      <button className="tw-row-op" title="新建角色" onClick={() => addCharacter(cat.id)}>
                        {Icons.plus}
                      </button>
                      <button
                        className="tw-row-op"
                        title="更多"
                        onClick={(e) => menu.open(e, categoryMenu(cat))}
                      >
                        {Icons.more}
                      </button>
                    </>
                  }
                />
                {!isCollapsed &&
                  list.map((c) => (
                    <LeafRow
                      key={c.id}
                      {...leafDragProps(c)}
                      depth={1}
                      title={c.name}
                      active={c.id === selectedId}
                      leading={<span className="tw-color-dot" style={{ background: c.resolvedColor }} />}
                      info={mentionsOf(markers, "character", c.id).length > 0 ? `${mentionsOf(markers, "character", c.id).length}章` : undefined}
                      renaming={renaming?.kind === "char" && renaming.id === c.id}
                      onRename={(name) => {
                        const n = name.trim();
                        if (n) patchChar(c.id, { name: n });
                        setRenaming(null);
                      }}
                      onRenameCancel={() => setRenaming(null)}
                      onClick={() => setSelectedId(c.id)}
                      onDoubleClick={() => setRenaming({ kind: "char", id: c.id })}
                      onContextMenu={(e) => menu.open(e, characterMenu(c))}
                    />
                  ))}
              </div>
            );
          })}
          {(() => {
            // 未分类系统组（1.4.0）：常驻树底、空组也显示；不可删不可改名；可接收拖入
            const loose = characters.filter((c) => isUnclassified(c.categoryId, categories));
            const list = loose.filter(matches);
            if (q && list.length === 0) return null;
            const key = UNCLASSIFIED_ID;
            const isCollapsed = !q && collapsed.has(key);
            return (
              <div key={key}>
                <GroupRow
                  {...groupDragProps(key)}
                  title="未分类"
                  collapsed={isCollapsed}
                  onToggle={() =>
                    setCollapsed((prev) => {
                      const next = new Set(prev);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    })
                  }
                  onContextMenu={(e) =>
                    menu.open(e, [{ key: "add", label: "新建角色", onClick: () => addCharacter(UNCLASSIFIED_ID) }])
                  }
                  leading={<span className="tw-color-dot" style={{ background: "var(--text-dim)" }} />}
                  info={`${loose.length}个`}
                  actions={
                    <button className="tw-row-op" title="新建角色（未分类）" onClick={() => addCharacter(UNCLASSIFIED_ID)}>
                      {Icons.plus}
                    </button>
                  }
                />
                {!isCollapsed &&
                  list.map((c) => (
                    <LeafRow
                      key={c.id}
                      {...leafDragProps(c)}
                      depth={1}
                      title={c.name}
                      active={c.id === selectedId}
                      leading={<span className="tw-color-dot" style={{ background: c.resolvedColor }} />}
                      info={
                        mentionsOf(markers, "character", c.id).length > 0
                          ? `${mentionsOf(markers, "character", c.id).length}章`
                          : undefined
                      }
                      renaming={renaming?.kind === "char" && renaming.id === c.id}
                      onRename={(name) => {
                        const n = name.trim();
                        if (n) patchChar(c.id, { name: n });
                        setRenaming(null);
                      }}
                      onRenameCancel={() => setRenaming(null)}
                      onClick={() => setSelectedId(c.id)}
                      onDoubleClick={() => setRenaming({ kind: "char", id: c.id })}
                      onContextMenu={(e) => menu.open(e, characterMenu(c))}
                    />
                  ))}
              </div>
            );
          })()}
          {characters.length === 0 && <div className="tw-empty">还没有角色</div>}
          {q && characters.every((c) => !matches(c)) && <div className="tw-empty">没有匹配「{keyword.trim()}」的角色</div>}
        </div>
      </ListArea>

      <div className="tw-content">
        {independent && (
          <div className="tw-mode-bar">
            <button
              className={`tw-mode-btn${view === "text" ? " active" : ""}`}
              onClick={() => setView("text")}
            >
              文本模式
            </button>
            <button
              className={`tw-mode-btn${view === "table" ? " active" : ""}`}
              onClick={() => setView("table")}
            >
              表格模式
            </button>
          </div>
        )}
        {view === "table" && independent ? (
          <CharactersTable
            planning={planning}
            update={update}
            categories={categories}
            columns={columns}
            onAddRow={() => addCharacter()}
            onAddColumn={addColumn}
            newAttr={newAttr}
            setNewAttr={setNewAttr}
            onExitTable={() => setView("text")}
          />
        ) : !selected ? (
          <div className="tw-empty">在右侧选一个角色</div>
        ) : (
          <>
            <div className="tw-content-head">
              <div className="tw-title" title="角色名（主称谓）">
                {selected.name}
              </div>
              <div className="tw-content-tools">
                <select
                  className="tw-select"
                  // 1.5.0 A6：categoryId 可能指向已删除的分类，直接透传会让下拉悬空（显示空白）
                  value={isUnclassified(selected.categoryId, categories) ? "" : selected.categoryId}
                  title="所属分类"
                  onChange={(e) => patchChar(selected.id, { categoryId: e.target.value || undefined })}
                >
                  <option value="">未分类</option>
                  {categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="tw-tabs">
              <button className={tab === "role" ? "active" : ""} onClick={() => setTab("role")}>
                角色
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
                  <div className="tw-empty">正文里还没有出现过这个名字（名字或称谓写进正文后自动统计）</div>
                )}
              </div>
            ) : (
              <div className="tw-cards">
                {/* 称谓表（文档 02 第 7.3 节） */}
                <section className="tw-card">
                  <header>
                    <span>称谓表</span>
                    <button
                      className="tw-text-btn"
                      onClick={() => setAliases([...(selected.aliases ?? []), { text: "", type: "自定义" }])}
                    >
                      ＋ 称谓
                    </button>
                  </header>
                  {(selected.aliases ?? []).map((a, i) => (
                    <div key={i} className="tw-alias-row">
                      <input
                        className="tw-alias-text"
                        value={a.text}
                        placeholder="称谓文字"
                        onChange={(e) => {
                          const text = e.target.value;
                          const next = (selected.aliases ?? []).map((x, j) => (j === i ? { ...x, text } : x));
                          // 本名写完即成为角色主称谓：列表同步改名（不再残留「角色 N」）。
                          // 仅当当前主称谓仍等于旧本名时同步；若已把绰号设为主，改本名不覆盖它。
                          const followName = a.type === "本名" && selected.name === a.text && !!text.trim();
                          patchChar(selected.id, {
                            aliases: next,
                            ...(followName ? { name: text.trim() } : {}),
                          });
                        }}
                      />
                      <select
                        value={a.type}
                        onChange={(e) =>
                          setAliases(
                            (selected.aliases ?? []).map((x, j) =>
                              j === i ? { ...x, type: e.target.value as AliasType } : x,
                            ),
                          )
                        }
                      >
                        {ALIAS_TYPES.map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                      </select>
                      <input
                        className="tw-alias-used"
                        value={a.used_by ?? ""}
                        placeholder="谁这样称呼（可空）"
                        onChange={(e) =>
                          setAliases(
                            (selected.aliases ?? []).map((x, j) => (j === i ? { ...x, used_by: e.target.value } : x)),
                          )
                        }
                      />
                      <button
                        className="tw-row-op"
                        title="设为主称谓"
                        onClick={() => {
                          const text = a.text.trim();
                          if (!text || text === selected.name) return;
                          // 设为主称谓：只把列表里的名字换成该称谓，该行仍留在称谓表。
                          // 不再把旧名插回第一条 —— 否则「角色 2」和「罗伯特」看着像换了位置。
                          patchChar(selected.id, { name: text });
                        }}
                      >
                        主
                      </button>
                      <button
                        className="tw-row-op"
                        title="删除称谓"
                        onClick={() => setAliases((selected.aliases ?? []).filter((_, j) => j !== i))}
                      >
                        {Icons.close}
                      </button>
                      <input
                        className="tw-alias-note"
                        value={a.note ?? ""}
                        placeholder="备注（可空）"
                        onChange={(e) =>
                          setAliases((selected.aliases ?? []).map((x, j) => (j === i ? { ...x, note: e.target.value } : x)))
                        }
                      />
                    </div>
                  ))}
                  {(selected.aliases ?? []).length === 0 && <div className="tw-hint">还没有称谓</div>}
                </section>

                {/* 核心字段卡 */}
                {DEFAULT_CHARACTER_COLUMNS.map((col) => (
                  <section key={col} className="tw-card">
                    <header>
                      <span>{col}</span>
                    </header>
                    <textarea
                      rows={3}
                      value={selected.fields?.[col] ?? ""}
                      placeholder={`写${col}…`}
                      onChange={(e) =>
                        patchChar(selected.id, { fields: { ...(selected.fields ?? {}), [col]: e.target.value } })
                      }
                    />
                  </section>
                ))}

                {/* 旧数据里的小传（没有拆成字段时保留，不丢内容） */}
                {selected.bio ? (
                  <section className="tw-card">
                    <header>
                      <span>小传</span>
                      {/* 完善类 AI 已按用户要求移除 */}
                    </header>
                    <textarea
                      rows={4}
                      value={selected.bio}
                      onChange={(e) => patchChar(selected.id, { bio: e.target.value })}
                    />
                  </section>
                ) : null}

                {/* 自定义属性卡 */}
                {customColumns.map((col) => (
                  <section key={col} className="tw-card">
                    <header>
                      <span>{col}</span>
                      <button
                        className="tw-text-btn"
                        title="删除这个属性（所有角色都会少这一列）"
                        onClick={() => {
                          // 统计有多少角色在这一列写过内容，确认文案里说清影响面（1.5.0 C1）
                          const filled = (planning.characters ?? []).filter((c) =>
                            (c.fields?.[col] ?? "").trim(),
                          ).length;
                          ask({
                            title: "删除角色属性",
                            message: (
                              <>
                                确定删除属性「{col}」？所有角色都会少这一列，删除后无法恢复。
                                {filled > 0 && (
                                  <span className="tw-confirm-sub">已有 {filled} 个角色在这一列写了内容，这些内容会一并丢失。</span>
                                )}
                              </>
                            ),
                            onConfirm: () =>
                              update({ ...planning, characterColumns: columns.filter((c) => c !== col) }),
                          });
                        }}
                      >
                        删除字段
                      </button>
                    </header>
                    <textarea
                      rows={3}
                      value={selected.fields?.[col] ?? ""}
                      onChange={(e) =>
                        patchChar(selected.id, { fields: { ...(selected.fields ?? {}), [col]: e.target.value } })
                      }
                    />
                  </section>
                ))}

                {/* 新建角色属性（蓝本：8 字上限） */}
                <div className="tw-new-attr">
                  <input
                    className="tw-input"
                    value={newAttr}
                    maxLength={8}
                    placeholder="新建角色属性"
                    onChange={(e) => setNewAttr(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && addColumn()}
                  />
                  <span className="tw-count">{newAttr.length}/8</span>
                  <button className="tw-btn" onClick={addColumn}>
                    添加
                  </button>
                </div>
              </div>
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
              placeholder="如：主角 / 反派 / 配角"
              onChange={(e) => setCateModal({ ...cateModal, name: e.target.value })}
              onKeyDown={(e) => e.key === "Enter" && createCategory()}
            />
          </label>
          <div className="tw-field">
            <span>分类色（正文提及标记的描边色）</span>
            <div className="tw-swatch-row">
              {CATEGORY_COLORS.map((color) => (
                <button
                  key={color}
                  className={`tw-swatch${cateModal.color === color ? " active" : ""}`}
                  style={{ background: color }}
                  onClick={() => setCateModal({ ...cateModal, color })}
                />
              ))}
            </div>
          </div>
          <label className="tw-switch-row">
            <input
              type="checkbox"
              checked={cateModal.highlight}
              onChange={(e) => setCateModal({ ...cateModal, highlight: e.target.checked })}
            />
            <span>此分类角色在正文中的提及高亮</span>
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

// ===== 表格模式（仅独立窗可用，文档 02 第 7.3 节）=====
function CharactersTable({
  planning,
  update,
  categories,
  columns,
  onAddRow,
  onAddColumn,
  newAttr,
  setNewAttr,
  onExitTable,
}: {
  planning: Planning;
  update: (next: Planning) => void;
  categories: CharacterCategory[];
  columns: string[];
  onAddRow: () => void;
  onAddColumn: () => void;
  newAttr: string;
  setNewAttr: (v: string) => void;
  onExitTable: () => void;
}) {
  const characters = planning.characters ?? [];
  const { ask, dialog } = useConfirm();
  // 行拖拽排序（1.5.0 C6）：dragId = 被拖角色，dropId = 目标行（插到它前面）
  const [dragRow, setDragRow] = useState<string | null>(null);
  const [dropRow, setDropRow] = useState<string | null>(null);

  const patch = (id: string, next: Partial<Character>) =>
    update({ ...planning, characters: characters.map((c) => (c.id === id ? { ...c, ...next } : c)) });

  /**
   * 别名整行编辑（1.5.0 C6）：按**行索引**沿用原来的称谓类型等元数据。
   * 原实现按文字去查旧条目，改字后查不到就把「本名 / 昵称」一律降级成「自定义」。
   */
  function editAliases(c: Character, raw: string) {
    const texts = raw
      .split(/[、,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    const prev = c.aliases ?? [];
    patch(c.id, {
      aliases: texts.map((text, i) => {
        const old = prev[i];
        // 同一行只是改了文字：保留类型与其它字段；新增行才给默认类型
        return old ? { ...old, text } : { text, type: (i === 0 ? "本名" : "自定义") as AliasType };
      }),
    });
  }

  const rowDragProps = (c: Character) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!dragRow || dragRow === c.id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (dropRow !== c.id) setDropRow(c.id);
    },
    onDragLeave: () => setDropRow((v) => (v === c.id ? null : v)),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      const from = dragRow ?? e.dataTransfer.getData("text/plain");
      setDragRow(null);
      setDropRow(null);
      if (!from || from === c.id) return;
      // 表格是全量列表，排序不换分类：目标分类沿用被拖角色自己的
      const moved = characters.find((x) => x.id === from);
      const target = isUnclassified(moved?.categoryId, categories) ? undefined : moved?.categoryId;
      update({ ...planning, characters: moveCharacter(characters, from, target, c.id) });
    },
  });

  return (
    <div className="tw-table-wrap">
      <div className="tw-table-ops">
        <button className="tw-btn" onClick={onAddRow}>
          ＋ 新角色
        </button>
        <div className="tw-new-attr">
          <input
            className="tw-input"
            value={newAttr}
            maxLength={8}
            placeholder="新列名"
            onChange={(e) => setNewAttr(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && onAddColumn()}
          />
          <span className="tw-count">{newAttr.length}/8</span>
          <button className="tw-btn" onClick={onAddColumn}>
            加一列
          </button>
        </div>
        <span className="tw-hint">表格与文本模式是同一份数据</span>
        <button className="tw-text-btn" onClick={onExitTable}>
          回到文本模式
        </button>
      </div>
      <table className="tw-table">
        <thead>
          <tr>
            <th className="tw-table-grip" title="拖动这一列的手柄可调整角色顺序" />
            <th>角色</th>
            <th>别名(称谓)</th>
            <th>分类</th>
            {columns.map((col) => (
              <th key={col}>{col}</th>
            ))}
            <th />
          </tr>
        </thead>
        <tbody>
          {characters.map((c) => (
            <tr key={c.id} className={dropRow === c.id ? "tw-row-drop" : undefined} {...rowDragProps(c)}>
              {/* 只有手柄可拖：整行 draggable 会让输入框选字失效 */}
              <td className="tw-table-grip">
                <span
                  className="tw-grip"
                  draggable
                  title="拖动排序"
                  onDragStart={(e) => {
                    setDragRow(c.id);
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", c.id);
                  }}
                  onDragEnd={() => {
                    setDragRow(null);
                    setDropRow(null);
                  }}
                >
                  ⠿
                </span>
              </td>
              <td>
                <input value={c.name} onChange={(e) => patch(c.id, { name: e.target.value })} />
              </td>
              <td>
                <input
                  value={(c.aliases ?? []).map((a) => a.text).join("、")}
                  placeholder="多个用、分隔"
                  title="按顺序对应各称谓；改字不会丢掉「本名 / 昵称」等类型"
                  onChange={(e) => editAliases(c, e.target.value)}
                />
              </td>
              <td>
                <select
                  value={isUnclassified(c.categoryId, categories) ? "" : c.categoryId}
                  onChange={(e) => patch(c.id, { categoryId: e.target.value || undefined })}
                >
                  <option value="">未分类</option>
                  {categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                    </option>
                  ))}
                </select>
              </td>
              {columns.map((col) => (
                <td key={col}>
                  <textarea
                    rows={3}
                    value={c.fields?.[col] ?? ""}
                    onChange={(e) => patch(c.id, { fields: { ...(c.fields ?? {}), [col]: e.target.value } })}
                  />
                </td>
              ))}
              <td>
                <button
                  className="tw-text-btn danger"
                  onClick={() =>
                    ask({
                      title: "删除角色",
                      message: `确定删除角色「${c.name || "未命名"}」？它的称谓与全部属性会一并删除，删除后无法恢复。`,
                      onConfirm: () =>
                        update({ ...planning, characters: characters.filter((x) => x.id !== c.id) }),
                    })
                  }
                >
                  删除
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {characters.length === 0 && <div className="tw-empty">还没有角色，点「＋ 新角色」开始</div>}
      {dialog}
    </div>
  );
}
