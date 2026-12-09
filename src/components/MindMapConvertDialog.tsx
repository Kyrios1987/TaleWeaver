// 脑图 → 大纲 / 角色 / 设定：转换确认页（1.8.0 T05）
//
// 形态：**窗内浮层**，不是操作系统弹窗。它盖住脑图窗的侧栏 + 画布，但保留顶部 30px 拖拽条
// （那一条是脑图窗唯一的拖窗手段，盖掉就拖不动窗口了）。
//
// 三条纪律（写错会静默出错，见《1.8.0-架构设计》§5.3 / §6.2 / §8.6）：
//
// ① **预览里的数字只能来自 `countPlan`**。本文件不数任何东西 —— 一旦这里自己算一遍
//    「这里算不算一章」，预览说 3 卷、执行建出 5 卷的 bug 就会回来（P0-10 ③）。
// ② **取消 / Esc 零写入**。整页只在 `execute()` 里写盘，任何其它路径都不碰 IPC。
// ③ **D-1 不设默认值**：清空重建时「正文怎么处理」必须当场选，没有缺省选项，
//    选「连正文一起删」还要再过一道不可恢复确认。
//
// 判定来源（规则 / AI）由 T04 的 rules.ts / ai.ts 负责，**原地改 plan**；本文件只读 + 触发重渲染。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { emit } from "@tauri-apps/api/event";
import { api } from "../api/client";
import { useAiState } from "../api/ai";
import { applyNovelRule, requiresAi } from "../mindmap/convert/rules";
import { judgeByBranches, type BranchOutcome } from "../mindmap/convert/ai";
import { execute } from "../mindmap/convert/apply";
import {
  LEVEL_LABEL,
  LEVEL_ORDER,
  countPlan,
  docUnit,
  groupLabel,
  landIndex,
  nodeCountOf,
  shortLabel,
  targetLabel,
  toMapPlan,
} from "../mindmap/convert/model";
import { rootOf } from "../mindmap/nodeText";
import { errText } from "../errors";
import { useConfirm } from "./panels/PanelKit";
import MindMapConvertResult from "./MindMapConvertResult";
import type {
  ConvertCounts,
  ConvertDest,
  ConvertDraft,
  ConvertReport,
  ConvertTargets,
  MapNode,
  MapPlan,
  MindMapItem,
  NodeLevel,
  ProjectDetails,
  ProjectType,
} from "../types";

/** 大文件护栏阈值（PRD P1-02 / 架构默认）。超了先确认一次，不静默拒绝 */
const BIG_NODE_COUNT = 1500;

/** AI 判定阶段（决定顶部提示与「开始转换」是否可点） */
type AiPhase =
  /** 还没拿到 useAiState 的结果，或详情未就绪 */
  | "idle"
  /** 无 AI 的小说：已按固定规则映射 */
  | "rule"
  /** 无 AI 的剧本：拦截（不产生任何映射） */
  | "blocked"
  /** AI 分批判定中 */
  | "judging"
  /** AI 判定结束（含部分分支失败） */
  | "done"
  /** 用户点了「中断」 */
  | "stopped";

interface Props {
  projectId: string;
  /** 要转换的脑图（手建 / 导入均可，P0-07） */
  mindmap: MindMapItem;
  /** 关闭浮层（取消 / Esc / 完成） */
  onClose: () => void;
  /** 转换已真正写盘（用于给脑图清单打「已转换」角标） */
  onConverted: () => void;
}

/** 作品类型的中文名（只用于「新开作品」的类型选择器，与书架口径一致） */
const TYPE_NAMES: Record<ProjectType, string> = {
  novel: "小说",
  film: "影视剧本",
  stage: "舞台剧本",
  short: "短剧",
  animation: "动漫",
};

const ALL_TYPES: ProjectType[] = ["novel", "film", "stage", "short", "animation"];

