// 「落盘前只提交真变过的键」的行为测试（1.8.0）。
//
// 守的是这条丢数据的路径（写作区 / 资料面板窗都会踩）：
//   ① 窗口 A 内存里 outline = 旧版；
//   ② 脑图窗把大纲转出来落盘（服务端 outline = 新版）；
//   ③ 窗口 A 里有人改一个角色字段 → 防抖到点，把整份快照（含旧 outline）写回去。
// generation 乐观锁在这里无效：版本号是新的，冲突的是内容。
//
// 跑法：npm test（见 tests/run.mjs）。

import { diffOwnedKeys, pickOwned, OWNED_KEYS } from "../src/api/planningKeys";
import type { Planning } from "../src/types";

let passed = 0;
function ok(cond: boolean, label: string, detail = ""): void {
  if (!cond) {
    console.error(`FAIL  ${label}${detail ? `  — ${detail}` : ""}`);
    throw new Error(`FAIL ${label}${detail ? `: ${detail}` : ""}`);
  }
  passed += 1;
  console.log(`PASS  ${label}`);
}

function keys(p: Planning): string[] {
  return Object.keys(p).sort();
}

// T1 没有底稿（首次编辑 / 刚载入）→ 全量提交，但只限自己负责的键
{
  const next = {
    characters: [{ id: "c1", name: "甲" }],
    outline: "# 大纲",
    mindmaps: [{ id: "m1" }],
  } as unknown as Planning;
  const patch = diffOwnedKeys(null, next);
  ok(keys(patch).join(",") === "characters,outline", "T1 首次编辑全量提交，且不含脑图", keys(patch).join(","));
}

// T2 只改角色 → 补丁里不能出现 outline（核心修复点）
{
  const base = { characters: [{ id: "c1", name: "甲" }], outline: "# 旧大纲" } as unknown as Planning;
  const next = { characters: [{ id: "c1", name: "乙" }], outline: "# 旧大纲" } as unknown as Planning;
  const patch = diffOwnedKeys(base, next);
  ok(keys(patch).join(",") === "characters", "T2 只改角色时补丁不含 outline", keys(patch).join(","));
}

// T3 内容深相等、只是对象被重建 → 不算改动
{
  const base = { characters: [{ id: "c1", name: "甲" }], outline: "# 大纲" } as unknown as Planning;
  const next = { characters: [{ id: "c1", name: "甲" }], outline: "# 大纲" } as unknown as Planning;
  ok(Object.keys(diffOwnedKeys(base, next)).length === 0, "T3 深相等不算改动（不写盘）");
}

// T4 复刻真实丢数据场景：脑图窗刚落盘新大纲，这边改角色
{
  const base = { characters: [{ id: "c1", name: "甲" }], outline: "# 旧大纲" } as unknown as Planning;
  const latest = { characters: [{ id: "c1", name: "甲" }], outline: "# 脑图转出来的新大纲" } as unknown as Planning;
  const next = { characters: [{ id: "c1", name: "乙" }], outline: "# 旧大纲" } as unknown as Planning;
  // saveMerged 的合并口径：{...服务端最新, ...本次补丁}
  const merged = { ...latest, ...diffOwnedKeys(base, next) } as Record<string, unknown>;
  ok(merged.outline === "# 脑图转出来的新大纲", "T4 改角色不会盖掉别处刚写的大纲", String(merged.outline));
  ok(
    JSON.stringify(merged.characters) === JSON.stringify([{ id: "c1", name: "乙" }]),
    "T4 角色这次改动照常落盘",
    JSON.stringify(merged.characters),
  );
}

// T5 值为 undefined 的键不进补丁（`{...最新, ...patch}` 里 undefined 等于删除）
{
  const base = { outline: "# 大纲" } as unknown as Planning;
  const next = { outline: undefined } as unknown as Planning;
  ok(Object.keys(diffOwnedKeys(base, next)).length === 0, "T5 undefined 不进补丁（不会删掉已有值）");
}

// T6 一次改了多个键 → 都在
{
  const base = { outline: "# 旧", inspiration: "旧点子" } as unknown as Planning;
  const next = { outline: "# 新", inspiration: "旧点子" } as unknown as Planning;
  ok(keys(diffOwnedKeys(base, next)).join(",") === "outline", "T6 多键改动只取变过的那些", keys(diffOwnedKeys(base, next)).join(","));
}

// T7 底稿只在脑图上不同 → 补丁为空（脑图归脑图窗，本窗不该写它）
{
  const base = { mindmaps: [{ id: "m1" }] } as unknown as Planning;
  const next = { mindmaps: [{ id: "m2" }], typography: { fontSize: 18 } } as unknown as Planning;
  ok(keys(diffOwnedKeys(base, next)).join(",") === "typography", "T7 脑图差异不进本窗补丁", keys(diffOwnedKeys(base, next)).join(","));
}

// T8 pickOwned 仍只留负责的键（saveOwnedPlanning 的兜底）
{
  const src = { characters: [], mindmaps: [{ id: "m1" }], outline: "# 大纲" } as unknown as Planning;
  ok(keys(pickOwned(src)).join(",") === "characters,outline", "T8 pickOwned 剔掉脑图", keys(pickOwned(src)).join(","));
  ok(OWNED_KEYS.includes("outline") && !(OWNED_KEYS as readonly string[]).includes("mindmaps"), "T8 负责键清单界定正确");
}

console.log(`\n${passed} assertions passed`);
