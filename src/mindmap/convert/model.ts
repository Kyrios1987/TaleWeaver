// 脑图 → 作品结构的映射模型（1.8.0）
//
// 本文件是 **T03 建、T04 只读、T05 只读** 的冻结契约（架构设计 §7 协调点）。
// 「预览页显示的卷章数」与「执行后左栏实际的卷章数」必须完全一致（P0-10 ③），
// 唯一的保证方式是：**只有这一份推导代码**。预览组件与执行层都调 `countPlan` / `targetLabel`，
// 不允许在组件里另写一遍「这里算不算一章」。
//
// 落点规则（架构设计 §5.3）：
//   volume     → 建卷（小说=卷 / 影视=集 / 舞台=幕 / 短剧、动漫=集）
//   chapter    → 建章，父 = 最近祖先 volume；没有祖先 → 未归属章
//   plot       → 进最近祖先的章纲树（无章则进卷纲树）
//   character  → 角色卡（姓名 = 完整原文，小传 = 子节点原文按行拼）
//   setting    → 设定条目（子树递归成子设定，无限层）
//   note/ignore→ 不参与任何落点

import { OUTLINE_MAX_DEPTH } from "../../outline";
import { fullTextOf, walkMindTree, type MindNode } from "../nodeText";
import type {
  ConvertCounts,
  ConvertTargets,
  MapNode,
  MapPlan,
  NodeLevel,
  ProjectType,
} from "../../types";

// ── 后端硬限（改这里没用，改的是 service.rs 的 title()）──
/** 卷 / 章名上限，超了整批失败，所以提交前必须自己截 */
export const TITLE_LIMIT = 100;

/** 层级中文名（预览行 / 结果页共用，别在组件里另抄一份） */
export const LEVEL_LABEL: Record<NodeLevel, string> = {
  volume: "卷",
  chapter: "章",
  plot: "情节点",
  character: "角色",
  setting: "设定",
  note: "备注",
  ignore: "忽略",
};

/** 下拉框里的顺序：常用的在前，忽略在最后 */
export const LEVEL_ORDER: NodeLevel[] = [
  "volume",
  "chapter",
  "plot",
  "character",
  "setting",
  "note",
  "ignore",
];

/** 按作品类型给「卷」这一层的实际叫法（与左栏一致，不是新造词） */
export function groupLabel(type: ProjectType): string {
  switch (type) {
    case "film":
      return "集";
    case "stage":
      return "幕";
    case "short":
    case "animation":
      return "集";
    default:
      return "卷";
  }
}

/** 按作品类型给「章」这一层的实际叫法 */
export function docUnit(type: ProjectType): string {
  switch (type) {
    case "film":
      return "场";
    case "stage":
      return "场";
    case "animation":
      return "分镜";
    default:
      return "章";
  }
}

/** 短剧是单层（只有集、没有场），转换时一律落到 looseDocuments */
export function isSingleLayer(type: ProjectType): boolean {
  return type === "short";
}

// ===== 从脑图树构建映射模型 =====

/**
 * key 用「路径式短 id」而不是 uuid：`n1` / `n2` / `n2.1`。
 * 理由（架构设计 §8.2）：要短、要让 AI 原样回显。用节点文字当标识不行 ——
 * 同名节点太常见（都叫「第一章」），匹配必然串味。
 */
function childKey(parentKey: string, index: number): string {
  // 根的子节点：n1 / n2 / n3；更深：n2.1 / n2.1.3
  return parentKey === "n" ? `n${index + 1}` : `${parentKey}.${index + 1}`;
}

/**
 * 脑图树 → MapPlan。**初始化时 level 一律是 `note`**，等规则引擎或 AI 来改；
 * 只有根是特例（D-2：根只作主题容器，永远不建卷不建章）。
 *
 * 注意 `text` 用的是 `fullTextOf`（完整原文），不是画布上显示的前 20 字。
 */
