// 脑图转换的执行层（1.8.0 T03）
//
// 职责：把一份**用户已确认过的** MapPlan 变成真实数据 —— 建卷章（后端 1 次 IPC / 1 个事务）、
// 拼大纲树 / 角色 / 设定，最后用 `saveConversion` 一次合并落盘。
//
// 三条最容易出事的纪律（违反会静默丢数据，见《1.8.0-架构设计》§8.4 / §11.5）：
//
// ① **落盘必须基于「执行时重读的 latest」增量拼**，不能用确认页打开时的快照。
//    用户在确认页停留期间，别的窗口可能新建了角色 —— 用旧快照覆盖会把它悄悄抹掉（P0-23）。
//
// ② **只提交转换真实产出的键**。`saveMerged` 的合并是 `{...latest, ...patch}`，
//    值为 `undefined` 的键会把 latest 的对应值覆盖成 undefined = 删除。
//    所以这里绝不写 `{...latest, outline}` 这种「把整份 latest 铺开再改一个键」的形式。
//
// ③ **结构已经建好之后不要回滚**（D-3）。写纲失败时结构仍是有效产物，
//    把失败位置报给用户 + 提供「重试写入纲」，比把 200 个章删掉重来好得多。
//
// 另一条容易忽略的：**章节的 sort_order 每卷独立**，且后端批量插入时不知道前端的分组顺序，
// 所以「第 X 章」的序号必须由本层按 (卷, 卷内序号) 预先算好再传下去（§8.6 那条注）。

import { api } from "../../api/client";
import { saveConversion } from "../../api/planning";
import { notifyChange } from "../../api/sync";
import { uid } from "../../roster";
import { setOutlineTree, OUTLINE_MAX_DEPTH } from "../../outline";
import type {
  Character,
  ConvertCounts,
  ConvertDraft,
  ConvertReport,
  MapNode,
  MapPlan,
  OutlineData,
  OutlineTreeNode,
  Planning,
  ProjectType,
  Setting,
  StructureRequest,
  StructureResult,
} from "../../types";
import {
  clampTitle,
  docUnit,
  groupLabel,
  scanPlan,
} from "./model";

export interface ApplyHooks {
  /** 进度提示（「正在建卷章…」「正在写纲…」），用于浮层上的忙碌文案 */
  onPhase?: (text: string) => void;
}

/** 空名落点（§8.6 D-5 ①，按落点区别对待，不要统一处理） */
const EMPTY_VOLUME = "未命名卷";
const EMPTY_SETTING = "未命名设定";

/**
 * 大纲落点的任务包：算完之后一次交给 `saveConversion`。
 * 之所以先「算」再「写」，是因为卷章 id 要等后端返回才能拿到 —— 而 outline 的
 * `groups` / `chapters` / `trees` 键全都依赖这些 id。
 */
interface OutlineTasks {
  /** 卷/章的建库请求（顺序就是左栏顺序） */
  request: StructureRequest;
  /**
   * ⚠️ 下面三个数组与 `request` **逐项对齐**（下标 i 就是 request 里的第 i 项）。
   *
   * 为什么直接把 key 排好，而不是执行时再回头去 plan 里数一遍：
   * 那样就是**两套推导逻辑**，一旦顺序算得不一样，纲会写到错误的章上 —— 而且完全静默，
   * 用户只看到「章名对了但内容是别人的」。后端返回的 id 与 request 位置一一对应（§4.3），
   * 所以只要建库请求的顺序和这三个数组同源，就永远对得上。
   */
  volumeKeys: (string | null)[];
  /** 与 `request.groups[i].documents[j]` 对齐 */
  chapterKeys: (string | null)[][];
  /** 与 `request.looseDocuments[j]` 对齐 */
  looseKeys: (string | null)[];
  /** groupKey -> 卷纲树；docKey -> 章纲树 */
  volumeTrees: Map<string, OutlineTreeNode[]>;
  chapterTrees: Map<string, OutlineTreeNode[]>;
  /** 卷/章名超 100 字被截断的数量 */
  overLongTitle: number;
  /** 超纲树 5 层被折叠的节点数 */
  overflowDepth: number;
  /**
   * 被判成卷/章但结构上放不进去、因而**没建**的节点数。
   * 目前唯一来源：卷挂在卷下面（卷不能嵌套卷）。必须报给用户（`countPlan.dropped` 同一个数），
   * 否则预览说「3 卷」、左栏只有 2 卷，用户会以为丢了数据。
   */
  dropped: number;
}

