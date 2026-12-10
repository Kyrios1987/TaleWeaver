// 作品资料（planning_state）里「写作区 / 资料面板窗」负责的键，以及「这次到底改了什么」的判定。
//
// 为什么需要 diff（1.8.0）：
//   写作区与资料面板窗都用 400ms 防抖保存，提交的是**触发那一刻内存里的整份快照**。
//   脑图窗的「转为小说/剧本」写的是同一份 planning_state 里的 outline。
//   于是这个顺序就会丢数据：
//     ① 写作区打开着，内存里 outline = 旧版；
//     ② 脑图窗把大纲转出来，落盘；
//     ③ 写作区里有人改了一个角色字段 → 防抖到点，把整份快照（含旧 outline）写回去；
//   服务端的 generation 乐观锁拦不住这件事：冲突的是**内容**，不是版本号。
//
// 做法：落盘前跟「用户动手那一刻看到的底稿」比一遍，只提交真的变过的键。
//   既修掉上面这条覆盖路径，也顺手把「改一个字重写全部 8 个键」的写放大降下来。

import type { Planning } from "../types";

/** 写作区 / 资料面板窗负责的键（脑图不归它们管） */
export const OWNED_KEYS = [
  "characters",
  "characterCategories",
  "characterColumns",
  "settings",
  "settingCategories",
  "outline",
  "inspiration",
  "typography",
] as const;

/** 只留自己负责的键；值为 undefined 的键剔除（`{...最新, ...patch}` 里 undefined 等于删除）。 */
export function pickOwned(source: Planning): Planning {
  const out: Planning = {};
  for (const key of OWNED_KEYS) {
    const value = (source as Record<string, unknown>)[key];
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

/** 浅比较优先，对象再退到 JSON 比较：防抖里同一份内容被重建出新对象时不该算作改动。 */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (typeof a !== "object") return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * 本次要提交的补丁：`base` 是用户动手那一刻的底稿（首次为 null = 没有底稿，全量提交），
 * `next` 是最后一次改动后的整份资料。返回只有**真的变过**的键。
 *
 * 注意第二参数刻意只接受「非 undefined」的键：某个键被设成 undefined 时不进补丁，
 * 避免把服务端已有的值覆盖成 undefined（那等于删除）。
 */
export function diffOwnedKeys(base: Planning | null, next: Planning): Planning {
  const out: Planning = {};
  for (const key of OWNED_KEYS) {
    const value = (next as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (base !== null) {
      const prev = (base as Record<string, unknown>)[key];
      if (same(prev, value)) continue;
    }
    (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

/** 带 `id` 的数组型资料（角色 / 设定 / 分类）；其余键仍然整份替换 */
export const ID_LIST_KEYS = ["characters", "settings", "characterCategories", "settingCategories"] as const;

interface WithId {
  id?: unknown;
}

function idSet(list: unknown): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(list)) return out;
  for (const item of list as WithId[]) {
    if (typeof item?.id === "string") out.add(item.id);
  }
  return out;
}

/**
 * 按 id 合并一个列表（1.8.4）。
 *
 * 为什么不能整份替换：`patch[key]` 是我这一侧的完整快照，`server` 是落盘时服务端的最新值。
 * 另一台机器/另一个窗口刚新建的角色只存在于 `server` 里，整份替换会把它抹掉——
 * 这正是 generation 乐观锁拦不住的那类「内容级」覆盖。
 *
 * 但也不能无脑并集：用户在我这一侧**删掉**的条目同样「只存在于 server」，
 * 无脑并集会让删除操作永远失效。所以用 `base`（用户动手那一刻看到的底稿）区分两件事：
 *   · id ∈ base，但不在 patch 里 → 是我删的，丢掉；
 *   · id ∉ base，却出现在 server 里 → 是对方新增的，留下。
 * 这就是「只并对方新增方向」。
 */
export function mergeById(base: unknown, patch: unknown, server: unknown): unknown {
  if (!Array.isArray(patch) || !Array.isArray(server)) return patch;
  const mine = new Map<string, unknown>();
  for (const item of patch as WithId[]) {
    if (typeof item?.id === "string") mine.set(item.id, item);
  }
  const baseIds = idSet(base);
  const merged: unknown[] = [];
  // 先按 my 的顺序放自己的（含改动），保证「我」的顺序优先
  for (const item of patch) merged.push(item);
  for (const item of server as WithId[]) {
    const id = typeof item?.id === "string" ? item.id : null;
    if (id === null) continue;
    if (mine.has(id)) continue;      // 两边都有：我这一侧的版本胜出
    if (baseIds.has(id)) continue;   // 我删掉的：不要复活
    merged.push(item);               // 对方新增的：并进来
  }
  return merged;
}

/** 把补丁里带 id 的列表与「服务端最新」合并；没有底稿时退回整份替换 */
export function mergeOwnedPatch(base: Planning | null, patch: Planning, server: Planning): Planning {
  if (base === null) return patch;
  const out: Planning = { ...patch };
  for (const key of ID_LIST_KEYS) {
    const mine = (patch as Record<string, unknown>)[key];
    if (mine === undefined) continue;
    const theirs = (server as Record<string, unknown>)[key];
    if (!Array.isArray(mine) || !Array.isArray(theirs)) continue;
    (out as Record<string, unknown>)[key] = mergeById((base as Record<string, unknown>)[key], mine, theirs);
  }
  return out;
}