export function toMapPlan(tree: MindNode, type?: ProjectType): MapPlan {
  const byKey = new Map<string, MapNode>();

  const build = (node: MindNode, key: string, depth: number): MapNode => {
    const mapped: MapNode = {
      key,
      text: fullTextOf(node),
      depth,
      level: "note",
      source: "rule",
      children: [],
    };
    byKey.set(key, mapped);
    mapped.children = (node.children ?? []).map((child, i) => build(child, childKey(key, i), depth + 1));
    return mapped;
  };

  const root = build(tree, "n", 1);
  // 根永远不产生落点（D-2）
  root.level = "note";
  // type 记进 plan：`countPlan(plan, targets)` 的签名不能改（T05 与测试都在用），
  // 而短剧单层会改变卷/集落法 —— 类型只能挂在 plan 上带过去。
  return type ? { root, byKey, type } : { root, byKey };
}

/** 树里是否有任何可转换内容（空脑图直接拦下，不让人点进确认页） */
/** 谁改的这一层：AI 判定 / 规则兜底 / 用户手改。写入路径只认这三个值。 */
export type StampBy = "ai" | "rule" | "manual";

/**
 * 改节点层级的**唯一写入口**（1.8.7 收口）。
 *
 * 为什么要有它：`source` 与 `touched` 以前散在三条路径上各写各的——
 * `toMapPlan` 初值写 `source:"rule"`、`applyHits` 命中写 `source:"ai"`、
 * 用户手改只写 `touched`。于是「这条到底是 AI 判的、规则兜的、还是人改的」
 * 只能靠读代码猜；漏盖一次就是永久说不清（数据落盘后无从追溯）。
 *
 * 语义（§5.3）：手改只盖 `touched`，**不改** `source`——手改不改变「这一层原本是谁判的」，
 * 它只是说「人复核过」。AI 与规则才会写 `source`。
 */
export function stampNode(n: MapNode, by: StampBy, level?: NodeLevel): MapNode {
  if (level !== undefined) n.level = level;
  if (by === "manual") {
    n.touched = true;
    return n;
  }
  n.source = by;
  return n;
}

/** 判定成功：盖来源，并清掉上一轮失败留下的两个标记（P1-06）。 */
export function stampJudged(n: MapNode, by: Exclude<StampBy, "manual">, level: NodeLevel): MapNode {
  stampNode(n, by, level);
  delete n.fellBack;
  delete n.needsManual;
  return n;
}

export function planIsEmpty(plan: MapPlan): boolean {
  return plan.byKey.size <= 1 && plan.root.text.trim() === "";
}

// ===== 落点推导 =====

/**
 * 一个节点**实际会怎么落**。这是 `countPlan` / `targetLabel` / `buildOutlineTasks` 三者共用的
 * 唯一判定，不存在第二份「这里算不算一卷」。
 *
 * 为什么必须抽出来（P0-10 ③ 的真身）：早先 `countPlan` 只看 `n.level`，而
 * `buildOutlineTasks` 还看「在不在顶层」「是不是短剧」—— 两个函数都叫「按模型推导」，
 * 规则却不同，于是出现**两处预览 ≠ 执行**：
 *
 *  ① 卷挂在别的卷下面（非顶层 volume）：`countPlan` 数成 1 卷、预览说「新建卷」，
 *     `buildOutlineTasks` 只遍历 `root.children`，那个卷**根本不会建**。
 *  ② 短剧（单层）里节点被判成 volume：`countPlan` 数成 1 卷，执行时按「集」落成 looseDocument。
 *     预览显示「1 卷 / 0 集」，实际建出「0 卷 / 1 集」。
 *
 * 两处都是「页面上写着 A、库里是 B」，而用户没有任何办法察觉 —— 这正是 P0-10 ③ 要防的。
 *
 * @param atTop 该节点是否在**根的直接子节点**这一层（只有顶层才能成为卷 / 未归属集）
 */
export type LandKind =
  /** 建卷（顶层 + 非单层作品） */
  | "volume"
  /** 建章（挂在最近的祖先卷下；`asLoose` 表示没有祖先卷 → 未归属章） */
  | "chapter"
  /** 短剧的「集」：本质是 looseDocument，占的是章位 */
  | "episode"
  /** 不建任何实体（plot / character / setting / note / ignore） */
  | "none";

export interface Land {
  kind: LandKind;
  /** 是否落到「未归属」区（不是挂在卷下的章） */
  asLoose: boolean;
  /**
   * `true` = 这个节点被判成了卷/章层级，但**结构上放不进去**，实际不建。
   * 预览必须如实说「不建」，不能显示「新建卷」（那是骗人）。
   */
  dropped: boolean;
}