interface RosterTasks {
  characters: Character[];
  settings: Setting[];
  /** 空名被跳过的角色名（结果页「已跳过 N 个」要能展开看） */
  skippedCharacters: string[];
  /** 与 latest 里已有同名角色/设定重复、被跳过的名字 */
  duplicateCharacters: string[];
  duplicateSettings: string[];
}

/** 建卷的中间草稿（第一遍先排好，第二遍往里挂 plot） */
interface DocDraft {
  node: MapNode;
  title: string;
  plots: OutlineTreeNode[];
}

interface VolDraft {
  node: MapNode;
  title: string;
  docs: DocDraft[];
}

// ===== 大纲任务 =====

/**
 * 把 MapPlan 里所有 volume / chapter / plot 节点整理成「建库请求 + 纲树」。
 *
 * 关键点：
 *  - 卷的父永远是根（不嵌套卷）；章挂在**最近的祖先卷**下，没有祖先卷 → 未归属章。
 *  - `plot` 节点只是纲树内容，不建任何实体。
 *  - 空名：卷 → 「未命名卷」；章 → 「第 X 章」（X 按卷内序号，1 起）。
 *
 * ⚠️ **落点判定一律走 `landOf`**（与 `countPlan` 共用），本函数只负责「按 land 排进请求」。
 * 早先这里是第二套判断（只看 `top.level` + `isSingleLayer`），而 `countPlan` 只看 `n.level`，
 * 于是非顶层卷与短剧两处出现「预览 ≠ 执行」。规则只能有一份。
 */
export function buildOutlineTasks(plan: MapPlan, type: ProjectType): OutlineTasks {
  const volumes: VolDraft[] = [];
  const looseDocs: { node: MapNode; title: string }[] = [];
  const volumeTrees = new Map<string, OutlineTreeNode[]>();
  const chapterTrees = new Map<string, OutlineTreeNode[]>();
  let overLongTitle = 0;
  let overflowDepth = 0;
  let dropped = 0;

  // ⚠️ **不自己下探树**。遍历只在 `scanPlan` 里实现一次（与 `countPlan` 同一个），
  // 这里只负责「按它的结论排进请求」。早先这里手写了两层循环、`countPlan` 递归全树，
  // 于是「卷下卷里的章」「章下章」「顶层章的子章」全是预览有、执行没有。
  const scan = scanPlan(plan, type);

  /** 按 key 建卷/章草稿的索引，供 plot 挂载时按归属关系找容器 */
  const volByKey = new Map<string, VolDraft>();
  const docByKey = new Map<string, DocDraft>();

  const track = (original: string, trimmedTitle: string) => {
    if (trimmedTitle.length < original.trim().length) overLongTitle += 1;
  };

  // ── 第一遍：建卷 / 章 / 集（决定左栏结构）──
  for (const item of scan.items) {
    const n = item.node;

    if (item.land.dropped) {
      dropped += 1;
      continue;
    }

    if (item.land.kind === "volume") {
      const title = clampTitle(n.text, EMPTY_VOLUME);
      track(n.text, title);
      const vol: VolDraft = { node: n, title, docs: [] };
      volumes.push(vol);
      volByKey.set(n.key, vol);
      continue;
    }

    if (item.land.kind === "episode" || item.land.kind === "chapter") {
      // 先按「挂不挂卷」分：`volumeKey` 为空 = 无卷可挂 → 未归属
      const vol = item.volumeKey ? volByKey.get(item.volumeKey) : undefined;
      const fallback = `第 ${(vol ? vol.docs.length : looseDocs.length) + 1} ${docUnit(type)}`;
      const docTitle = clampTitle(n.text, fallback);
      track(n.text, docTitle);
      const doc: DocDraft = { node: n, title: docTitle, plots: [] };
      docByKey.set(n.key, doc);

      if (vol) {
        vol.docs.push(doc);
      } else {
        // 卷不存在了（该卷被判 dropped）→ 章也不能丢，落到未归属
        looseDocs.push(doc);
      }
    }
  }

  // 卷的纲树：先占位，再按 plot 归属回填
  for (const vol of volumes) volumeTrees.set(vol.node.key, []);
  for (const doc of [...volumes.flatMap((v) => v.docs), ...looseDocs]) {
    chapterTrees.set(doc.node.key, []);
  }

  // ── 第二遍：把 plot 挂进它归属的容器（章优先，没有就挂卷纲）──
  // scan 是前序的，父 plot 一定在子 plot 之前出现，所以可以边遍历边找父节点。
  const plotNodeByKey = new Map<string, OutlineTreeNode>();

  for (const item of scan.items) {
    if (item.node.level !== "plot" || item.land.dropped) continue;

    // 超纲树 5 层：整枝折叠（含其下的 plot），计入 overflowDepth
    if (item.outlineDepth > OUTLINE_MAX_DEPTH) {
      overflowDepth += 1;
      continue;
    }

    const treeNode: OutlineTreeNode = {
      id: uid(),
      text: item.node.text,
      children: [],
      marks: [],
    };
    plotNodeByKey.set(item.node.key, treeNode);

    // 父容器：父 plot → 章 → 卷。三者都没有时 scanPlan 已判 dropped，不会到这里
    const parentPlot = item.parentPlotKey ? plotNodeByKey.get(item.parentPlotKey) : undefined;
    if (parentPlot) {
      (parentPlot.children ??= []).push(treeNode);
      continue;
    }

    if (item.chapterKey) {
      chapterTrees.get(item.chapterKey)?.push(treeNode);
      continue;
    }

    if (item.volumeKey) {
      volumeTrees.get(item.volumeKey)?.push(treeNode);
    }
  }

  const request: StructureRequest = {
    mode: "append",
    groups: volumes.map((v) => ({
      title: v.title,
      documents: v.docs.map((d) => ({ title: d.title })),
    })),
    looseDocuments: looseDocs.map((d) => ({ title: d.title })),
  };

  return {
    request,
    // 与 request 逐项对齐（见 OutlineTasks 的注释）：同一遍遍历里就排好，执行时不再数第二遍
    volumeKeys: volumes.map((v) => v.node.key),
    chapterKeys: volumes.map((v) => v.docs.map((d) => d.node.key)),
    looseKeys: looseDocs.map((d) => d.node.key),
    volumeTrees,
    chapterTrees,
    overLongTitle,
    overflowDepth,
    dropped,
  };
}

