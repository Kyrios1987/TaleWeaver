// 「谁改的这一层」的收口测试（1.8.7）。
//
// 守的是这条漂移：`source` / `touched` 以前散在三四条路径上各写各的——
// `toMapPlan` 初值写 `source:"rule"`、`applyHits` 命中写 `source:"ai"`、
// 用户手改只写 `touched`、`applyNovelRule` 又直接赋根节点。漏盖一次就是永久说不清，
// 落盘之后没有任何办法反推「这一层到底是谁定的」。
//
// 1.8.7 起所有写入只走 `stampNode` / `stampJudged`，本文件锁住这四个语义：
//   ① AI 判定 → source="ai"，并清掉上一轮失败的 fellBack / needsManual；
//   ② 规则兜底 → source="rule"，层级来自 ruleLevelAt；
//   ③ 用户手改 → 只盖 touched，**不动** source（§5.3）；
//   ④ touched 的节点不会被后续规则/判定覆盖。
//
// 跑法：npm test（见 tests/run.mjs）。

import { stampJudged, stampNode } from "../src/mindmap/convert/model";
import { applyNovelRule, ruleLevelAt } from "../src/mindmap/convert/rules";
import type { MapNode, MapPlan } from "../src/types";

let passed = 0;
function ok(cond: boolean, label: string, detail = ""): void {
  if (!cond) {
    console.error(`FAIL  ${label}${detail ? `  — ${detail}` : ""}`);
    throw new Error(`FAIL ${label}${detail ? `: ${detail}` : ""}`);
  }
  passed += 1;
  console.log(`PASS  ${label}`);
}

function node(key: string, depth: number, extra: Partial<MapNode> = {}): MapNode {
  return {
    key,
    text: key,
    depth,
    level: "note",
    source: "rule",
    children: [],
    ...extra,
  } as MapNode;
}

// T1 手改只盖 touched，不改 source（§5.3）
{
  const n = node("n1", 2, { source: "ai" });
  stampNode(n, "manual", "chapter");
  ok(n.touched === true, "T1 手改盖上 touched");
  ok(n.source === "ai", "T1 手改不改写 source（原来谁判的还是谁判的）", `source=${n.source}`);
  ok(n.level === "chapter", "T1 手改同时写层级");
}

// T2 手改可以被重复调用，touched 保持 true 且仍不改 source
{
  const n = node("n1", 2, { source: "rule" });
  stampNode(n, "manual", "plot");
  stampNode(n, "manual", "volume");
  ok(n.touched === true && n.source === "rule" && n.level === "volume", "T2 连续手改：只改层级，source 不动");
}

// T3 AI 判定：盖 source="ai"，并清掉上一轮失败留下的两个标记（P1-06）
{
  const n = node("n2", 2, { fellBack: true, needsManual: true, source: "rule" });
  stampJudged(n, "ai", "chapter");
  ok(n.source === "ai", "T3 AI 判定写 source=ai");
  ok(n.level === "chapter", "T3 AI 判定写层级");
  ok(!n.fellBack && !n.needsManual, "T3 AI 判定清掉 fellBack / needsManual", `fellBack=${n.fellBack} needsManual=${n.needsManual}`);
  ok(!n.touched, "T3 AI 判定不伪造 touched（人没复核过就是没复核过）");
}

// T4 规则兜底：盖 source="rule"；判定成功同样要清失败标记
{
  const n = node("n3", 3, { fellBack: true, needsManual: true, source: "ai" });
  stampJudged(n, "rule", "plot");
  ok(n.source === "rule" && n.level === "plot", "T4 规则兜底写 source=rule + 层级");
  ok(!n.fellBack && !n.needsManual, "T4 规则兜底（判定成功）也清失败标记");
}

// T5 applyNovelRule：根恒为 note + rule；深度 1 的分支按规则铺层级
{
  const branch = node("n1", 1);
  branch.children = [node("n1.1", 2), node("n1.2", 2)];
  branch.children[0].children = [node("n1.1.1", 3)];
  const plan = { root: node("n0", 0, { children: [branch] }), byKey: new Map() } as unknown as MapPlan;

  applyNovelRule(plan);

  ok(plan.root.level === "note" && plan.root.source === "rule", "T5 根恒为 note / rule");
  ok(branch.level === ruleLevelAt(1) && branch.source === "rule", "T5 第一层按规则铺");
  ok(branch.children[0].level === ruleLevelAt(2), "T5 第二层按规则铺");
  ok(branch.children[0].children[0].level === ruleLevelAt(3), "T5 第三层及以后按规则铺");
}

// T6 用户手改过的分支不被规则覆盖（否则他明确指定的层级会被抹平）
{
  const kept = node("n1", 1, { touched: true, level: "chapter", source: "rule" });
  kept.children = [node("n1.1", 2, { touched: true, level: "plot" })];
  const plan = { root: node("n0", 0, { children: [kept] }), byKey: new Map() } as unknown as MapPlan;

  applyNovelRule(plan);

  ok(kept.level === "chapter", "T6 touched 节点不被规则覆盖", `level=${kept.level}`);
  ok(kept.children[0].level === "plot", "T6 touched 子树整棵不重铺", `level=${kept.children[0].level}`);
}

console.log(`\n${passed} assertions passed`);
