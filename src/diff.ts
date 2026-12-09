// 版本并排对比的行级 diff（文档 05 §8 / 交接指南 A5）
//
// 用经典 LCS 做行对齐，输出「左右配对」的同一组行，方便并排渲染：
// 新增行右侧有值、左侧空；删除行左侧有值、右侧空；改动行两侧都有值但不同。
// 段落数超过阈值时退化为按行号直配（同索引相比），避免 O(n×m) 把内存吃爆。
export interface DiffRow {
  left?: string;
  right?: string;
  kind: "same" | "add" | "del" | "change";
  /** 改动行的字级差异 span（仅 kind === "change" 且未触发超长退化时存在） */
  inline?: InlineDiff;
}

/** 字级差异的一段：equal 不标记；replace 左右都黄；delete 红划线；insert 绿 */
export interface InlineSpan {
  kind: "equal" | "replace" | "insert" | "delete";
  text: string;
}

/** 改动行左右两侧各自的 span 序列（按各自原文顺序拼接可还原整行） */
export interface InlineDiff {
  left: InlineSpan[];
  right: InlineSpan[];
}

/** 上限：1200×1200 的 DP 表约 5.8MB，再大就不划算 */
const MAX_CELLS = 1200 * 1200;

/**
 * 字级 diff 的超长行防线：单行超过 2000 码点就整行维持黄底，不再做字级 LCS。
 * 2000×2000 的 DP 表约 16MB，是行级防线（约 5.8MB）之外单行可接受的上限；
 * 再长收益也低——作者很难在几千字的段落里靠字级高亮定位改动。
 */
export const INLINE_MAX_CHARS = 2000;

export function diffLines(a: string[], b: string[]): DiffRow[] {
  // 前后公共部分直接消掉，DP 只处理中间那块
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail++;
  }
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);

  const out: DiffRow[] = [];
  for (let i = 0; i < head; i++) out.push({ left: a[i], right: b[i], kind: "same" });

  const n = midA.length;
  const m = midB.length;
  if (n === 0 && m === 0) {
    for (let i = 0; i < tail; i++) {
      out.push({ left: a[a.length - tail + i], right: b[b.length - tail + i], kind: "same" });
    }
    return out;
  }

  // 太大就退化成逐行直配：仍能看出增删，只是不精细
  if (n * m > MAX_CELLS) {
    const size = Math.max(n, m);
    for (let i = 0; i < size; i++) {
      const l = midA[i];
      const r = midB[i];
      const kind: DiffRow["kind"] = l === undefined ? "add" : r === undefined ? "del" : l === r ? "same" : "change";
      out.push({ left: l, right: r, kind, ...(kind === "change" ? inlineField(l as string, r as string) : {}) });
    }
    for (let i = 0; i < tail; i++) {
      out.push({ left: a[a.length - tail + i], right: b[b.length - tail + i], kind: "same" });
    }
    return out;
  }

  // LCS 长度表：dp[i*(m+1)+j] = midA[i..] 与 midB[j..] 的最长公共子序列长度
  const dp = new Int32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * (m + 1) + j] =
        midA[i] === midB[j]
          ? dp[(i + 1) * (m + 1) + j + 1] + 1
          : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + j + 1]);
    }
  }

  // 回溯对齐
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      out.push({ left: midA[i], right: midB[j], kind: "same" });
      i++;
      j++;
    } else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + j + 1]) {
      out.push({ left: midA[i], kind: "del" });
      i++;
    } else {
      out.push({ right: midB[j], kind: "add" });
      j++;
    }
  }
  while (i < n) out.push({ left: midA[i++], kind: "del" });
  while (j < m) out.push({ right: midB[j++], kind: "add" });

  for (let k = 0; k < tail; k++) {
    out.push({
      left: a[a.length - tail + k],
      right: b[b.length - tail + k],
      kind: "same",
    });
  }
  return pairChanges(out);
}

/**
 * 把相邻的「删块 + 增块」按行配对成「改动行」，并排看才是同一位置的旧 / 新。
 * 多出来的行仍保留为纯增 / 纯删。
 */
function pairChanges(rows: DiffRow[]): DiffRow[] {
  const out: DiffRow[] = [];
  let i = 0;
  while (i < rows.length) {
    const kind = rows[i].kind;
    if (kind === "same") {
      out.push(rows[i++]);
      continue;
    }
    let a = i;
    while (a < rows.length && rows[a].kind === kind) a++;
    let b = a;
    const other = kind === "del" ? "add" : "del";
    while (b < rows.length && rows[b].kind === other) b++;
    const first = rows.slice(i, a);
    const second = rows.slice(a, b);
    const firstIsDel = kind === "del";
    const pair = Math.min(first.length, second.length);
    for (let p = 0; p < pair; p++) {
      const left = (firstIsDel ? first[p].left : second[p].left) as string;
      const right = (firstIsDel ? second[p].right : first[p].right) as string;
      out.push({ left, right, kind: "change", ...inlineField(left, right) });
    }
    for (let p = pair; p < first.length; p++) out.push(first[p]);
    for (let p = pair; p < second.length; p++) out.push(second[p]);
    i = b;
  }
  return out;
}