// ===== 角色 / 设定任务 =====

/** 子节点原文按行拼（空字符串而非占位，P0-16 ④） */
function childLines(n: MapNode): string {
  return n.children
    .filter((c) => c.level !== "ignore" && c.level !== "note")
    .map((c) => c.text)
    .join("\n");
}

/**
 * 角色 / 设定卡构造（§8.6）。
 *
 * ⚠️ 与 `ExtractPanel` 的区别只有一处但很重要：**名字零截断**。
 * 既有实现里有 `name.slice(0, 30)`，那是列表展示的自我保护；这里必须完整原文（D-5 ②），
 * 否则一个 40 字的角色名会被砍掉 10 个字 —— 而画布上看不出任何异常。
 *
 * ⚠️ 空名角色**在生成阶段就跳过**（不是建好了再过滤），并计入 skipped。
 * 空名设定回落到「未命名设定」。
 */
export function buildRosterTasks(plan: MapPlan, latest: Planning, type?: ProjectType): RosterTasks {
  const characters: Character[] = [];
  const settings: Setting[] = [];
  const skippedCharacters: string[] = [];
  const duplicateCharacters: string[] = [];
  const duplicateSettings: string[] = [];

  const existingCharNames = new Set((latest.characters ?? []).map((c) => c.name));
  const existingSettingNames = new Set((latest.settings ?? []).map((s) => s.name));

  const settingFrom = (n: MapNode, name: string): Setting => ({
    id: uid(),
    name,
    categoryId: undefined,
    content: childLines(n),
    children: n.children
      .filter((c) => c.level === "setting")
      .map((c) => settingFrom(c, clampSettingName(c.text))),
  });

  const clampSettingName = (text: string) => (text.trim() ? text : EMPTY_SETTING);

  // ⚠️ 遍历走 `scanPlan`，**不用 `walkMapBranch`**。
  // 后者会钻进 `ignore` 子树：用户把一整支标成「忽略」，预览显示「跳过 3 个节点、0 个角色」，
  // 而实际把里面那个角色建了卡 —— 标了忽略却还是建出来，是用户最不能接受的一类。
  // scanPlan 也顺带解决了「子设定被建两遍」：它在 character / setting 处就不下探了。
  const scan = type ? scanPlan(plan, type) : scanPlan(plan, plan.type ?? "novel");

  for (const item of scan.items) {
    const n = item.node;
    if (n.level === "character") {
      const name = n.text.trim();
      if (!name) {
        // D-5 ①：空名角色跳过不建
        skippedCharacters.push("（空名）");
        continue;
      }
      if (existingCharNames.has(name)) {
        duplicateCharacters.push(name);
        continue;
      }
      characters.push({
        id: uid(),
        name, // ⚠️ 零截断
        categoryId: undefined,
        aliases: [{ text: name, type: "本名" }],
        bio: childLines(n),
        fields: {},
      });
      // 同名只建一次（图上出现两次同名节点时不要建出两个卡）
      existingCharNames.add(name);
      continue;
    }
    if (n.level === "setting") {
      const name = clampSettingName(n.text);
      if (existingSettingNames.has(name)) {
        duplicateSettings.push(name);
        continue;
      }
      settings.push(settingFrom(n, name));
      existingSettingNames.add(name);
    }
  }

  return { characters, settings, skippedCharacters, duplicateCharacters, duplicateSettings };
}

