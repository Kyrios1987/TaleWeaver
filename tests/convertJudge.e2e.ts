// 脑图「转为小说/剧本」的 AI 判定链路端到端回归闸（1.8.1）
//
// 守的是 1.8.0 现场事故的那两条，以及它们周边的契约：
//   T1  signal.stop = true  → 一个请求都不发（StrictMode 重复挂载曾经让这里永远为 true）
//   T2  正常路径            → 调用次数恰等于一级分支数，结果按 key 回填，温度/超时原样透传
//   T3  模型答非所问        → 整支失败 + 小说回落规则（fellBack），不静默产出空结构
//   T4  401 鉴权失败        → 判为 fatal，不再发起后续分支
//   T5  解析器比例闸        → 50% 边界（2/4 过、1/4 不过）
//   T6  requiresAi          → 只有小说能脱离 AI，剧本四类必须 AI
//
// 跑法：npm test（见 tests/run.mjs）。

import { stub } from "./stubClient";
import { toMapPlan } from "../src/mindmap/convert/model";
import { judgeByBranches, parseJudgeLines, isFatalAiError, MIN_VALID_RATIO } from "../src/mindmap/convert/ai";
import { requiresAi } from "../src/mindmap/convert/rules";
import type { MindNode } from "../src/mindmap/nodeText";
import type { MapNode, MapPlan } from "../src/types";