/**
 * 给「改动行」附加字级差异（超长行退化为整行黄底，返回空对象）。
 * diffLines 内部两个产出 change 的分支（LCS 配对 / 直配退化）统一走这里。
 */
function inlineField(left: string, right: string): { inline?: InlineDiff } {
  const inline = diffInline(left, right);
  return inline ? { inline } : {};
}

/**
 * 字符级差异：中文按单字符、emoji / 代理对按码点切（Array.from 保证不切半个字符）。
 * 公共前后缀直接 equal（复用行级 diff 的剪枝思路），只有中段跑 LCS DP。
 * 相邻的 delete+insert 段配对成 replace（左右都标黄）；孤立 insert 绿、孤立 delete 红划线。
 * 任一侧超过 INLINE_MAX_CHARS 码点即退化返回 undefined（调用方整行维持黄底）。
 */
export function diffInline(a: string, b: string): InlineDiff | undefined {
  const ca: string[] = Array.from(a);
  const cb: string[] = Array.from(b);
  if (ca.length > INLINE_MAX_CHARS || cb.length > INLINE_MAX_CHARS) return undefined;

  // 公共前后缀剪枝：前缀、后缀都按码点比较，DP 只处理中间那块
  let head = 0;
  while (head < ca.length && head < cb.length && ca[head] === cb[head]) head++;
  let tail = 0;
  while (
    tail < ca.length - head &&
    tail < cb.length - head &&
    ca[ca.length - 1 - tail] === cb[cb.length - 1 - tail]
  ) {
    tail++;
  }
  const midA = ca.slice(head, ca.length - tail);
  const midB = cb.slice(head, cb.length - tail);
  const prefix = ca.slice(0, head).join("");
  const suffix = ca.slice(ca.length - tail).join("");

  // 中段的原始操作序列：equal / delete（只出现在左）/ insert（只出现在右）
  const ops: { kind: "equal" | "delete" | "insert"; text: string }[] = [];
  const n = midA.length;
  const m = midB.length;
  if (n > 0 || m > 0) {
    const dp = new Int32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * (m + 1) + j] =
          midA[i] === midB[j]
            ? dp[(i + 1) * (m + 1) + j + 1] + 1
            : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: "equal", text: midA[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + j + 1]) {
        ops.push({ kind: "delete", text: midA[i] });
        i++;
      } else {
        ops.push({ kind: "insert", text: midB[j] });
        j++;
      }
    }
    while (i < n) ops.push({ kind: "delete", text: midA[i++] });
    while (j < m) ops.push({ kind: "insert", text: midB[j++] });
  }

  // 同 kind 的相邻单字符合并成段；再按左右两条流拆出 span 序列
  const left: InlineSpan[] = [];
  const right: InlineSpan[] = [];
  const pushSpan = (list: InlineSpan[], kind: InlineSpan["kind"], text: string) => {
    if (!text) return;
    const last = list[list.length - 1];
    if (last && last.kind === kind) last.text += text;
    else list.push({ kind, text });
  };
  if (prefix) {
    pushSpan(left, "equal", prefix);
    pushSpan(right, "equal", prefix);
  }
  let k = 0;
  while (k < ops.length) {
    const kind = ops[k].kind;
    let end = k;
    let text = "";
    while (end < ops.length && ops[end].kind === kind) text += ops[end++].text;
    if (kind === "equal") {
      pushSpan(left, "equal", text);
      pushSpan(right, "equal", text);
    } else {
      // delete 块后面紧跟 insert 块（或反过来）：同一位置的替换，左右都黄
      const other = kind === "delete" ? "insert" : "delete";
      let end2 = end;
      let text2 = "";
      while (end2 < ops.length && ops[end2].kind === other) text2 += ops[end2++].text;
      if (text2) {
        pushSpan(left, "replace", kind === "delete" ? text : text2);
        pushSpan(right, "replace", kind === "delete" ? text2 : text);
        end = end2;
      } else if (kind === "delete") {
        pushSpan(left, "delete", text);
      } else {
        pushSpan(right, "insert", text);
      }
    }
    k = end;
  }
  if (suffix) {
    pushSpan(left, "equal", suffix);
    pushSpan(right, "equal", suffix);
  }
  return { left, right };
}

/** 统计：新增 / 删除 / 改动行数 */
export function diffStats(rows: DiffRow[]): { added: number; removed: number; changed: number } {
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (const r of rows) {
    if (r.kind === "add") added++;
    else if (r.kind === "del") removed++;
    else if (r.kind === "change") changed++;
  }
  return { added, removed, changed };
}
