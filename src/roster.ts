// 资料（角色 / 设定 / 分类）的纯函数工具
//
// 分类是实体（文档 02 第 7.3 / 7.4 节、06 第 4.5 / 4.6 节）：
//   角色分类 = { 名称, 分类色, 提及高亮开关 }；设定分类 = { 名称, 提及高亮开关 }（设定色固定）。
// 分类级「提及高亮」开关照蓝本：关掉后该分类的成员不再自动标记（手动标记不受影响）。
import { CATEGORY_COLORS } from "./marks";
import type { Character, Marker, Planning, Setting, SettingCategory } from "./types";

export function uid() {
  return crypto.randomUUID();
}

// ===== 未分类系统组（1.4.0，设计 §2.1）=====
//
// 未分类 = categoryId 空值语义（undefined / 悬空 id），树底渲染固定的虚拟系统组。
// UNCLASSIFIED_ID 仅作 UI key / 拖拽目标 id，绝不写进 planning。

/** 未分类虚拟组的 UI key（折叠键 / 拖拽目标），不落库 */
export const UNCLASSIFIED_ID = "__unclassified__";

/** categoryId 为空、或指向已删除的分类 → 属于未分类 */
export function isUnclassified(categoryId: string | undefined, cats: { id: string }[]): boolean {
  return !categoryId || !cats.some((c) => c.id === categoryId);
}

/** 找到 id 所在树的根设定（根本身返回自己）；找不到返回 undefined */
function findRootOf(roots: Setting[], id: string): Setting | undefined {
  for (const s of roots ?? []) {
    if (s.id === id || findSetting(s.children ?? [], id)) return s;
  }
  return undefined;
}

/** 子设定分类恒等于所在树根的分类（设计 §2.3）；根 = 自身 categoryId；悬空 id 视为未分类 */
export function effectiveCategoryId(s: Setting, roots: Setting[], cats: SettingCategory[]): string | undefined {
  const root = findRootOf(roots, s.id) ?? s;
  const cat = root.categoryId;
  return cat && cats.some((c) => c.id === cat) ? cat : undefined;
}

/** id 的直接父设定 id；id 是根（或不在树里）返回 null */
export function findParentId(list: Setting[], id: string): string | null {
  for (const s of list ?? []) {
    if ((s.children ?? []).some((c) => c.id === id)) return s.id;
    const hit = findParentId(s.children ?? [], id);
    if (hit) return hit;
  }
  return null;
}

/** 把整棵子树（含自身）的 categoryId 改成同一个值：根换组时后代必须跟着走 */
export function setSettingCategoryDeep(s: Setting, categoryId: string | undefined): Setting {
  return {
    ...s,
    categoryId,
    children: s.children?.length ? s.children.map((c) => setSettingCategoryDeep(c, categoryId)) : s.children,
  };
}

/** 旧数据没有分类实体：不再造「未分类」实体（1.4.0 起未分类是虚拟组），空值条目由树底系统组接住 */
export function withCharacterCategories(p: Planning): Planning {
  return p;
}

/** 旧数据按名字记设定分类：按名字建成实体；没分类的落 undefined 进未分类虚拟组（不再造实体） */
export function withSettingCategories(p: Planning): Planning {
  const list = p.settings ?? [];
  if ((p.settingCategories?.length ?? 0) > 0 || list.length === 0) return p;
  const names = [...new Set(list.map((s) => (s.category ?? "").trim()).filter(Boolean))];
  const made: SettingCategory[] = names.map((name) => ({ id: uid(), name, highlight: true }));
  const byName = new Map(made.map((c) => [c.name, c.id]));
  return {
    ...p,
    settingCategories: made,
    settings: list.map((s) => ({
      ...s,
      categoryId: s.categoryId ?? byName.get((s.category ?? "").trim()),
    })),
  };
}

