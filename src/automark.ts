// 自动标记（文档 04 第 2.3 节 / 06 第 4.4 节）
//
// 规则：基于角色 / 设定名单，正文中角色名 / 设定名**首次出现自动标记**。
// 与手动标记共用同一套视觉语言（同一批 Mark），是「自动识别」与「手动标记」两种触发。
//
// 严格边界（文档已定）：
//   ① 正文**绝不自动替换**成真名 —— 只加标记，不改文字；
//   ② **不擅自合并** —— 无法判定时不处理，交给作者手动标；
//   ③ 只标「首次出现」，避免整章满屏描边。

import type { CastCharacter, CastSetting } from "./roster";
import { getWritingSettings } from "./writingSettings";

export interface AutoMarkTarget {
  kind: "character" | "setting";
  name: string;
  color?: string;
  /** 关联的角色 / 设定 id（写进标记，供「提及章节」反查） */
  refId: string;
}

/** 从角色 / 设定名单收集待自动标记的名称（角色含全部称谓，主称谓优先） */
export function collectTargets(characters: CastCharacter[], settings: CastSetting[]): AutoMarkTarget[] {
  const targets: AutoMarkTarget[] = [];
  const seen = new Set<string>();

  const push = (kind: AutoMarkTarget["kind"], name: string, refId: string, color?: string) => {
    const n = name.trim();
    // 太短的名字（1 字）容易误伤，不自动标
    if (n.length < 2 || seen.has(n)) return;
    seen.add(n);
    targets.push({ kind, name: n, color, refId });
  };

  const writing = getWritingSettings();
  for (const c of characters) {
    // 全局「自动高亮 → 角色」关掉后不再自动标记；分类级开关仍叠加生效（手动标记不受影响）
    if (!writing.autoHighlightRole || !c.autoMark) continue;
    push("character", c.name, c.id, c.resolvedColor);
    // 称谓表里的别名同样纳入识别（文档 02 第 7.3 节：正文出现任意称谓都归并到同一角色）
    for (const alias of c.aliases ?? []) {
      if (alias?.text) push("character", alias.text, c.id, c.resolvedColor);
    }
  }
  for (const s of settings) {
    if (!writing.autoHighlightSetting || !s.autoMark) continue;
    push("setting", s.name, s.id);
  }

  // 长名优先，避免「方淑」抢在「方淑华」前面被标
  targets.sort((a, b) => b.name.length - a.name.length);
  return targets;
}

interface MarkHostEditor {
  state: {
    doc: {
      descendants: (fn: (node: any, pos: number) => boolean | void) => void;
      /** 文档位置总长度，用于性能护栏（含结构占位，是保守上界） */
      content: { size: number };
    };
    /** MarkType 表：addMark 需要真正的 Mark 实例，不能传裸 attrs */
    schema: { marks: Record<string, { create: (attrs: Record<string, unknown>) => any }> };
    tr: any;
  };
  view: { dispatch: (tr: any) => void };
}

// ===== 性能护栏（1.4.0 #6）=====
/** 正文超过这个长度就不再逐键重扫（长章逐键全书扫描会卡顿） */
export const AUTO_MARK_MAX_CHARS = 50000;
/** 名单超过这个规模同样退化：扫描复杂度是「文本节点 × 名单」 */
export const AUTO_MARK_MAX_TARGETS = 500;

/**
 * 判断当前正文 / 名单是否超出自动重标护栏。
 * 超出时只做「名单变化」那一次全量重标，不再随正文逐键重扫。
 */
export function autoMarkOverGuard(editor: MarkHostEditor, targetCount: number): boolean {
  if (targetCount > AUTO_MARK_MAX_TARGETS) return true;
  try {
    return editor.state.doc.content.size > AUTO_MARK_MAX_CHARS;
  } catch {
    // 文档结构异常时保守退化，绝不因为护栏判断本身抛错阻断编辑
    return true;
  }
}

/** 一段自动标记的位置与 Mark 实例 */
interface AutoMarkRange {
  from: number;
  to: number;
  mark: any;
}

