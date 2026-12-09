// 作品资料（planning_state）的合并式保存
//
// 背景：planning_state 是一整份 JSON，且用 generation 做乐观锁。
// 写作区 / 面板独立窗 / 脑图窗都会写它，如果各自「拿自己内存里的整份内容去存」，
// 就会把别的窗口刚写的字段冲掉（例如在脑图窗建了脑图，写作区随后保存资料时把 mindmaps 抹掉）。
//
// 做法：只提交自己负责的键，其余键以服务端最新内容为准；版本冲突时重读重试。
import { api } from "./client";
import type { Planning } from "../types";

/** 写作区 / 面板窗负责的键（脑图不归它们管） */
const OWNED_KEYS = [
  "characters",
  "characterCategories",
  "characterColumns",
  "settings",
  "settingCategories",
  "outline",
  "inspiration",
  "typography",
] as const;

function pick(source: Planning, keys: readonly string[]): Planning {
  const out: Planning = {};
  for (const key of keys) {
    const value = (source as Record<string, unknown>)[key];
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

async function saveMerged(projectId: string, patch: Planning): Promise<{ content: Planning; generation: number }> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const latest = await api.loadPlanning(projectId);
    const content = { ...((latest?.content as Planning) ?? {}), ...patch };
    try {
      const result = await api.savePlanning(projectId, latest?.generation ?? 0, content);
      return { content, generation: result.generation };
    } catch (e) {
      lastError = e;
      // 版本被别的窗口抢先写过：重读再试。
      // 1.8.0：加退避 —— 原来 4 次重试是紧凑循环，几毫秒内连撞 4 次，
      // 遇到「另一个窗口正在写」这种真实并发几乎必败。失败后等一小段再重读，
      // 给对方落盘的时间。**成功路径零变化**，只有失败分支才睡。
      await new Promise((r) => setTimeout(r, 60 * (attempt + 1)));
    }
  }
  throw lastError;
}

/** 写作区 / 面板窗：只写角色 / 设定 / 大纲 / 灵感，不动脑图 */
export async function saveOwnedPlanning(
  projectId: string,
  next: Planning,
): Promise<{ content: Planning; generation: number }> {
  return saveMerged(projectId, pick(next, OWNED_KEYS));
}

/** 脑图窗：只写脑图，不动其它资料 */
export async function saveMindMaps(
  projectId: string,
  mindmaps: Planning["mindmaps"],
): Promise<{ content: Planning; generation: number }> {
  return saveMerged(projectId, { mindmaps });
}

/**
 * 1.8.0 脑图转换：把转换产出的资料一次性合并保存。
 *
 * 仍然是 `saveMerged`（读最新 → 只覆盖传进来的键 → generation 冲突重试 4 次带退避），
 * **不新增任何写盘路径**。
 *
 * ⚠️ 两条硬约束（写错会静默丢数据，见《1.8.0-架构设计》§11.5 N6）：
 *
 * 1. **必须基于「刚重读到的最新内容」增量拼**，不能用确认页打开时的快照。用户在确认页停留
 *    期间，别的窗口可能新建了角色 —— 用旧快照覆盖会把它悄悄抹掉（P0-23）。
 *
 * 2. **传进来的 `planning` 里只放转换真实产出的键**。`saveMerged` 的合并是
 *    `{...最新, ...patch}`，`undefined` 值的键**会把最新的值覆盖成 undefined**，
 *    等于删掉。所以绝不能写成 `{ ...latest, outline, characters: maybeUndefined }`。
 *    这里再兜一层：显式剔除值为 `undefined` 的键，让调用方写错也不至于丢数据。
 *    （`null` 不剔 —— 目前没有任何键用 `null` 表示「清空」，真要清空得写空数组并说明理由。）
 */
export async function saveConversion(
  projectId: string,
  planning: Planning,
  mindmaps?: Planning["mindmaps"],
): Promise<{ content: Planning; generation: number }> {
  const patch: Planning = {};
  for (const [key, value] of Object.entries(planning)) {
    if (value !== undefined) (patch as Record<string, unknown>)[key] = value;
  }
  // mindmaps 只在对方明确要打「已转换」标时才带上；不传 = 完全不碰脑图数据
  if (mindmaps !== undefined) patch.mindmaps = mindmaps;
  return saveMerged(projectId, patch);
}