/** 字面「未分类」实体分类收编（R1 拍板）：成员 categoryId 置空归系统组，实体删除 */
function absorbUnclassified(p: Planning): Planning {
  const charCats = p.characterCategories ?? [];
  const setCats = p.settingCategories ?? [];
  const looseChar = new Set(charCats.filter((c) => c.name.trim() === "未分类").map((c) => c.id));
  const looseSet = new Set(setCats.filter((c) => c.name.trim() === "未分类").map((c) => c.id));
  if (looseChar.size === 0 && looseSet.size === 0) return p;
  const next: Planning = { ...p };
  if (looseChar.size > 0) {
    next.characterCategories = charCats.filter((c) => !looseChar.has(c.id));
    next.characters = (p.characters ?? []).map((c) =>
      c.categoryId && looseChar.has(c.categoryId) ? { ...c, categoryId: undefined } : c,
    );
  }
  if (looseSet.size > 0) {
    next.settingCategories = setCats.filter((c) => !looseSet.has(c.id));
    next.settings = (p.settings ?? []).map((s) =>
      s.categoryId && looseSet.has(s.categoryId) ? { ...s, categoryId: undefined } : s,
    );
  }
  return next;
}

/** 子设定分类归一（读时兜底旧数据）：递归把后代的 categoryId 改成根的分类 */
function normalizeSettingTree(list: Setting[]): Setting[] {
  return (list ?? []).map((s) =>
    s.children?.length ? { ...s, children: s.children.map((c) => setSettingCategoryDeep(c, s.categoryId)) } : s,
  );
}

/** 读入 planning 时统一补齐分类（角色 + 设定）+ 收编字面未分类实体 + 子设定分类归一 */
export function withCategories(p: Planning): Planning {
  const base = absorbUnclassified(withSettingCategories(withCharacterCategories(p)));
  const settings = normalizeSettingTree(base.settings ?? []);
  return settings === base.settings ? base : { ...base, settings };
}

// ===== 拖拽移动纯函数（设计 §2.2：数组顺序即排序，一次移动 = 一次整键写入）=====

/** 在 rest 里找插入位：beforeId 之前；beforeId 为空 = 目标分类最后一个成员之后（无成员则数组尾） */
function insertIndex<T extends { id: string; categoryId?: string }>(
  rest: T[],
  targetCat: string | undefined,
  beforeId: string | null,
): number {
  if (beforeId) {
    const i = rest.findIndex((x) => x.id === beforeId);
    if (i >= 0) return i;
  }
  for (let i = rest.length - 1; i >= 0; i--) {
    if (rest[i].categoryId === targetCat) return i + 1;
  }
  return rest.length;
}

/** 角色换组 / 排序：摘出 → 改 categoryId（未分类 = undefined）→ 插到目标位 */
export function moveCharacter(
  list: Character[],
  id: string,
  targetCat: string | undefined,
  beforeId: string | null,
): Character[] {
  const item = (list ?? []).find((c) => c.id === id);
  if (!item) return list;
  const rest = list.filter((c) => c.id !== id);
  const out = [...rest];
  out.splice(insertIndex(rest, targetCat, beforeId), 0, { ...item, categoryId: targetCat });
  return out;
}

/** 根设定换组 / 排序：整棵子树随走，后代 categoryId 递归同步 */
export function moveSettingRoot(
  roots: Setting[],
  id: string,
  targetCat: string | undefined,
  beforeId: string | null,
): Setting[] {
  const item = findSetting(roots, id);
  if (!item) return roots;
  const rest = removeSetting(roots, id);
  const out = [...rest];
  out.splice(insertIndex(rest, targetCat, beforeId), 0, setSettingCategoryDeep(item, targetCat));
  return out;
}

/** 子设定仅同父兄弟间排序：重排父 children，不动分类 */
export function reorderChild(roots: Setting[], parentId: string, id: string, beforeId: string | null): Setting[] {
  return mapSetting(roots, parentId, (p) => {
    const kids = p.children ?? [];
    const item = kids.find((c) => c.id === id);
    if (!item) return p;
    const rest = kids.filter((c) => c.id !== id);
    const children = [...rest];
    const i = beforeId ? rest.findIndex((c) => c.id === beforeId) : -1;
    children.splice(i >= 0 ? i : children.length, 0, item);
    return { ...p, children };
  });
}