export default function MindMapConvertDialog({ projectId, mindmap, onClose, onConverted }: Props) {
  // 确认 / 重建这类二次确认仍走全项目统一弹窗（样式与其它删除入口一致）
  const { ask, dialog } = useConfirm();

  // 脑图树只读一次：转换期间画布可能被别的窗口改（本浮层盖住了画布，用户改不了），
  // 所以进来时快照一份，之后所有判定都基于这一份，行为可预期。
  const tree = useMemo(() => rootOf(mindmap), [mindmap]);
  const nodeCount = useMemo(() => nodeCountOf(tree), [tree]);
  // ⚠️ 冻结契约提供的唯一构造入口（§5.3）。level 初值一律 note，由规则 / AI 覆盖。
  const [plan] = useState<MapPlan>(() => toMapPlan(tree));
  /** plan 是被 T04 原地改的，靠这个计数器强制重渲染（不 clone 树，避免 key 失联） */
  const [rev, setRev] = useState(0);

  const [details, setDetails] = useState<ProjectDetails | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [dest, setDest] = useState<ConvertDest>("append");
  const [targets, setTargets] = useState<ConvertTargets>({ outline: true, characters: true, setting: true });
  const [newTitle, setNewTitle] = useState(mindmap.name);
  const [newType, setNewType] = useState<ProjectType>("novel");

  const [aiPhase, setAiPhase] = useState<AiPhase>("idle");
  const [judge, setJudge] = useState({ done: 0, total: 0, failed: 0, fatal: false });
  const { state: aiState, available: aiOk } = useAiState();
  /** AI 中断信号：Tauri invoke 无法真正掐断在途 HTTP，这里是「不再发新分支 + 丢弃后续结果」 */
  const stopRef = useRef<{ stop: boolean }>({ stop: false });
  const judgedRef = useRef(false);
  /**
   * 是否已经铺过一次规则映射。
   *
   * 用 ref 而不是读 `aiPhase`：两个判定 effect 在**同一次 commit** 里跑，
   * 前一个 effect 里 `setAiPhase("rule")` 还没生效，后一个读 state 会读到旧值并再铺一遍。
   * `applyNovelRule` 本身幂等（同样的树得到同样的层级），但重铺会把 `touched` 抹掉 ——
   * 用户刚手改的两行会在切换去向时被静默还原，属于难查的那种 bug。
   */
  const ruleRef = useRef(false);

  const [busyText, setBusyText] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);

  /** 大文件护栏：0 = 未触发；1 = 等待用户确认；2 = 已确认 */
  const [bigGate, setBigGate] = useState<0 | 1 | 2>(nodeCount > BIG_NODE_COUNT ? 1 : 0);
  /** D-1：清空重建前必须选正文处理方式（没有默认值） */
  const [rebuildGate, setRebuildGate] = useState(false);

  const [view, setView] = useState<"confirm" | "result">("confirm");
  const [report, setReport] = useState<ConvertReport | null>(null);

  // ── 作品详情：类型（决定要不要 AI）+ 现有卷章数（追加 / 重建的文案要用真数）──
  useEffect(() => {
    let alive = true;
    void api
      .projectDetails(projectId)
      .then((d) => {
        if (!alive) return;
        setDetails(d);
        setNewType(d.type);
      })
      .catch((e) => {
        if (alive) setLoadError(errText(e));
      });
    return () => {
      alive = false;
    };
  }, [projectId]);

  const projectType: ProjectType = details?.type ?? "novel";
  const projectTitle = details?.title ?? "";
  const existingGroups = details?.groups.length ?? 0;
  const existingDocs = details?.documents.length ?? 0;

  /** 实际会按哪个类型转换：新开作品 = 用户选的类型，否则 = 当前作品类型 */
  const effType: ProjectType = dest === "new" ? newType : projectType;
  const gUnit = groupLabel(effType);
  const dUnit = docUnit(effType);
  // 剧本四类没有可回落的固定规则（PRD 第 6 节）：无 AI 时只允许「不建大纲」的目标
  const needsAi = requiresAi(effType);

  /**
   * 把「实际转换类型」写回 plan —— `countPlan(plan, targets)` 的签名不能改（T03 与测试都在用），
   * 它只能从 `plan.type` 取类型（见 `model.ts` 的 `ctxOf`）。
   *
   * ⚠️ 不写会**静默**产生「预览 ≠ 执行」：`toMapPlan(tree)` 没带类型 ⇒ `plan.type` 是 undefined
   * ⇒ 预览一律按小说算（卷就是卷）；而 `execute` 里 `draft.newType ?? 作品类型` 拿到的是短剧
   * ⇒ 同一个 `volume` 节点在短剧里落成「集」（looseDocument）。于是预览说「2 卷」、执行建出
   * 「0 卷 2 集」。短剧是**唯一**会踩到这条的类型，也正好是最没人手测的那条。
   *
   * 另外这一写只动类型，不动 level：判定结果与类型无关（AI/规则给的层级是通用的），
   * 切换目的地在 rebuild / append 之间来回时也不该重判、不该冲掉用户改过的层级。
   */
  useEffect(() => {
    // 类型还没读回来之前不要写：那时 `effType` 只是 "novel" 这个兜底值，
    // 先按小说记下来、再被真实类型覆盖，会让计数条闪一次错数。
    if (!details) return;
    if (plan.type === effType) return;
    plan.type = effType;
    setRev((v) => v + 1);
  }, [details, plan, effType]);

  // ── 判定：进页面就跑一次（§6.2）──
  // ⚠️ 回填 level / source / fellBack / needsManual 全部由 `judgeByBranches` 自己做（见 ai.ts），
  // 本组件只读 plan 并触发重渲染。这里若再回填一遍，就会和 T04 的兜底规则打架。
  //
  // `BranchOutcome` 是**乱序**回调的（并发 2，谁先跑完谁先回调），所以：
  //  · 进度用 `total` 而不是自己数分支数；
  //  · 「哪些分支还没判定」直接看 plan 里的节点状态推导（见 `pendingTops`），
  //    不在这里记账 —— `onBranch` 抛错时记账会漏，而 plan 一定已被回填。
  const onBranch = useCallback((r: BranchOutcome) => {
    setJudge((j) => {
      // total 以 T04 给的为准（它每次回调都带，比自己数分支数可靠）
      const total = r.total > 0 ? r.total : j.total;
      const done = j.done + 1;
      return {
        total,
        done: total > 0 ? Math.min(total, done) : done,
        failed: j.failed + (r.failed ? 1 : 0),
        fatal: j.fatal || r.fatal === true,
      };
    });
    // 已出结果的分支先渲染（PRD 4.2-5）。
    // 这里不再记「哪个分支判过了」——那个事实已经在 plan 的节点上（`applyHits` 先于本回调执行），
    // `pendingTops` 直接读 plan。回调只负责推进度 + 触发重渲染。
    setRev((v) => v + 1);
  }, []);

  useEffect(() => {
    // 等详情（拿类型）与 AI 状态都就绪再判，否则会先按小说规则铺一遍、再被 AI 覆盖
    if (!details || aiState === null) return;
    if (judgedRef.current) return;
    judgedRef.current = true;

    const branches = plan.root.children.length;
    setJudge({ done: 0, total: branches, failed: 0, fatal: false });

    if (!aiOk) {
      if (requiresAi(projectType)) {
        // 剧本四类 + 无 AI：不产生任何映射，顶部给出拦截提示（P0-14）
        setAiPhase("blocked");
        return;
      }
      // 小说 + 无 AI：固定规则直接铺（第一层=卷、第二层=章、更深=情节点），不阻塞
      applyNovelRule(plan);
      ruleRef.current = true;
      setRev((v) => v + 1);
      setAiPhase("rule");
      return;
    }

    // 复位中断标志再开判（P0 回归）：本 effect 要等 details/aiState 就绪才真正跑，
    // 而 React.StrictMode 开发模式的「挂载 → 清理 → 再挂载」会把下面那个清理 effect
    // 的 stop=true 提前写进来。标志一旦为 true 且从不复位，judgeByBranches 里每个分支都会
    // 在第一行命中 `signal.stop` 直接返回「已中断」——一个请求都不发、进度 0/N、phase 直接 done。
    // 用户看到的就是「AI 判定那一步不动了」。每轮判定开始前清一次，清理逻辑只对真正的卸载生效。
    stopRef.current.stop = false;
    setAiPhase("judging");
    const signal = stopRef.current;
    void judgeByBranches(plan, projectType, { onBranch, signal })
      .catch((e) => {
        setError(errText(e));
      })
      .finally(() => {
        setRev((v) => v + 1);
        setAiPhase((p) => (p === "stopped" ? p : "done"));
      });
    // effType 变化不重判：重判会把用户已改的层级冲掉，且 AI 只提供「建议层级」，
    // 作品类型只影响卷章的叫法（groupLabel / docUnit），不影响判定结果。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [details, aiState, aiOk, projectType, plan, onBranch]);

  // 卸载 / 关闭时让在途的 AI 分支不再落结果
  useEffect(() => {
    return () => {
      stopRef.current.stop = true;
    };
  }, []);

  /**
   * 无 AI 时按「最终会写到哪个作品」补一次规则映射。
   *
   * 为什么需要单独这一段：判定 effect 只按**当前作品类型**决定要不要铺规则。当前作品是剧本四类
   * （→ blocked，一个节点都不映射）时，如果用户随后把去向改成「新建作品」并选了小说，
   * 这次转换其实完全能走固定规则 —— 不补这一下，预览里全是「备注」、计数全 0，
   * 用户会以为「这张图转不出东西」，而真相是「还没人给它定层级」。
   *
   * 幂等：`aiPhase` 已经是 rule / done 时不再覆盖（否则会把用户逐行改好的层级冲掉）。
   */
  useEffect(() => {
    if (!details || aiState === null) return;
    if (aiOk) return; // 有 AI：判定由上面的 effect 负责
    if (requiresAi(effType)) return; // 剧本四类没有可回的规则
    if (ruleRef.current) return; // 已经铺过（含「本作品是小说」那条路径）
    applyNovelRule(plan);
    ruleRef.current = true;
    setRev((v) => v + 1);
    setAiPhase("rule");
  }, [details, aiState, aiOk, effType, plan]);

  // ── 计数：唯一来源 countPlan（P0-10 ③ / P0-11 ⑤）──
  const counts: ConvertCounts = useMemo(() => countPlan(plan, targets), [plan, targets, rev]);

  /**
   * 落点索引：节点 key → `scanPlan` 算好的处境。
   *
   * ⚠️ 第四列**必须传 `item`**，不能只靠 `atTop`。`targetLabel` 的退化路径只看
   * `level` + 是否在顶层，判不出「顶层情节点无处可挂」「章下面再挂章」这些情况 ——
   * 而 `countPlan` 是走 `scanPlan` 的。两边口径一旦分叉，就是「预览说新建、执行什么都不建」。
   * 这里与 `countPlan` 同一个来源（`scanPlan`），所以预览与计数天然对齐。
   */
  const lands = useMemo(() => landIndex(plan, plan.type ?? "novel"), [plan, rev]);

  // ── 预览行：沿树前序展开（结构不变，只在挂载时算一次）──
  const rows = useMemo(() => {
    const out: MapNode[] = [];
    const walk = (n: MapNode) => {
      for (const child of n.children) {
        out.push(child);
        walk(child);
      }
    };
    walk(plan.root);
    return out;
  }, [plan]);

  /** 被 ignore / note 的整棵子树：行置灰（但下拉仍可用，可改回） */
  const mutedKeys = useMemo(() => {
    // 白名单：只有判定已产出结果时才把 note 当「你主动不要的」压暗
    // （note 也是 toMapPlan 的初值，判定前压暗等于把「还没人看过」说成「你放弃了」）
    const judged = aiPhase === "rule" || aiPhase === "done" || aiPhase === "stopped";
    const muted = new Set<string>();
    const walk = (n: MapNode, inherited: boolean) => {
      for (const child of n.children) {
        const cut = inherited || child.level === "ignore" || (judged && child.level === "note");
        if (cut) muted.add(child.key);
        walk(child, cut);
      }
    };
    walk(plan.root, false);
    return muted;
  }, [plan, rev, aiPhase]);

  /** 剧本四类 AI 失败后「请手动指定」的节点数：>0 时底部要提醒用户还有东西没指定 */
  const manualCount = useMemo(() => {
    let total = 0;
    const walk = (n: MapNode) => {
      for (const child of n.children) {
        if (child.needsManual) total += 1;
        walk(child);
      }
    };
    walk(plan.root);
    return total;
  }, [plan, rev]);

  /**
   * 「还没被真正判定过」的顶层分支集合。
   *
   * 只在 AI 路径下有意义：中断 / fatal 之后，剩下那些分支的节点一直是 `toMapPlan` 的初值
   * （`level = note, source = rule`）—— 界面上会显示「规则」，可规则从没跑过。
   * 这是会误导人的：用户会以为自己看到的是映射结果，实际只是「还没轮到」。
   *
   * ⚠️ **判据直接看数据，不看 `judgedTop` 这本回调账**。
   * 原因（T04 在 `judgeByBranches` 里踩到同一个坑并修了）：`onBranch` 是调用方的代码，
   * 它抛错时「记账」那一行会被跳过，但 `plan` 已经被 `applyHits` 回填好了 ——
   * 回调账与数据事实就此分叉。而 `applyHits` 在回调**之前**就已写完，所以数据永远更可信。
   *
   * 判据为什么精确：`ruleLevelAt` 只返回 volume / chapter / plot，**规则永不产出 `note`**
   * （见 rules.ts）。所以 `source === "rule" && level === "note"` 只可能来自两种情形：
   *   · 没人碰过的初值（`toMapPlan`）—— 就是「未判定」；
   *   · 剧本失败分支（`markNeedsManual` / seal）—— 也没人给出确定层级，同样是「未判定」。
   * 两者都该说「未判定」，符合这里要表达的语义。用户手改过的节点由 `touched` 单独兜住。
   *
   * 一支分支只要有一个节点被 AI 判过，就认为这支「有结局」，整支不再标未判定 ——
   * 因为部分命中时 `applyHits` 会给漏判的节点回落 `ruleLevelAt`（非 note），同样不是初值。
   */
  const pendingTops = useMemo(() => {
    if (!aiOk || judge.total === 0) return null;
    const out = new Set<string>();
    for (const top of plan.root.children) {
      let untouched = false;
      const walk = (n: MapNode) => {
        if (untouched) return;
        if (!n.touched && n.source === "rule" && n.level === "note") untouched = true;
        else for (const c of n.children) walk(c);
      };
      walk(top);
      if (untouched) out.add(top.key);
    }
    return out;
  }, [aiOk, judge.total, plan, rev]);

  /** 节点 key → 顶层分支 key（`n2.1.3` → `n2`；`n2` → `n2`）。路径式短 id 让这只是切一刀 */
  const topBranchOf = useCallback((key: string): string => key.split(".")[0], []);

  // 新开作品：无 AI 时剧本四类不可选（PRD 第 6 节补充规则）。
  // 进入时 newType 取的是当前作品类型，若当前就是剧本且没 AI，要主动落回小说，
  // 否则下拉会停在一个 disabled 的选项上（点开始才发现被拦）。
  useEffect(() => {
    if (dest !== "new" || aiOk) return;
    if (requiresAi(newType)) setNewType("novel");
  }, [dest, aiOk, newType]);

  function setLevel(node: MapNode, level: NodeLevel) {
    // 原地改：plan.byKey 与树持有同一个对象，clone 会让 countPlan 与预览行脱钩
    node.level = level;
    node.touched = true; // UI 打「已调整」角标；不改 source 语义（§5.3）
    // 用户已经亲自指定了层级，就不该再挂着「AI 未判出，请手动指定」
    delete node.needsManual;
    setRev((v) => v + 1);
  }

  // ── 可执行性判定 ──
  const noTarget = !targets.outline && !targets.characters && !targets.setting;
  // 剧本四类在「无 AI」时只禁止建大纲；只转角色 / 设定不受类型限制（PRD 第 6 节补充规则）
  const blockedByAi = needsAi && !aiOk && targets.outline;
  const produced =
    (targets.outline ? counts.volumes + counts.chapters : 0) +
    (targets.characters ? counts.characters : 0) +
    (targets.setting ? counts.settings : 0);
  const emptyMap = plan.root.children.length === 0;
  const needNewTitle = dest === "new" && newTitle.trim().length === 0;
  /**
   * 剧本四类 AI 失败的分支**不回落规则**，全部标了 `needsManual`（§4.4.3 兜底表）。
   * 这些节点必须先由人指定层级才能转换 —— 否则等于用一套「备注」静默产出空结构（PRD 6 节：
   * 宁可拦截，不静默出错）。用户改一次下拉即可清掉这个标（见 setLevel）。
   */
  const manualGate = manualCount > 0;
  const canStart =
    !emptyMap &&
    !noTarget &&
    !blockedByAi &&
    !manualGate &&
    produced > 0 &&
    !needNewTitle &&
    !running &&
    bigGate !== 1;

  /** 底部按钮上的计数（与顶部计数条同源，都是 counts） */
  const buttonCount = useMemo(() => {
    const parts: string[] = [];
    if (targets.outline) {
      if (counts.volumes > 0) parts.push(`${counts.volumes} ${gUnit}`);
      if (counts.chapters > 0) parts.push(`${counts.chapters} ${dUnit}`);
    }
    if (targets.characters && counts.characters > 0) parts.push(`${counts.characters} 个角色`);
    if (targets.setting && counts.settings > 0) parts.push(`${counts.settings} 条设定`);
    return parts.join(" / ");
  }, [counts, targets, gUnit, dUnit]);

  // ── 关闭：零写入，脑图保留（P0-22 / 7.2.12）──
  const close = useCallback(() => {
    if (running) return; // 已经开写了，中途退出没有意义，等这一次结束
    stopRef.current.stop = true;
    onClose();
  }, [running, onClose]);

  // Esc = 取消。捕获阶段拦下，避免被画布 / 库的快捷键先吃掉
  // 依赖用 `confirmOpen` 布尔而不是 `dialog` 元素：每次渲染 `dialog` 都是新的 React 元素，
  // 直接列进依赖会让这个 keydown 监听每帧重挂一次。
  const confirmOpen = Boolean(dialog);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (running) return;
      // 统一确认弹窗（连正文一起删）自己处理 Esc：它挂在 document 捕获阶段，
      // 两个 handler 同层同阶段，谁先注册谁先跑 —— 本浮层先挂载，若不在这里让位，
      // 一次 Esc 会同时关掉确认框和整个浮层（等于替用户取消，还丢了他的选择）。
      if (confirmOpen) return;
      // 重建 / 大文件这两道门自己处理 Esc
      if (rebuildGate) {
        e.stopPropagation();
        setRebuildGate(false);
        return;
      }
      if (bigGate === 1) return;
      e.stopPropagation();
      close();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [close, running, rebuildGate, bigGate, confirmOpen]);

  /** 真正执行写入（唯一会写盘的入口） */
  const run = useCallback(
    async (draft: ConvertDraft) => {
      stopRef.current.stop = true; // 判定中的分支不再落结果，避免写到一半 plan 又变
      setRunning(true);
      setError(null);
      setBusyText("准备中…");
      try {
        const rep = await execute(projectId, plan, draft, { onPhase: (t) => setBusyText(t) });
        setReport(rep);
        setView("result");
        // 打「已转换」标的判据是「真的有东西产出」，不是「零失败」：
        // 只写了纲、写纲失败（outlinePending）时结构也已经建好了，再转一次只会重复建卷章，
        // 打标反而能提醒用户「这张图转过了」。
        const c = rep.created;
        if (c.volumes + c.chapters + c.characters + c.settings > 0) onConverted();
      } catch (e) {
        setError(errText(e));
      } finally {
        setRunning(false);
        setBusyText(null);
      }
    },
    [projectId, plan, onConverted],
  );

  /** 点「开始转换」：清空重建先过 D-1 的门，其余直接执行 */
  function start() {
    if (!canStart) return;
    if (dest === "rebuild") {
      setRebuildGate(true);
      return;
    }
    void run({
      dest,
      targets,
      newTitle: dest === "new" ? newTitle.trim() : undefined,
      newType: dest === "new" ? newType : undefined,
    });
  }

  /** D-1：用户当场选了正文处理方式 */
  function chooseRebuildText(rebuildText: "keep" | "purge") {
    setRebuildGate(false);
    if (rebuildText === "purge") {
      // 不可恢复 → 再过一道统一确认弹窗（危险动作，默认焦点在取消）
      ask({
        title: "连正文一起删？",
        message: (
          <>
            这会把现有的 {existingGroups} {gUnit} / {existingDocs} {dUnit} 连同其中的正文全部删除，
            <b>无法恢复</b>。
            <span className="tw-confirm-sub">建议先「导出作品包」备份。取消则不做任何修改。</span>
          </>
        ),
        confirmText: "删除正文并重建",
        onConfirm: () =>
          void run({
            dest: "rebuild",
            targets,
            rebuildText: "purge",
          }),
      });
      return;
    }
    void run({ dest: "rebuild", targets, rebuildText: "keep" });
  }

  /** 「去设置」：设置弹窗只在主窗里，脑图窗是独立窗口 → 广播跨窗事件 + 写明路径兜底 */
  function goSettings() {
    void emit("tw:open-settings", { tab: "ai" }).catch(() => {});
    setHint("请在主窗顶栏「设置」→「AI 接入」里添加模型并填写 API Key，回来再点「转为…」。");
  }

  function toggleTarget(key: keyof ConvertTargets) {
    // 「清空重建」需要「大纲」才成立（见 chooseDest 的注释）：用户在这里把大纲取消勾选时，
    // 顺手把去向退回「追加到本作品」——比留一个「看着像重建、实际不清空」的状态诚实。
    // 状态更新放在 updater **外面**：updater 必须是纯函数（StrictMode 下会被调两次）。
    const willKeepOutline = key === "outline" ? false : targets.outline;
    if (dest === "rebuild" && !willKeepOutline) setDest("append");
    setTargets((t) => ({ ...t, [key]: !t[key] }));
  }

  /**
   * 切换去向时的一处硬约束：**「清空重建」必须带「大纲」目标**。
   *
   * 原因在 `apply.ts`：清空（`clear_structure`）是 `mode = rebuild` 的副作用，
   * 而 `mode = rebuild` 只在「要写大纲」时才会被发出去（`draft.targets.outline` 为 false 时
   * 整段结构写入被跳过）。所以「清空重建 + 不勾大纲」在语义上是自相矛盾的：
   * 用户以为是「清空本作品结构，再把角色设定搬进来」，实际是「什么都不清，只追加角色设定」——
   * 一个静默的不作为。这里直接把大纲勾上，让「清空重建」永远真的重建。
   */
  function chooseDest(next: ConvertDest) {
    setDest(next);
    if (next === "rebuild" && !targets.outline) {
      setTargets((t) => ({ ...t, outline: true }));
    }
  }

  if (view === "result" && report) {
    return (
      <MindMapConvertResult
        report={report}
        dest={dest}
        projectId={projectId}
        type={effType}
        onClose={onClose}
      />
    );
  }

  /**
   * 底部条左侧的「为什么不能点」提示。顺序 = 用户的处理顺序（先解决拦截，再看有没有东西可转）。
   *
   * ⚠️ `manualCount > 0` 必须排在 `produced === 0` **前面**。
   * 剧本四类 + fatal / 中断时，T04 的 seal 会把未判分支全打上 `needsManual` 但**不改 level**
   * （仍是 note ⇒ 不产出任何实体），于是 `produced === 0` 与 `manualCount > 0` 同时成立。
   * 若按「produced 先」写，用户看到的是「没有可转换的节点」——听起来像这张图废了；
   * 真相是「有 12 个节点等你指定层级」。这两句话对应的操作完全不同，顺序不能错。
   */
  const footHint = emptyMap
    ? "脑图为空，没有可转换的内容"
    : noTarget
      ? "至少选择一项"
      : needNewTitle
        ? "请先填写新作品名"
        : blockedByAi
          ? "剧本类型需要先接入 AI"
          : manualCount > 0
            ? produced === 0
              ? `还有 ${manualCount} 个节点需要先指定层级（点每行左边的下拉）`
              : `将创建 ${buttonCount}（另有 ${manualCount} 个节点还需手动指定层级）`
            : produced === 0
              ? aiPhase === "stopped"
                ? "识别已中断，其余节点仍是「备注」，改成需要的层级后才能转换"
                : aiOk && (aiPhase === "idle" || aiPhase === "judging")
                  ? "正在识别层级，识别完才能计算可转换内容"
                  : "没有可转换的节点"
              : pendingTops && pendingTops.size > 0
                ? `将创建 ${buttonCount}（另有 ${pendingTops.size} 个分支没判定完，转换会跳过它们）`
                : `将创建 ${buttonCount}`;

  return (
    <div className="mmcv" onMouseDown={(e) => e.stopPropagation()}>
      <div className="mmcv-head">
        <span className="mmcv-head-title">转为…</span>
        <span className="mmcv-head-sub" title={mindmap.name}>
          {mindmap.name}
          {projectTitle ? ` · ${projectTitle}` : ""}
          {` · ${nodeCount} 个节点`}
        </span>
        <span className="mmcv-spacer" />
        {busyText && <span className="mmcv-busy">{busyText}</span>}
        <button className="mm-mini" disabled={running} title="取消（不写入任何内容）" onClick={close}>
          ✕
        </button>
      </div>

      <div className="mmcv-body">
        {emptyMap && (
          <div className="mmcv-note warn">脑图为空，没有可转换的内容。请先在画布上给根节点加几个下级主题。</div>
        )}
        {loadError && <div className="mmcv-note danger">{loadError}</div>}
        {error && (
          <div className="mmcv-note danger">
            {error}
            <button className="mmcv-link" onClick={() => setError(null)}>
              知道了
            </button>
          </div>
        )}

        {/* AI 状态：剧本拦截 / 小说规则 / 判定进度。
           前两条的显示条件**从当前状态派生**（`!aiOk && needsAi`），不读 aiPhase ——
           用户把去向从「本作品（剧本）」改成「新建作品 + 小说」时，aiPhase 还停在 blocked，
           用 aiPhase 判断会让拦截横幅一直挂着，而他其实已经能转了。 */}
        {!aiOk && needsAi && (
          <div className="mmcv-note danger">
            剧本类型需要先接入 AI。
            <span className="mmcv-note-sub">
              影视 / 舞台 / 短剧 / 动漫的层级（集→场、幕→场、集、集→分镜）在外部脑图里没有稳定的层级约定，
              固定规则会静默产出错误结构，所以这里宁可拦住。也可以只勾「角色 / 设定」继续。
            </span>
            <button className="mmcv-link" onClick={goSettings}>
              去设置
            </button>
          </div>
        )}
        {!aiOk && !needsAi && (
          <div className="mmcv-note">
            未接入 AI，按「第一层={gUnit}、第二层={dUnit}」规则映射，可逐条调整。
            <button className="mmcv-link" onClick={goSettings}>
              去设置
            </button>
          </div>
        )}
        {aiPhase === "judging" && (
          <div className="mmcv-note">
            <span className="mmcv-progress">
              正在识别层级 {judge.done}/{judge.total} 个分支
              {judge.failed > 0 ? ` · ${judge.failed} 个分支失败` : ""}
            </span>
            <span className="mmcv-bar">
              <span
                className="mmcv-bar-fill"
                style={{ width: `${judge.total > 0 ? Math.round((judge.done / judge.total) * 100) : 0}%` }}
              />
            </span>
            <button
              className="mmcv-link"
              onClick={() => {
                stopRef.current.stop = true;
                setAiPhase("stopped");
              }}
            >
              中断
            </button>
          </div>
        )}
        {aiPhase === "stopped" && (
          <div className="mmcv-note">
            已中断识别：{judge.done}/{judge.total} 个分支有结果，其余节点标「未判定」，可以手动改成需要的层级。
          </div>
        )}
        {aiPhase === "done" && (judge.failed > 0 || judge.fatal) && (
          <div className="mmcv-note warn">
            {judge.fatal
              ? // PRD 7.2.3 原文口径：要说清「已出结果仍可继续转换」，否则用户会以为整次作废
                "额度或鉴权问题，已终止后续识别；已完成的分支结果保留，仍可继续转换。"
              : `${judge.failed} 个分支识别失败`}
            <span className="mmcv-note-sub">
              {needsAi
                ? "剧本类型不回落规则：失败分支的节点已标「请手动指定」，把它们改成需要的层级即可继续。"
                : "小说已对失败分支回落规则（标「已回落规则」），也可逐条再调。"}
              {pendingTops && pendingTops.size > 0
                ? `另有 ${pendingTops.size} 个分支还没判定（标「未判定」），这些节点的层级仍是未定的。`
                : ""}
            </span>
            {judge.fatal && (
              <button className="mmcv-link" onClick={goSettings}>
                去设置
              </button>
            )}
          </div>
        )}
        {hint && <div className="mmcv-note">{hint}</div>}

        {/* ── 第一段：去向三选 ── */}
        <section className="mmcv-sec">
          <div className="mmcv-sec-title">转换到哪里</div>
          <div className="mmcv-dests">
            <label className={`mmcv-dest${dest === "new" ? " active" : ""}`}>
              <input type="radio" name="mmcv-dest" checked={dest === "new"} onChange={() => chooseDest("new")} />
              <span className="mmcv-dest-name">新建作品</span>
              <span className="mmcv-dest-desc">把结果放进一部新作品</span>
            </label>
            <label className={`mmcv-dest${dest === "append" ? " active" : ""}`}>
              <input type="radio" name="mmcv-dest" checked={dest === "append"} onChange={() => chooseDest("append")} />
              <span className="mmcv-dest-name">追加到本作品</span>
              <span className="mmcv-dest-desc">
                {projectTitle || "当前作品"}
                {details ? ` · 现有 ${existingGroups} ${gUnit} / ${existingDocs} ${dUnit}` : ""}
              </span>
            </label>
            <label className={`mmcv-dest${dest === "rebuild" ? " active danger" : ""}`}>
              <input type="radio" name="mmcv-dest" checked={dest === "rebuild"} onChange={() => chooseDest("rebuild")} />
              <span className="mmcv-dest-name">清空重建</span>
              <span className="mmcv-dest-desc">先清空本作品结构再重建</span>
            </label>
          </div>

          {dest === "new" && (
            <div className="mmcv-newproj">
              <label className="mmcv-field">
                作品名
                <input
                  className="mm-input"
                  value={newTitle}
                  maxLength={40}
                  placeholder="给新作品起个名字"
                  onChange={(e) => setNewTitle(e.target.value)}
                />
              </label>
              <label className="mmcv-field">
                类型
                <select
                  className="mm-select"
                  value={newType}
                  onChange={(e) => setNewType(e.target.value as ProjectType)}
                >
                  {ALL_TYPES.map((t) => {
                    // 无 AI 时剧本四类不可选（PRD 第 6 节补充规则）
                    const off = requiresAi(t) && !aiOk;
                    return (
                      <option key={t} value={t} disabled={off} title={off ? "剧本类型需要先接入 AI" : undefined}>
                        {TYPE_NAMES[t]}
                        {off ? "（需要先接入 AI）" : ""}
                      </option>
                    );
                  })}
                </select>
              </label>
            </div>
          )}

          {dest === "rebuild" && (
            <div className="mmcv-note danger">
              将删除现有 {existingGroups} {gUnit} / {existingDocs} {dUnit} 的结构。点「开始转换」时会让你选正文怎么处理，取消则不做任何删除。
            </div>
          )}
        </section>

        {/* ── 第二段：目标多选 ── */}
        <section className="mmcv-sec">
          <div className="mmcv-sec-title">
            转换哪些内容
            <span className="mmcv-sec-hint">至少选择一项</span>
          </div>
          <div className="mmcv-targets">
            <label className={`mmcv-check${targets.outline ? " on" : ""}${needsAi && !aiOk ? " off" : ""}`}>
              <input type="checkbox" checked={targets.outline} onChange={() => toggleTarget("outline")} />
              <span>大纲</span>
              <small>
                {needsAi && !aiOk ? "剧本类型需要先接入 AI" : `${gUnit} / ${dUnit} / ${dUnit}纲`}
              </small>
            </label>
            <label className={`mmcv-check${targets.characters ? " on" : ""}`}>
              <input type="checkbox" checked={targets.characters} onChange={() => toggleTarget("characters")} />
              <span>角色</span>
              <small>姓名 = 节点原文</small>
            </label>
            <label className={`mmcv-check${targets.setting ? " on" : ""}`}>
              <input type="checkbox" checked={targets.setting} onChange={() => toggleTarget("setting")} />
              <span>设定</span>
              <small>子节点 = 子设定</small>
            </label>
          </div>
        </section>

        {/* ── 第三段：映射预览 ── */}
        <section className="mmcv-sec">
          <div className="mmcv-sec-title">映射预览</div>

          <div className="mmcv-counts">
            <span>
              将创建 <b>{counts.volumes}</b> {gUnit} / <b>{counts.chapters}</b> {dUnit} /{" "}
              <b>{counts.characters}</b> 个角色 / <b>{counts.settings}</b> 条设定
            </span>
            {counts.ignored > 0 && <span className="mmcv-counts-dim">跳过 {counts.ignored} 个节点</span>}
            {(counts.dropped ?? 0) > 0 && (
              <span className="mmcv-counts-warn">
                {counts.dropped} 个节点结构上放不下（卷不能嵌套卷），不会创建
              </span>
            )}
            {counts.overflowDepth > 0 && (
              <span className="mmcv-counts-warn">{counts.overflowDepth} 个情节点超纲树 5 层，会被折叠</span>
            )}
            {counts.overLongTitle > 0 && (
              <span className="mmcv-counts-warn">{counts.overLongTitle} 个名称超 100 字，会被截断</span>
            )}
          </div>

          <div className="mmcv-table">
            <div className="mmcv-tr mmcv-th">
              <span className="mmcv-td-level">层级</span>
              <span className="mmcv-td-text">节点文字</span>
              <span className="mmcv-td-src">来源</span>
              <span className="mmcv-td-dest">落点</span>
            </div>
            {rows.map((n) => {
              const muted = mutedKeys.has(n.key);
              const indent = Math.max(0, n.depth - 2) * 14;
              return (
                <div className={`mmcv-tr${muted ? " muted" : ""}`} key={n.key}>
                  <span className="mmcv-td-level">
                    <select
                      className="mm-select mmcv-level"
                      value={n.level}
                      disabled={running || aiPhase === "judging"}
                      title={LEVEL_LABEL[n.level]}
                      onChange={(e) => setLevel(n, e.target.value as NodeLevel)}
                    >
                      {LEVEL_ORDER.map((lv) => (
                        <option key={lv} value={lv}>
                          {LEVEL_LABEL[lv]}
                        </option>
                      ))}
                    </select>
                  </span>
                  <span className="mmcv-td-text" style={{ paddingLeft: indent }} title={n.text}>
                    {n.text.trim() ? shortLabel(n.text, 60) : <i className="mmcv-empty-name">（空）</i>}
                  </span>
                  <span className="mmcv-td-src">
                    {n.touched ? (
                      <span className="mmcv-tag touched">已调整</span>
                    ) : pendingTops && pendingTops.has(topBranchOf(n.key)) ? (
                      // 分支没有确定结局（中断 / fatal / 被 seal）：说「未判定」而不是假报「规则」。
                      // 这里覆盖了剧本四类被 seal 的节点 —— 它们的 level 仍是初值 note，规则从没跑过。
                      // 「能不能继续」由旁边那个 needsManual 角标单独表达，两件事不混为一谈。
                      <span className="mmcv-tag pending">未判定</span>
                    ) : (
                      <span className={`mmcv-tag ${n.source}`}>{n.source === "ai" ? "AI" : "规则"}</span>
                    )}
                    {n.fellBack && <span className="mmcv-tag warn">本分支已回落规则</span>}
                    {n.needsManual && <span className="mmcv-tag danger">AI 未判出，请手动指定</span>}
                  </span>
                  <span className="mmcv-td-dest">
                    {/* 优先用 `scanPlan` 的处境（与 countPlan 同源）；拿不到才退化成 level + atTop。
                        根 depth=1，它的直接子节点 depth=2。 */}
                    {targetLabel(n, { type: effType, item: lands.get(n.key), atTop: n.depth === 2 })}
                  </span>
                </div>
              );
            })}
            {rows.length === 0 && <div className="mmcv-tr mmcv-tr-empty">根节点下没有子节点</div>}
          </div>
        </section>
      </div>

      {/* ── 底部固定操作条 ── */}
      <div className="mmcv-foot">
        <span className="mmcv-foot-hint">{footHint}</span>
        <span className="mmcv-spacer" />
        <button className="tw-btn" disabled={running} onClick={close}>
          取消
        </button>
        <button className="tw-btn primary" disabled={!canStart} onClick={start}>
          {running ? "转换中…" : "开始转换"}
        </button>
      </div>

      {/* 大文件护栏（进入时确认一次） */}
      {bigGate === 1 && (
        <div className="mmcv-gate-mask">
          <div className="mmcv-gate" role="alertdialog" aria-label="脑图较大">
            <div className="mmcv-gate-title">这张脑图较大</div>
            <div className="mmcv-gate-body">
              共 <b>{nodeCount}</b> 个节点（超过 {BIG_NODE_COUNT} 个）。确认页要逐行渲染，打开和调整都可能明显变慢，
              转换本身仍然是一次批量写入。
            </div>
            <div className="mmcv-gate-foot">
              <button className="tw-btn" onClick={close}>
                取消
              </button>
              <button className="tw-btn primary" onClick={() => setBigGate(2)}>
                继续转换
              </button>
            </div>
          </div>
        </div>
      )}

      {/* D-1：清空重建前必须当场选正文处理方式（不设默认值） */}
      {rebuildGate && (
        <div className="mmcv-gate-mask">
          <div className="mmcv-gate" role="alertdialog" aria-label="清空重建">
            <div className="mmcv-gate-title">清空重建：现有正文怎么处理？</div>
            <div className="mmcv-gate-body">
              将清空现有 <b>{existingGroups}</b> {gUnit} / <b>{existingDocs}</b> {dUnit} 的结构，再按这张脑图重建。
              <span className="mmcv-gate-sub">正文有两种处理方式，必须选一种（不选就取消）：</span>
            </div>
            <div className="mmcv-gate-choices">
              <button className="mmcv-choice" onClick={() => chooseRebuildText("keep")}>
                <span className="mmcv-choice-name">正文变未归属</span>
                <span className="mmcv-choice-desc">正文全部保留，只是不再挂在任何{dUnit}下；之后可以再整理</span>
              </button>
              <button className="mmcv-choice danger" onClick={() => chooseRebuildText("purge")}>
                <span className="mmcv-choice-name">连正文一起删（不可恢复）</span>
                <span className="mmcv-choice-desc">这些{dUnit}里的正文会被永久删除，删了找不回来</span>
              </button>
            </div>
            <div className="mmcv-gate-foot">
              <button className="tw-btn" onClick={() => setRebuildGate(false)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {dialog}
    </div>
  );
}