/**
 * 判定单个节点的落点。**纯函数，只读 `level` + 结构位置 + 作品类型。**
 *
 * 规则表（与架构 §5.3 一致，非顶层卷的处理是本函数新增的明确口径）：
 *
 * | 节点 level | 在顶层 | 非顶层 |
 * | --- | --- | --- |
 * | volume（非单层） | 建卷 | **不建**（卷不能嵌套卷） |
 * | volume（短剧） | 落成「集」（loose） | **不建** |
 * | chapter | 无祖先卷 → 未归属章 | 挂最近祖先卷；无卷则未归属 |
 * | 其它 | 不建 | 不建 |
 */
export function landOf(n: MapNode, atTop: boolean, type: ProjectType): Land {
  const single = isSingleLayer(type);

  if (n.level === "volume") {
    if (!atTop) {
      // 卷不能嵌套卷。降级成章是最糟的选择（会多建出一个用户没要的章），
      // 所以明确「不建」，并在预览里说出来 —— 让用户去把它的层级改成情节点。
      return { kind: "none", asLoose: false, dropped: true };
    }
    return single
      ? { kind: "episode", asLoose: true, dropped: false }
      : { kind: "volume", asLoose: false, dropped: false };
  }

  if (n.level === "chapter") {
    // 短剧的「集」在数据上就是 looseDocument；chapter 落在短剧里同样是 loose，
    // 否则会去建一个不存在的「场」（短剧没有场这一层）
    return { kind: single ? "episode" : "chapter", asLoose: atTop || single, dropped: false };
  }

  return { kind: "none", asLoose: false, dropped: false };
}

// ===== 唯一的遍历源 =====

/**
 * 一个节点在「实际执行」里的完整处境。
 *
 * ⚠️ 这不只是「它叫什么落点」，而是「它归谁」——早先只有 `landOf` 判 `kind`，
 * 谁也没规定**遍历范围**，于是三个消费方各写了一遍：
 *
 * | 消费方 | 遍历范围 | 后果 |
 * | --- | --- | --- |
 * | `countPlan` | 递归整棵树 | 把「卷下卷里的章」「章下章」都算进计数 |
 * | `buildOutlineTasks` | 只到「卷的直接子节点」 | 同样那些节点一个都不建 |
 * | `buildRosterTasks` | `walkMapBranch` 全树，**不看 ignore** | 用户标了「忽略」的角色照样建卡 |
 *
 * 三处规则不同 → 三种「预览说 A、库里是 B」。所以遍历也必须是**一份**：
 * `scanPlan` 走一遍，`countPlan` / `buildOutlineTasks` / `buildRosterTasks` / 预览表
 * 全部从它的输出里读，不再自己下探树。
 */
export interface LandItem {
  node: MapNode;
  land: Land;
  /** 归属卷的 key；`null` = 无处可挂（顶层章 / 短剧的集 / 一切 loose） */
  volumeKey: string | null;
  /** 归属章的 key（plot 用）；`null` = 这个 plot 归到卷纲，或没有容器 */
  chapterKey: string | null;
  /** 父 plot 的 key（纲树嵌套用）；`null` = 直接挂在容器（卷 / 章）下 */
  parentPlotKey: string | null;
  /** 在所属纲树里的层级（1 起）。只有 plot 有意义，其余恒 0 */
  outlineDepth: number;
}

export interface PlanScan {
  /** 所有参与落点的节点，**前序**（顺序即左栏顺序） */
  items: LandItem[];
  /** 被 ignore / note 整枝剪掉的节点数（含子树，不只是被标的那个） */
  ignored: number;
}