/**
 * 收集任意 doc 里所有「自动标记」（format 非空的 character / setting mark）的位置。
 *
 * **唯一口径**：清旧、幂等判等、clearAutoMarks 全部走这一个函数。
 * 幂等守卫要拿「事务前的 doc」与「事务后的 doc」比对，两边必须同口径收集，
 * 各写一份的话任何一处口径漂移都会让守卫误判（漏 dispatch = 标记不更新，
 * 误 dispatch = 空转饿死保存，正是 1.5.0 修的 P0）。
 */
function autoMarkRangesOf(doc: any): AutoMarkRange[] {
  const ranges: AutoMarkRange[] = [];
  doc.descendants((node: any, pos: number) => {
    if (!node.isText || !node.text) return;
    for (const mark of node.marks ?? []) {
      const name = mark?.type?.name;
      if ((name === "character" || name === "setting") && mark.attrs?.format) {
        ranges.push({ from: pos, to: pos + node.nodeSize, mark });
      }
    }
  });
  return ranges;
}

/** 收集编辑器当前正文里的自动标记（autoMarkRangesOf 的便捷入口） */
function autoMarkRanges(editor: MarkHostEditor): AutoMarkRange[] {
  return autoMarkRangesOf(editor.state.doc);
}

/**
 * 移除正文里所有「自动标记」（format 非空的 character / setting mark），
 * 保留手动标记（format 为空）。名单 / 颜色 / 开关变化后先清再重标，
 * 才能做到实时更新已存在的标记，而不是只加不删。
 */
export function clearAutoMarks(editor: MarkHostEditor): void {
  const ranges = autoMarkRanges(editor);
  if (ranges.length === 0) return;
  let tr = editor.state.tr;
  for (const r of ranges) tr = tr.removeMark(r.from, r.to, r.mark);
  if (!tr.docChanged) return;
  // 自动标记不是用户的编辑动作：不进撤销栈，也不触发「滚动到光标」
  tr.setMeta("addToHistory", false).setMeta("scrollIntoView", false);
  editor.view.dispatch(tr);
}

/** 把目标换算成 mark 类型与属性（角色带分类色，设定用统一设定色） */
function markOf(target: AutoMarkTarget, format: string): { type: string; attrs: Record<string, unknown> } {
  return target.kind === "character"
    ? {
        type: "character",
        attrs: { label: target.name, color: target.color ?? "#E0567C", refId: target.refId, format },
      }
    : { type: "setting", attrs: { label: target.name, refId: target.refId, format } };
}

// ===== 「本处不再自动标」排除名单（1.5.0 B3）=====
/**
 * 用户在正文右键「清除标记」后，350ms 的自动重标会把角色 / 设定描边原样加回来，
 * 「清除」等于没清。这里给一份**按章持久化的排除名单**：被清掉的那一处，
 * 只要文字没变，就不再自动标；用户改了这几个字，排除自动失效（重新参与识别）。
 *
 * 存储：localStorage `tw.autoMarkExcluded.<projectId>.<documentId>`，
 * 值 = `{ text, from, to }[]`。from/to 是 PM 位置，仅作辅助判据；
 * 主判据是「该位置上的文字仍等于被清掉的那段文字」，所以正文前后增删导致
 * 位置漂移时会自然失效，不会误伤别处。
 */
export interface AutoMarkExclusion {
  text: string;
  from: number;
  to: number;
  /**
   * 清除那一刻**所在段落（块）的整段文字**（1.5.0 B3 边界加固）。
   *
   * 原来只比「同名 + 同 from/to」：用户把整段改写、名字仍留在段首（位置没变）时，
   * 排除仍然命中，那几个字再也不会被重新识别 —— 与「改动了那几个字，排除自动失效」
   * 的承诺不符（qa-140 实测边界）。加上整段签名后，段落任何改写都会让排除失效。
   *
   * 可选：1.5.0 早期写入的旧记录没有这个字段，读到时退回旧判据，不强制失效。
   */
  blockText?: string;
}

const EXCLUDE_KEY = (projectId: string, documentId: string) => `tw.autoMarkExcluded.${projectId}.${documentId}`;

/** 读某章的排除名单；无 project / doc（大纲编辑区等）时返回空。 */
export function loadExclusions(projectId?: string, documentId?: string | null): AutoMarkExclusion[] {
  if (!projectId || !documentId) return [];
  try {
    const raw = localStorage.getItem(EXCLUDE_KEY(projectId, documentId));
    if (!raw) return [];
    const list = JSON.parse(raw) as AutoMarkExclusion[];
    if (!Array.isArray(list)) return [];
    return list.filter((e) => e && typeof e.text === "string" && e.text.length > 0);
  } catch {
    return [];
  }
}