let passed = 0;
function ok(cond: boolean, label: string, detail = ""): void {
  if (!cond) {
    console.error(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
    throw new Error(`FAIL ${label}${detail ? `: ${detail}` : ""}`);
  }
  passed += 1;
  console.log(`PASS  ${label}`);
}

function tree(text: string, kids: MindNode[] = []): MindNode {
  return kids.length ? { data: { text }, children: kids } : { data: { text } };
}

/** 两个一级分支：第一卷（章×2）、角色表（角色） */
function twoBranchPlan(): MapPlan {
  return toMapPlan(
    tree("全书", [
      tree("第一卷", [tree("第一章"), tree("第二章")]),
      tree("角色表", [tree("林昭")]),
    ]),
    "novel",
  );
}

/** 四个一级分支，用来验 fatal 短路（并发 2，所以能分辨「发起 2 次」与「发起 4 次」） */
function fourBranchPlan(): MapPlan {
  return toMapPlan(
    tree("全书", [tree("一"), tree("二"), tree("三"), tree("四")]),
    "novel",
  );
}

function branchKeys(plan: MapPlan, branch: string): string[] {
  const top = plan.root.children.find((c) => c.key === branch);
  if (!top) throw new Error(`fixture 里没有分支 ${branch}`);
  const out: string[] = [];
  const walk = (n: MapNode): void => {
    out.push(n.key);
    n.children.forEach(walk);
  };
  walk(top);
  return out;
}

// ── T1：中断预算内不发请求 ────────────────────────────────────────────────
async function t1(): Promise<void> {
  stub.reset();
  const plan = twoBranchPlan();
  const before = plan.root.children.length;
  const seen: unknown[] = [];
  await judgeByBranches(plan, "novel", {
    signal: { stop: true },
    onBranch: (r) => seen.push(r),
  });
  ok(before === 2, "T1 fixture has 2 top-level branches", `got ${before}`);
  ok(stub.calls.length === 0, "T1 stop=true issues zero AI requests", `calls=${stub.calls.length}`);
  ok(seen.length === 0, "T1 stop=true fires no onBranch callback", `callbacks=${seen.length}`);
}

// ── T2：正常路径，调用次数 + 回填 + 透传 ──────────────────────────────────
async function t2(): Promise<void> {
  stub.reset();
  const plan = twoBranchPlan();
  // 模型把两条分支的 key 一起答也没关系：解析器只认本分支的 keys
  stub.reply = () => ({
    content: [
      "n1|卷|第一卷",
      "n1.1|章|第一章",
      "n1.2|章|第二章",
      "n2|角色|林昭",
      "n2.1|设定|林昭传",
    ].join("\n"),
  });
  const outcomes: { failed: boolean }[] = [];
  await judgeByBranches(plan, "novel", {
    signal: { stop: false },
    onBranch: (r) => outcomes.push(r),
  });
  ok(stub.calls.length === 2, "T2 one request per top-level branch", `calls=${stub.calls.length}`);
  ok(stub.calls.every((c) => c.temperature === 0.2), "T2 judge temperature is pinned to 0.2");
  ok(stub.calls.every((c) => c.timeoutMs === 45_000), "T2 per-branch timeout stays 45000ms");
  ok(outcomes.length === 2 && outcomes.every((o) => !o.failed), "T2 no branch reported as failed");
  const chapter = plan.byKey.get("n1.1");
  const character = plan.byKey.get("n2");
  ok(chapter?.level === "chapter", "T2 n1.1 land on chapter", `level=${chapter?.level}`);
  ok(chapter?.source === "ai", "T2 n1.1 marked source=ai", `source=${chapter?.source}`);
  ok(character?.level === "character", "T2 n2 land on character", `level=${character?.level}`);
  ok(plan.byKey.get("n2.1")?.level === "setting", "T2 n2.1 land on setting");
}

// ── T3：模型答非所问 → 整支失败 + 小说回落规则 ───────────────────────────
async function t3(): Promise<void> {
  stub.reset();
  const plan = twoBranchPlan();
  stub.reply = () => ({ content: "抱歉，我无法完成这个任务。" });
  const outcomes: { failed: boolean; reason?: string }[] = [];
  await judgeByBranches(plan, "novel", {
    signal: { stop: false },
    onBranch: (r) => outcomes.push(r),
  });
  ok(stub.calls.length === 2, "T3 still one request per branch", `calls=${stub.calls.length}`);
  ok(outcomes.length === 2 && outcomes.every((o) => o.failed), "T3 every branch reported failed");
  ok(
    outcomes.every((o) => (o.reason ?? "").includes("判定结果无法解析")),
    "T3 failure reason is readable (行数/节点数)",
    outcomes.map((o) => o.reason).join(" | "),
  );
  ok(plan.byKey.get("n1")?.fellBack === true, "T3 novel falls back to rules instead of empty structure");
  ok(plan.byKey.get("n1.1")?.level === "chapter", "T3 rule fallback still lands chapter level");
}

// ── T4：401 fatal 短路 ──────────────────────────────────────────────────
async function t4(): Promise<void> {
  ok(
    isFatalAiError("API 返回错误（401 Unauthorized）：invalid api key"),
    "T4 401 is classified fatal",
  );
  stub.reset();
  const plan = fourBranchPlan();
  stub.error = "API 返回错误（401 Unauthorized）：invalid api key";
  const outcomes: { fatal?: boolean }[] = [];
  await judgeByBranches(plan, "novel", {
    signal: { stop: false },
    onBranch: (r) => outcomes.push(r),
  });
  ok(stub.calls.length >= 1, "T4 at least one request attempted", `calls=${stub.calls.length}`);
  ok(stub.calls.length < 4, "T4 fatal stops further branches", `calls=${stub.calls.length} of 4`);
  ok(outcomes.some((o) => o.fatal === true), "T4 outcome carries fatal flag");
}

// ── T5：解析器比例闸的 50% 边界 ─────────────────────────────────────────
function t5(): void {
  const keys = new Set(["a", "b", "c", "d"]);
  ok(MIN_VALID_RATIO === 0.5, "T5 MIN_VALID_RATIO is 0.5", `got ${MIN_VALID_RATIO}`);
  const half = parseJudgeLines("a|chapter|\nb|chapter|", keys);
  ok(!half.failed, "T5 2/4 = 50% counts as success", `failed=${half.failed}`);
  const quarter = parseJudgeLines("a|chapter|", keys);
  ok(quarter.failed, "T5 1/4 = 25% counts as failure", `failed=${quarter.failed}`);
  const garbage = parseJudgeLines("我已经理解了你的要求，下面是判断：", keys);
  ok(garbage.failed, "T5 prose with no protocol lines fails");
}

// ── T6：requiresAi ──────────────────────────────────────────────────────
function t6(): void {
  ok(requiresAi("novel") === false, "T6 novel can be judged by rules alone");
  ok(requiresAi("film") === true, "T6 film requires AI");
  ok(requiresAi("stage") === true, "T6 stage requires AI");
  ok(requiresAi("short") === true, "T6 short requires AI");
  ok(requiresAi("animation") === true, "T6 animation requires AI");
}

// ── T7：输出被截断时要说是截断，不许甩锅给模型 ───────────────────────────
async function t7(): Promise<void> {
  stub.reset();
  const plan = twoBranchPlan();
  // 模型只写了第一行就被输出上限掐断（推理模型的思考 token 与回答共用预算）
  stub.reply = () => ({ content: "n1|卷|第一卷", finishReason: "length" });
  const outcomes: { failed: boolean; reason?: string }[] = [];
  await judgeByBranches(plan, "novel", {
    signal: { stop: false },
    onBranch: (r) => outcomes.push(r),
  });
  ok(stub.calls.length === 2, "T7 one request per branch", `calls=${stub.calls.length}`);
  ok(outcomes.length === 2 && outcomes.every((o) => o.failed), "T7 truncated branch reported failed");
  ok(
    outcomes.every((o) => (o.reason ?? "").includes("截断")),
    "T7 failure reason names truncation instead of blaming the model",
    outcomes.map((o) => o.reason).join(" | "),
  );
  ok(plan.byKey.get("n1")?.fellBack === true, "T7 novel still falls back to rules");
}

// ── T8：finish_reason=stop 的正常失败不该被说成截断 ───────────────────────
async function t8(): Promise<void> {
  stub.reset();
  const plan = twoBranchPlan();
  stub.reply = () => ({ content: "抱歉，我无法完成这个任务。", finishReason: "stop" });
  const outcomes: { failed: boolean; reason?: string }[] = [];
  await judgeByBranches(plan, "novel", {
    signal: { stop: false },
    onBranch: (r) => outcomes.push(r),
  });
  ok(
    outcomes.every((o) => !(o.reason ?? "").includes("截断")),
    "T8 a complete-but-useless answer is not labelled as truncation",
    outcomes.map((o) => o.reason).join(" | "),
  );
  ok(
    outcomes.every((o) => (o.reason ?? "").includes("判定结果无法解析")),
    "T8 it still gets the parse-failure reason",
  );
}

await t1();
await t2();
await t3();
await t4();
t5();
t6();
await t7();
await t8();

console.log(`\n${passed} assertions passed`);