/**
 * 走一遍整棵映射树，给出每个节点的处境。**这是唯一的遍历实现**。
 *
 * 规则（早先分散在三个函数里，现在只有这一处）：
 *  - `ignore` / `note`：整枝剪掉，只把节点数记进 `ignored`，不再往下走。
 *  - `character` / `setting`：记一项，**但不下探子节点** —— 子节点是这张卡的
 *    「小传 / 子设定」内容（由 `buildRosterTasks` 的 `childLines` / `settingFrom` 消费），
 *    不是新的落点。早先下探会把它俩各建一遍（子设定被建成两个平级设定）。
 *  - `volume`：
 *      · 顶层（非单层作品）→ 建卷，成为后续子节点的归属卷；
 *      · 顶层（短剧）→ 落成「集」，子节点也是集（单层作品没有第二层）；
 *      · 非顶层 → `landOf` 判 `dropped`，**不建**，但子节点沿用上层的归属卷 ——
 *        这样「卷下卷里的章」会挂到爷爷卷上，内容不丢；只有那个卷节点本身被报为 dropped。
 *  - `chapter`：挂最近的**已建**祖先卷；没有则落成未归属章。嵌套的章挂同一个卷（同级）。
 *  - `plot`：挂在最近的祖先章（`chapterKey`）或祖先卷（`chapterKey = null`）下；
 *    两者都没有（例如顶层直接是情节点）→ 无处可挂，判 `dropped`，不再谎报「第 1 层」。
 */
export function scanPlan(plan: MapPlan, type: ProjectType): PlanScan {
  const items: LandItem[] = [];
  let ignored = 0;

  const walk = (
    n: MapNode,
    atTop: boolean,
    volumeKey: string | null,
    chapterKey: string | null,
    parentPlotKey: string | null,
    plotDepth: number,
  ) => {
    if (n.level === "ignore" || n.level === "note") {
      walkMapBranch(n, () => {
        ignored += 1;
      });
      return;
    }

    let land = landOf(n, atTop, type);

    if (n.level === "volume") {
      items.push({
        node: n,
        land,
        volumeKey: land.dropped ? volumeKey : null,
        chapterKey: null,
        parentPlotKey: null,
        outlineDepth: 0,
      });
      // 建成的卷成为后续子节点的归属；被丢的卷不建立归属，子节点沿用上层的
      const childVolume = land.dropped ? volumeKey : n.key;
      const childChapter = land.dropped ? chapterKey : null;
      for (const c of n.children) walk(c, false, childVolume, childChapter, null, 0);
      return;
    }

    if (n.level === "chapter") {
      const loose = land.asLoose || volumeKey === null;
      items.push({
        node: n,
        land,
        volumeKey: loose ? null : volumeKey,
        chapterKey: null,
        parentPlotKey: null,
        outlineDepth: 0,
      });
      // 子节点仍用 volumeKey（不是 chapterKey）：嵌套的章是**同级章**，挂同一个卷。
      // 同时把 n.key 作为 chapterKey 传下去，好让本章下的情节点归到本章的纲。
      for (const c of n.children) walk(c, false, volumeKey, n.key, null, 0);
      return;
    }

    if (n.level === "plot") {
      const depth = plotDepth + 1;
      // 没有容器可挂：无处可去，不能谎报「并入第 1 层」
      const orphan = !volumeKey && !chapterKey && !parentPlotKey;
      if (orphan) land = { kind: "none", asLoose: false, dropped: true };
      items.push({
        node: n,
        land,
        volumeKey,
        chapterKey,
        parentPlotKey,
        outlineDepth: depth,
      });
      for (const c of n.children) walk(c, false, volumeKey, chapterKey, n.key, depth);
      return;
    }

    // character / setting：只记一项，子节点是卡片内容，不下探
    items.push({
      node: n,
      land,
      volumeKey: null,
      chapterKey: null,
      parentPlotKey: null,
      outlineDepth: 0,
    });
  };

  for (const child of plan.root.children) walk(child, true, null, null, null, 0);
  return { items, ignored };
}

/** 节点 key → 处境。预览表逐行取落点文案用，避免组件自己判断「在不在顶层」 */
export function landIndex(plan: MapPlan, type: ProjectType): Map<string, LandItem> {
  const out = new Map<string, LandItem>();
  for (const item of scanPlan(plan, type).items) out.set(item.node.key, item);
  return out;
}

/** 名称是否超后端硬限（`countPlan` 与 `buildOutlineTasks` 必须用同一个判据，否则计数对不上） */
export function titleOverLong(text: string): boolean {
  return text.trim().length > TITLE_LIMIT;
}