/**
 * 追加一条排除记录并落本机。
 *
 * 去重按「同名 + 同位置 + **同段落签名**」：段落改写后用户再清一次，
 * 必须换成新签名的记录（只按名 + 位置去重会留着旧签名，导致新排除永远失效）。
 * 同名同位置的旧记录先剔除，避免同一处堆积多条互相矛盾的记录。
 */
export function addExclusion(
  projectId: string | undefined,
  documentId: string | null | undefined,
  entry: AutoMarkExclusion,
): void {
  if (!projectId || !documentId || !entry.text) return;
  const list = loadExclusions(projectId, documentId).filter(
    (e) => !(e.text === entry.text && e.from === entry.from && e.to === entry.to),
  );
  // 名单封顶，避免长期写作后无限膨胀（旧记录先淘汰）
  const next = [...list, entry].slice(-500);
  try {
    localStorage.setItem(EXCLUDE_KEY(projectId, documentId), JSON.stringify(next));
  } catch {
    /* 本机存储不可用：本次会话内仍生效（调用方持有内存副本） */
  }
}

/**
 * 命中排除名单：同一位置、同一段文字仍是清除时的样子，就不自动标。
 *
 * 三道判据（缺一不可）：
 *   ① 名字相同；② PM 位置相同；③ **所在段落整段文字未变**。
 * ③ 是 1.5.0 B3 边界加固：只比 ①② 时，整段改写但名字仍在段首（位置不变）会一直命中，
 * 那几个字再也不被识别。旧记录无 blockText 时退回 ①②，保持向后兼容。
 */
function isExcluded(
  exclusions: AutoMarkExclusion[],
  text: string,
  from: number,
  to: number,
  blockText: string,
): boolean {
  return exclusions.some(
    (e) =>
      e.text === text &&
      e.from === from &&
      e.to === to &&
      (e.blockText === undefined || e.blockText === blockText),
  );
}

/**
 * 取某个位置所在块（段落）的整段文字，作为排除名单的「段落签名」。
 * 解析失败时返回空串（判据退化，不阻断编辑）。
 */
export function blockTextAt(doc: any, pos: number): string {
  try {
    const $pos = doc.resolve(pos);
    // depth 0 是 doc 本身，取其下第一层块节点（paragraph / heading 等）
    const node = $pos.depth > 0 ? $pos.node(1) : $pos.node(0);
    return node?.textContent ?? "";
  } catch {
    return "";
  }
}

/** refreshAutoMarks 的可选项（小说单实例调用点不传，行为逐字节不变）。 */
export interface RefreshOptions {
  /**
   * 跨实例共享的「已标过的名字」集合（1.5.0 剧本卡片级调度）。
   * 「首次出现」的作用域由此决定：不传 = 本实例；传入 = 整张卡。
   */
  seen?: Set<string>;
  /** 本处不再自动标的排除名单 */
  exclusions?: AutoMarkExclusion[];
}

/**
 * 重算整篇自动标记（1.4.0 #6 重写）。
 *
 * 与旧实现的三处关键差别：
 *   ① **一次事务**：清旧自动 mark + 加新 mark 全在同一笔 tr 里，正文只重渲染一次；
 *   ② **不动光标**：不再用 `setTextSelection` 逐条选区加 mark（那会把光标甩到名字上，
 *      逐键重标时用户根本没法继续打字），改为直接 `tr.addMark(from, to, mark)`；
 *   ③ **不进撤销栈**：`addToHistory:false`，Ctrl+Z 撤销的是用户自己的输入。
 *
 * 只加 Mark、绝不改文字；手动标记（format 为空）一律保留。
 *
 * @returns 本次真正标上的名字集合（供调用方登记，避免重复标）
 */