/** 角色 / 设定是否已存在同名（结果页「已跳过 N 个同名」用，纯判定） */
export function countDuplicates(tasks: RosterTasks): { characters: number; settings: number } {
  return { characters: tasks.duplicateCharacters.length, settings: tasks.duplicateSettings.length };
}

// ===== 执行 =====

/**
 * 主入口：把已确认的 MapPlan 落成真实数据。
 *
 * 顺序是刻意设计的（每一步失败时，前面的成果都必须留下）：
 *   1. 建卷章（1 次 IPC / 1 个事务）—— 要么全成，要么全无
 *   2. **重读 latest**（不是确认页快照）并增量拼纲/角色/设定
 *   3. 1 次 `saveConversion` 落盘
 *
 * dest = "new" 时先建作品，然后**统一走 rebuild + keep**：新作品自带 1 卷 1 章，
 * 不清掉就会和导入的卷章混在一起。
 */
export async function execute(
  projectId: string,
  plan: MapPlan,
  draft: ConvertDraft,
  hooks: ApplyHooks = {},
): Promise<ConvertReport> {
  const type: ProjectType = draft.newType ?? (await api.projectDetails(projectId)).type;

  // 目标 projectId：dest=new 时是一个全新作品
  let targetId = projectId;
  if (draft.dest === "new") {
    hooks.onPhase?.("正在新建作品…");
    const created = await api.createProject(
      draft.newType ?? type,
      draft.newTitle?.trim() || "未命名作品",
    );
    targetId = created.id;
  }

  // ---- 1) 建卷章 ----
  const outline = draft.targets.outline ? buildOutlineTasks(plan, draft.newType ?? type) : null;

  let structure: StructureResult | null = null;
  if (outline) {
    hooks.onPhase?.(
      draft.dest === "rebuild" || draft.dest === "new" ? "正在重建卷章…" : "正在建卷章…",
    );
    const request: StructureRequest = { ...outline.request };
    if (draft.dest === "rebuild") {
      // D-1：rebuildText 必须由用户在弹框里当场选过；没选就当作「不允许」，
      // 不能在这里补一个默认值 —— 那等于替用户决定删不删正文
      if (!draft.rebuildText) throw new Error("请先选择正文如何处理");
      request.mode = "rebuild";
      request.rebuild = { text: draft.rebuildText };
    } else if (draft.dest === "new") {
      // 新作品自带 1 卷 1 章，统一清掉；正文是空的，keep 与 purge 等价，用 keep 更保守
      request.mode = "rebuild";
      request.rebuild = { text: "keep" };
    } else {
      request.mode = "append";
    }
    structure = await api.applyStructure(targetId, request);
  }

  // ---- 2) 重读 latest 再增量拼（绝不用确认页快照）----
  hooks.onPhase?.("正在写入资料…");
  const latestRes = await api.loadPlanning(targetId);
  const latest = (latestRes?.content as Planning) ?? {};

  const patch: Planning = {};

  if (outline && structure) {
    const nextOutline: OutlineData = {
      total: latest.outline?.total ?? "",
      groups: { ...(latest.outline?.groups ?? {}) },
      chapters: { ...(latest.outline?.chapters ?? {}) },
      trees: { ...(latest.outline?.trees ?? {}) },
    };

    // 按**后端返回的顺序**回填 id：request 与 response 的位置一一对应（§4.3）。
    // key 来自 buildOutlineTasks 同一遍遍历排好的数组，所以不需要「再数一遍」，
    // 也就不存在两套推导走偏的可能。
    outline.request.groups.forEach((gReq, gi) => {
      const gOut = structure.groups[gi];
      if (!gOut) return;
      const volKey = outline.volumeKeys[gi];
      const tree = volKey ? outline.volumeTrees.get(volKey) : undefined;
      if (tree) Object.assign(nextOutline, writeOutlineTree(nextOutline, `g:${gOut.id}`, tree));

      gReq.documents.forEach((_dReq, di) => {
        const dOut = gOut.documents[di];
        if (!dOut) return;
        const docKey = outline.chapterKeys[gi]?.[di];
        const dTree = docKey ? outline.chapterTrees.get(docKey) : undefined;
        if (dTree) Object.assign(nextOutline, writeOutlineTree(nextOutline, `c:${dOut.id}`, dTree));
      });
    });

    outline.request.looseDocuments.forEach((_dReq, di) => {
      const dOut = structure.looseDocuments[di];
      if (!dOut) return;
      const docKey = outline.looseKeys[di];
      const dTree = docKey ? outline.chapterTrees.get(docKey) : undefined;
      if (dTree) Object.assign(nextOutline, writeOutlineTree(nextOutline, `c:${dOut.id}`, dTree));
    });

    patch.outline = nextOutline;
  }

  const roster = draft.targets.characters || draft.targets.setting
    ? buildRosterTasks(plan, latest)
    : { characters: [], settings: [], skippedCharacters: [], duplicateCharacters: [], duplicateSettings: [] };

  if (draft.targets.characters && roster.characters.length > 0) {
    // 增量：保留 latest 里已有的，追加新的（按 id 去重，理论上不会撞）
    patch.characters = [...(latest.characters ?? []), ...roster.characters];
  }
  if (draft.targets.setting && roster.settings.length > 0) {
    patch.settings = [...(latest.settings ?? []), ...roster.settings];
  }

  // ---- 3) 一次落盘 ----
  const created: ConvertCounts = {
    volumes: outline ? (structure?.groups.length ?? 0) : 0,
    chapters: outline
      ? (structure?.groups.reduce((sum, g) => sum + g.documents.length, 0) ?? 0) +
        (structure?.looseDocuments.length ?? 0)
      : 0,
    characters: roster.characters.length,
    settings: roster.settings.length,
    ignored: 0,
    overflowDepth: outline?.overflowDepth ?? 0,
    overLongTitle: outline?.overLongTitle ?? 0,
  };

  const skipped = {
    characters: [...roster.skippedCharacters, ...roster.duplicateCharacters],
    settings: [...roster.duplicateSettings],
  };

  // 只有真的要写东西时才落盘：全都没产出就别制造一次无意义的写。
  // （例如「只勾了角色但图里一个角色都没有」—— 这时不写，也就不会碰 planning。）
  if (Object.keys(patch).length > 0) {
    try {
      await saveConversion(targetId, patch);
      notifyChange("planning", targetId);
      if (outline) notifyChange("structure", targetId);
      // targetProjectId 必须回传：dest="new" 时 targetId ≠ projectId，
      // 结果页拿原作品 id 重试写纲会把纲写进另一部作品（静默、且用户以为成功了）
      return { created, skipped, failures: [], targetProjectId: targetId };
    } catch (e) {
      // 结构已经是有效产物，不回滚（D-3）。把待重试的载荷带回去，让结果页能重试。
      return {
        created,
        skipped,
        failures: [{ at: "写纲 / 角色设定", reason: errorText(e) }],
        outlinePending: patch,
        targetProjectId: targetId,
      };
    }
  }

  if (outline) notifyChange("structure", targetId);
  return { created, skipped, failures: [], targetProjectId: targetId };
}

// ===== 内部工具 =====

/**
 * 写一棵纲树。用既有的 `setOutlineTree` —— 它会同时同步正文（`treeToHtml`）与树，
 * 这样「树为主数据、正文是它的视图」这条约定在转换产物上同样成立，
 * 大纲面板打开时能直接看到内容，不需要用户手动点一次。
 */
function writeOutlineTree(outline: OutlineData, key: string, tree: OutlineTreeNode[]): OutlineData {
  return setOutlineTree(outline, key, tree);
}

function errorText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return "未知错误";
}

/** 结果页文案用的单位名（与左栏一致） */
export function unitNames(type: ProjectType): { group: string; doc: string } {
  return { group: groupLabel(type), doc: docUnit(type) };
}