export interface LabelCtx {
  /** 作品类型（决定「卷/集/幕」怎么叫） */
  type: ProjectType;
  /** 名称超 100 字会被截断（后端硬限，前端先截） */
  overLong?: boolean;
  /**
   * 是否在根的直接子节点这一层。**必须传**（默认按顶层算，仅为了不破坏旧调用）。
   * 传错会让非顶层卷显示成「新建卷」而实际不建。
   */
  atTop?: boolean;
  /**
   * 由 `scanPlan` 算好的处境。**预览表应优先传它** —— 只有它知道「归哪个卷」「有没有容器」，
   * 光靠 `atTop` 判断不出「顶层情节点无处可挂」这类情况。
   * 不传则退化成只看 `level` + `atTop`（旧行为，仅为兼容）。
   */
  item?: LandItem;
}

/**
 * 一行的「落点」文案，预览表第四列直接用它。
 * 只读推导，组件里不许重写 —— 否则预览说「第一卷」、执行建到「第二卷」这种事会发生。
 */
export function targetLabel(n: MapNode, ctx: LabelCtx): string {
  const g = groupLabel(ctx.type);
  const d = docUnit(ctx.type);
  // 有 scanPlan 给的处境就用它（能区分「有卷可挂」与「无处可挂」）；
  // 否则退化成只看 level + atTop
  const land = ctx.item ? ctx.item.land : landOf(n, ctx.atTop ?? true, ctx.type);

  // 「判成卷/章但结构上放不进去」必须说清楚，否则用户以为会建
  if (land.dropped) {
    if (n.level === "volume") {
      return `不建（${g}不能挂在${g}下面，把层级改成情节点即可并入${d}纲）`;
    }
    // 情节点没有任何容器可挂（整张图顶层就是情节点）
    return `不建（没有可挂的${g}或${d}，先在上面建一层）`;
  }

  switch (land.kind) {
    case "volume":
      return `新建${g}`;
    case "episode":
      // 短剧：集就是章位，不能显示「新建集（挂到上方最近的集）」
      return `新建${g}`;
    case "chapter":
      return land.asLoose ? `新建未归属${d}` : `新建${d}（挂到上方最近的${g}）`;
    default:
      break;
  }

  // 以下是不建实体的情况，按原语义给提示
  switch (n.level) {
    case "plot": {
      // 用 scanPlan 算出的真实纲树层数，而不是节点在脑图里的深度 ——
      // 两者可以差很远（中间隔了一个被丢掉的卷）
      const lv = ctx.item?.outlineDepth ?? Math.min(n.depth, OUTLINE_MAX_DEPTH);
      const where = ctx.item?.chapterKey ? `${d}纲` : `${g}纲`;
      return `并入${where} · 树第 ${Math.min(lv, OUTLINE_MAX_DEPTH)} 层`;
    }
    case "character":
      return "角色卡";
    case "setting":
      return "设定条目";
    case "ignore":
      return "跳过（含整棵子树）";
    default:
      // note 也走这里
      return "不参与";
  }
}

/**
 * 从 MapPlan 算出全部计数。**预览顶部 / 底部按钮文案 / 结果页核对都用它。**
 *
 * ⚠️ 落点判定一律走 `landOf`（与 `buildOutlineTasks` 共用同一份规则），
 * 本函数里**不许再出现 `if (n.level === "volume")` 这类裸判断** ——
 * 那正是「预览说 1 卷、执行建 0 卷」的来源。
 *
 * 三个容易算错的地方，都在下面按注释处理了：
 *  ① `ignore` / `note` 的**整棵子树**都不落点 —— 所以命中的那个节点要整枝剪掉，
 *     不能只跳过它自己再把孩子算进来（那会让计数虚高，用户看到「3 卷」结果建出 5 卷）。
 *  ② 非顶层的卷**不建**（卷不能嵌套卷）：计进 `dropped` 让用户看见，不混进卷数。
 *  ③ 超过大纲 5 层的节点会被 `sanitizeTree` 裁掉，必须单独计 `overflowDepth` 并提示，
 *     否则用户看不见「我导入的 7 层只剩 5 层」。
 */