export function refreshAutoMarks(
  editor: MarkHostEditor,
  targets: AutoMarkTarget[],
  opts: RefreshOptions = {},
): Set<string> {
  const marked = new Set<string>();
  const writing = getWritingSettings();
  const every = writing.highlightOccurrence === "every";
  const format = writing.highlightFormat;
  const exclusions = opts.exclusions ?? [];

  // 上一轮的自动标记（清之前先记下来，用于末尾判断「有没有真的变化」）
  const previous = autoMarkRanges(editor);
  let tr = editor.state.tr;
  // 先清掉上一轮的自动标记：改名 / 改色 / 关分类高亮都要立刻反映到正文
  for (const r of previous) tr = tr.removeMark(r.from, r.to, r.mark);

  if (targets.length > 0 && (writing.autoHighlightRole || writing.autoHighlightSetting)) {
    const hits: { from: number; to: number; target: AutoMarkTarget }[] = [];
    // 1.5.0：seen 可由调用方共享（剧本一卡多实例，首次作用域=整张卡）
    const seen = opts.seen ?? new Set<string>();
    editor.state.doc.descendants((node: any, pos: number) => {
      if (!node.isText || !node.text) return true;
      // 本节点内已被占用的名字（长名优先，避免「方淑」抢在「方淑华」前面）
      const claimed = new Set<string>();
      for (const t of targets) {
        let from = 0;
        let idx: number;
        while ((idx = node.text.indexOf(t.name, from)) !== -1) {
          const hitFrom = pos + idx;
          const hitTo = hitFrom + t.name.length;
          from = idx + t.name.length;
          if (!every && (seen.has(t.name) || claimed.has(t.name))) continue;
          // 1.5.0 B3：用户在这一处点过「清除标记」且文字未变 → 不再自动标。
          // **不记进 seen / claimed**，让同名在别处仍能正常首次标记。
          if (isExcluded(exclusions, t.name, hitFrom, hitTo, blockTextAt(editor.state.doc, hitFrom))) continue;
          hits.push({ from: hitFrom, to: hitTo, target: t });
          claimed.add(t.name);
          seen.add(t.name);
          if (!every) break;
        }
      }
      return true;
    });
    for (const h of hits) {
      const { type, attrs } = markOf(h.target, format);
      const markType = editor.state.schema?.marks?.[type];
      if (!markType) continue;
      try {
        tr = tr.addMark(h.from, h.to, markType.create(attrs));
        marked.add(h.target.name);
      } catch {
        // 位置失效（并发编辑）跳过这一条，不影响正文与其余标记
      }
    }
  }

  // **幂等守卫（1.5.0 真修）**：清旧 + 加新如果得到的是同一批标记，就不能 dispatch。
  //
  // 原缺陷（实机取证）：「先清后加」两轮下来 doc 内容其实没变，但 PM 的
  // removeMark / addMark 会重排 mark 数组顺序，tr.docChanged 仍为 true。
  // 于是每次重标都发一次 update → ItemEditor.onChange → 卡片汇总 → scheduleSave，
  // 而 scheduleSave 又是 400ms 防抖、automark 是 350ms 防抖：
  // **保存定时器被无限重置，正文永远落不了盘**（右键「新建设定」后必现，
  // 因为那正是「名单里出现一个正文里已有的名字」的场景）。
  // 判等只比「自动标记集合」（位置 + 类型 + attrs），不比 mark 数组顺序。
  if (tr.docChanged && !sameAutoMarks(previous, autoMarkRangesOf(tr.doc))) {
    tr.setMeta("addToHistory", false).setMeta("scrollIntoView", false);
    editor.view.dispatch(tr);
  }
  return marked;
}

/** 自动标记集合的稳定签名：位置 + 类型 + attrs（attrs 键排序，与 mark 数组顺序无关） */
function autoMarkKey(ranges: AutoMarkRange[]): string {
  return ranges
    .map((r) => {
      const attrs = (r.mark?.attrs ?? {}) as Record<string, unknown>;
      const body = Object.keys(attrs)
        .sort()
        .map((k) => `${k}=${JSON.stringify(attrs[k])}`)
        .join(",");
      return `${r.from}-${r.to}:${r.mark?.type?.name ?? ""}:${body}`;
    })
    .sort()
    .join("|");
}

/** 两批自动标记是否等价（顺序无关） */
function sameAutoMarks(a: AutoMarkRange[], b: AutoMarkRange[]): boolean {
  return autoMarkKey(a) === autoMarkKey(b);
}
