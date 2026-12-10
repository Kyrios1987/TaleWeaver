// 脑图 → 层级：规则引擎（1.8.0 T04，P0-13 / D-2 / D-5 ③）
//
// 规则只有一套：**根的子节点 = 卷，再下一层 = 章，第 3 层起（相对分支）一律 plot**。
// 差别只在「从哪一层起算」：
//   · applyNovelRule(plan)                —— 从根起算（无 AI 的小说全量走规则）
//   · applySubtreeRule(plan, branchKey)   —— 从某个一级分支起算（AI 失败后单分支回落）
//
// 为什么只有一个实现：PRD P0-13 与「单分支回落」用的是同一条规则，分散写必然漂移
// （一处改了「第几层是章」，另一处没改，用户会看到同一份脑图在两条路径上卷章数不同）。
//
// 本文件是纯函数层：不碰 React、不碰 IPC、不读 localStorage，可被单测直接调用。

import type { MapNode, MapPlan, NodeLevel, ProjectType } from "../../types";
import { stampNode } from "./model";

/**
 * 该作品类型是否**必须**靠 AI 才能转换。
 *
 * 小说有固定层级规则（卷 → 章 → 章纲），断网也能走通；剧本四类（影视 / 舞台 / 短剧 / 动漫）
 * 的层级语义无法用固定规则推断，**不做静默降级**（PRD P0-14：宁可拦截，不静默出错）。
 */
export function requiresAi(kind: ProjectType): boolean {
  return kind !== "novel";
}

/**
 * 相对层级 → 层级（relDepth 从 1 起算，1 = 「卷」那一层）。
 *
 * 1 → volume、2 → chapter、3 及更深 → plot。
 * 第 3 层不是「第 3 层是 plot」，而是「第 3 层及以下全部是 plot」——
 * 小说 4 层、6 层脑图都靠这一条收敛（D-5 ③：不折叠，原层数完整入库）。
 */
export function ruleLevelAt(relDepth: number): NodeLevel {
  if (relDepth <= 1) return "volume";
  if (relDepth === 2) return "chapter";
  return "plot";
}

/**
 * 给一棵子树按规则赋层级。
 *
 * `markFellBack = true` 时给子树每个节点打 `fellBack`（预览行显示「本分支已回落规则」）；
 * 为 false 时**清掉**旧的 `fellBack` —— 一次干净的规则重算之后，「曾回落」这个历史不再成立。
 * `needsManual` 同理清掉：规则已经给出了确定层级，不需要用户手动指定了。
 */
function assignTree(top: MapNode, markFellBack: boolean): void {
  const visit = (n: MapNode, relDepth: number): void => {
    // 用户已表达过这一支（改过层级）：连同子树一律不重铺，否则他明确拒绝的分支会被建进作品库
    if (n.touched) return;
    stampNode(n, "rule", ruleLevelAt(relDepth));
    if (markFellBack) n.fellBack = true;
    else delete n.fellBack;
    delete n.needsManual;
    for (const child of n.children) visit(child, relDepth + 1);
  };
  visit(top, 1);
}

/**
 * 小说 4 层规则（P0-13 / D-2）：根的子节点 = 卷，再下一层 = 章，第 3 层起 = plot。
 *
 * 根自身恒为 `note`（D-2：根只作主题容器，不建卷不建章），且**不受**任何规则影响。
 * 所有被赋值的节点 `source = "rule"`。
 */
export function applyNovelRule(plan: MapPlan): void {
  stampNode(plan.root, "rule", "note");
  delete plan.root.fellBack;
  delete plan.root.needsManual;
  for (const branch of plan.root.children) assignTree(branch, false);
}

/**
 * 只对某一个一级分支的子树跑同一套规则（相对该分支起算：分支自身 = 卷、其子 = 章、更深 = plot）。
 *
 * 用途：AI 判定失败后小说类型**单分支回落**（§4.4.3 兜底表）。
 * 剧本四类**不要调用它** —— 剧本没有可回的规则，失败一律标 `needsManual`（见 ai.ts）。
 *
 * @param branchKey 一级分支的 key（`plan.root.children[i].key`，形如 `n2`）
 * @param fellBackMark 是否给子树打「已回落规则」标。默认 false；
 *        AI 失败回落时必须显式传 true（只有失败语义才该打这个标）。
 */
export function applySubtreeRule(plan: MapPlan, branchKey: string, fellBackMark = false): void {
  const top = plan.byKey.get(branchKey);
  if (!top) return;
  // 传入根 key 时按全量规则处理：根永远不能变成 volume（否则整棵树会多建一个卷）
  if (top.key === plan.root.key) {
    applyNovelRule(plan);
    return;
  }
  assignTree(top, fellBackMark);
}