export function countPlan(plan: MapPlan, targets: ConvertTargets): ConvertCounts {
  const counts: ConvertCounts = {
    volumes: 0,
    chapters: 0,
    characters: 0,
    settings: 0,
    ignored: 0,
    overflowDepth: 0,
    overLongTitle: 0,
    dropped: 0,
  };

  const type = ctxOf(plan);

  // ⚠️ **不自己下探树**。遍历只在 `scanPlan` 里实现一次，这里只做汇总 ——
  // 早先这里递归全树、而 `buildOutlineTasks` 只走两层，于是「卷下卷里的章」
  // 「章下章」被算进计数却一个都不建（预览 2 章、实际 1 章）。
  const scan = scanPlan(plan, type);
  counts.ignored = scan.ignored;

  for (const item of scan.items) {
    const n = item.node;

    if (targets.outline) {
      switch (item.land.kind) {
        case "volume":
          counts.volumes += 1;
          if (titleOverLong(n.text)) counts.overLongTitle += 1;
          break;
        case "episode":
          // 短剧的「集」占的是章位（looseDocument），不是卷
          counts.chapters += 1;
          if (titleOverLong(n.text)) counts.overLongTitle += 1;
          break;
        case "chapter":
          counts.chapters += 1;
          if (titleOverLong(n.text)) counts.overLongTitle += 1;
          break;
        case "none":
          if (item.land.dropped) {
            // 判成卷/章但结构上放不进去 —— 单独计数并提示，不混进卷章数
            counts.dropped = (counts.dropped ?? 0) + 1;
          } else if (n.level === "plot" && item.outlineDepth > OUTLINE_MAX_DEPTH) {
            // 纲树上限 5 层（sanitizeTree 硬截）
            counts.overflowDepth += 1;
          }
          break;
        default:
          break;
      }
    }
    if (targets.characters && n.level === "character") counts.characters += 1;
    if (targets.setting && n.level === "setting") counts.settings += 1;
  }

  return counts;
}

/**
 * `countPlan` 需要知道作品类型（短剧单层会改变卷/集的落法），但它的签名早已被
 * T05 与测试调用成 `countPlan(plan, targets)`。这里从 plan 上取：`toMapPlan` 会把
 * 类型写在 `root.projectType` 上（见 `toMapPlan` 的第二参数）。
 * 拿不到时按小说算（非单层），这是最保守的默认：不会把卷误算成集。
 */
function ctxOf(plan: MapPlan): ProjectType {
  return plan.type ?? "novel";
}

/** 遍历一棵映射分支（含自身），用于「整枝剪掉」时统计 */
export function walkMapBranch(n: MapNode, visit: (n: MapNode) => void): void {
  visit(n);
  for (const child of n.children) walkMapBranch(child, visit);
}

/**
 * 把文字截到后端硬限。**进 IPC 前每一处卷名 / 章名都必须过它**，
 * 否则一个 120 字的章名会让整批 200 章全部失败（后端硬限是整批拒绝）。
 */
export function clampTitle(text: string, fallback: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return (clean || fallback).slice(0, TITLE_LIMIT);
}

/**
 * 找最近的祖先卷（给 chapter 定位父卷）。走的是**树上的路径**，不是 byKey 顺序，
 * 所以不受节点增删顺序影响。
 */
export function nearestVolumeAncestor(plan: MapPlan, key: string): MapNode | null {
  const path = pathToKey(plan.root, key);
  for (let i = path.length - 2; i >= 0; i--) {
    if (path[i].level === "volume") return path[i];
  }
  return null;
}

/** 从根到目标节点的路径（含两端）；找不到返回空数组 */
export function pathToKey(root: MapNode, key: string): MapNode[] {
  if (root.key === key) return [root];
  for (const child of root.children) {
    const sub = pathToKey(child, key);
    if (sub.length > 0) return [root, ...sub];
  }
  return [];
}

/** 把所有节点的文字替换成缩略形式（超长时给 UI 用；不改模型） */
export function shortLabel(text: string, limit = 40): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** 统计整棵树节点数（含根），用于「大文件护栏」 */
export function nodeCountOf(tree: MindNode): number {
  let total = 0;
  walkMindTree(tree, () => {
    total += 1;
  });
  return total;
}