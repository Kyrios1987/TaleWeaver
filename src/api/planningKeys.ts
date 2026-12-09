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