// ===== 角色 =====

export interface CastCharacter extends Character {
  /** 正文描边用的颜色（分类色优先，其次旧数据上的颜色） */
  resolvedColor: string;
  /** 该角色所属分类是否开着提及高亮 */
  autoMark: boolean;
}

export function castCharacters(p: Planning): CastCharacter[] {
  const byId = new Map((p.characterCategories ?? []).map((c) => [c.id, c]));
  return (p.characters ?? []).map((c) => {
    const cat = c.categoryId ? byId.get(c.categoryId) : undefined;
    return {
      ...c,
      resolvedColor: cat?.color ?? c.category_color ?? CATEGORY_COLORS[0],
      autoMark: cat ? cat.highlight : true,
    };
  });
}

// ===== 设定（含无限层子设定）=====

export interface CastSetting extends Setting {
  autoMark: boolean;
}

/** 展平设定树：子设定分类恒等于根（1.4.0 §2.3），展平时把根 categoryId 下传给后代 */
export function flattenSettings(list: Setting[], categoryId?: string): Setting[] {
  const out: Setting[] = [];
  for (const s of list ?? []) {
    const cat = s.categoryId ?? categoryId;
    out.push(s.categoryId === cat ? s : { ...s, categoryId: cat });
    if (s.children?.length) out.push(...flattenSettings(s.children, cat));
  }
  return out;
}

export function castSettings(p: Planning): CastSetting[] {
  const byId = new Map((p.settingCategories ?? []).map((c) => [c.id, c]));
  return flattenSettings(p.settings ?? []).map((s) => {
    const cat = s.categoryId ? byId.get(s.categoryId) : undefined;
    return { ...s, autoMark: cat ? cat.highlight : true };
  });
}

export function findSetting(list: Setting[], id: string): Setting | undefined {
  for (const s of list ?? []) {
    if (s.id === id) return s;
    const hit = findSetting(s.children ?? [], id);
    if (hit) return hit;
  }
  return undefined;
}

export function mapSetting(list: Setting[], id: string, fn: (s: Setting) => Setting): Setting[] {
  return (list ?? []).map((s) =>
    s.id === id ? fn(s) : { ...s, children: s.children ? mapSetting(s.children, id, fn) : s.children },
  );
}

export function removeSetting(list: Setting[], id: string): Setting[] {
  return (list ?? [])
    .filter((s) => s.id !== id)
    .map((s) => ({ ...s, children: s.children ? removeSetting(s.children, id) : s.children }));
}

export function addSubSetting(list: Setting[], parentId: string, child: Setting): Setting[] {
  return mapSetting(list, parentId, (s) => ({ ...s, children: [...(s.children ?? []), child] }));
}

// ===== 提及章节（由标记索引反查）=====

export interface Mention {
  documentId: string;
  documentTitle: string;
  /** 该章里提到这个资料的原文字数（按标记片段计） */
  count: number;
}

/** 某个角色 / 设定被提及的章节（按章节聚合） */
export function mentionsOf(markers: Marker[], kind: "character" | "setting", id: string): Mention[] {
  const map = new Map<string, Mention>();
  // 同一章里同一段文字可能被标多次（尤其「每次出现」模式），按文字去重、
  // 只取一次正文里实际出现的次数，避免重复累加。
  const seen = new Set<string>();
  for (const m of markers) {
    if (m.type !== kind || m.refId !== id) continue;
    const key = `${m.documentId}\u0000${m.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const add = Math.max(1, m.count ?? 1);
    const hit = map.get(m.documentId);
    if (hit) hit.count += add;
    else map.set(m.documentId, { documentId: m.documentId, documentTitle: m.documentTitle, count: add });
  }
  return [...map.values()];
}
