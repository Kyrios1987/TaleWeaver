// 1.8.0 T03：转换执行层的纯逻辑单测（node:test）
//
// 只测**不碰网络 / 不碰磁盘**的那部分：`buildOutlineTasks` / `buildRosterTasks` /
// `countPlan` / `nodeText`。这三块是全功能里最容易「静默错」的地方 ——
// 写错了不报错、不崩，只是卷章落错位、章名少一半、角色名被截断，
// 而画布和左栏看起来都「有东西」。
//
// 运行：node --test tests/convert-apply.test.mjs
// （先 esbuild 打包，照 tests/automark.test.mjs 的既有做法，零新增依赖）
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const bundle = path.join(here, '.convert.bundle.mjs');
const entry = path.join(here, '.convert-entry.mjs');

// crypto.randomUUID 在 Node 18+ 全局有；apply.ts 通过 roster.uid() 用它
before(() => {
  fs.writeFileSync(
    entry,
    [
      `export * from '../src/mindmap/convert/apply.ts';`,
      `export * from '../src/mindmap/convert/model.ts';`,
      `export * from '../src/mindmap/nodeText.ts';`,
    ].join('\n'),
  );
  execFileSync(
    process.execPath,
    [
      path.join(root, 'node_modules', 'esbuild', 'bin', 'esbuild'),
      entry,
      '--bundle',
      '--format=esm',
      '--platform=node',
      `--outfile=${bundle}`,
    ],
    { cwd: root, stdio: 'pipe' },
  );
});
after(() => {
  fs.rmSync(bundle, { force: true });
  fs.rmSync(entry, { force: true });
});

let mod;
const load = async () => {
  if (!mod) mod = await import(`file://${bundle}?t=${Date.now()}`);
  return mod;
};

/** 造一个 MapNode（只写测试需要的字段） */
const node = (key, text, level, children = [], depth = 1) => ({
  key,
  text,
  depth,
  level,
  source: "rule",
  children,
});

/** 造一份 MapPlan：根 + 给定子树，并自动补 byKey */
function planOf(children, rootText = "雾港") {
  const byKey = new Map();
  const index = (n, d) => {
    n.depth = d;
    byKey.set(n.key, n);
    n.children.forEach((c) => index(c, d + 1));
  };
  const root = node("n", rootText, "note", children, 1);
  index(root, 1);
  return { set: { root, byKey }, root, byKey };
}

// ── 落点顺序 ─────────────────────────────────────────────

test("卷章落点：顺序与 request 逐项对齐（不能靠标题匹配）", async () => {
  const m = await load();
  // 三个同名卷 —— 标题匹配必然串味，只有下标对齐才对
  const plan = planOf([
    node("n1", "第一卷", "volume", [node("n1.1", "第一章", "chapter")]),
    node("n2", "第一卷", "volume", [node("n2.1", "第一章", "chapter")]),
    node("n3", "第一卷", "volume", [node("n3.1", "第一章", "chapter")]),
  ]);
  const tasks = m.buildOutlineTasks(plan.set, "novel");

  assert.equal(tasks.request.groups.length, 3);
  assert.deepEqual(
    tasks.volumeKeys,
    ["n1", "n2", "n3"],
    "volumeKeys 必须与 groups 下标一一对应",
  );
  assert.deepEqual(tasks.chapterKeys, [["n1.1"], ["n2.1"], ["n3.1"]]);
});

test("plot 只进纲树、不建实体；纲树深度超 5 层被折叠并计数", async () => {
  const m = await load();
  // 卷 → 章 → plot 一条 7 层的链
  const deep = node("n1.1.1", "p1", "plot", [
    node("n1.1.1.1", "p2", "plot", [
      node("n1.1.1.1.1", "p3", "plot", [
        node("n1.1.1.1.1.1", "p4", "plot", [
          node("n1.1.1.1.1.1.1", "p5", "plot", [node("n1.1.1.1.1.1.1.1", "p6", "plot")]),
        ]),
      ]),
    ]),
  ]);
  const plan = planOf([node("n1", "卷", "volume", [node("n1.1", "章", "chapter", [deep])])]);
  const tasks = m.buildOutlineTasks(plan.set, "novel");

  assert.equal(tasks.request.groups.length, 1);
  assert.equal(tasks.request.groups[0].documents.length, 1);
  // 只建 1 卷 1 章，plot 不产生实体
  assert.equal(tasks.request.looseDocuments.length, 0);
  assert.ok(tasks.overflowDepth > 0, "超 5 层的 plot 必须计入 overflowDepth");
});

// ── 空名回落（D-5 ① 分落点区别对待）────────────────────

test("空名卷 → 未命名卷；空名章 → 第 X 章（X 按卷内序号）", async () => {
  const m = await load();
  const plan = planOf([
    node("n1", "   ", "volume", [
      node("n1.1", "", "chapter"),
      node("n1.2", "   ", "chapter"),
    ]),
  ]);
  const tasks = m.buildOutlineTasks(plan.set, "novel");
  assert.equal(tasks.request.groups[0].title, "未命名卷");
  assert.equal(tasks.request.groups[0].documents[0].title, "第 1 章");
  assert.equal(tasks.request.groups[0].documents[1].title, "第 2 章", "X 必须按卷内序号递增");
});

test("空名角色跳过不建；空名设定回落到未命名设定", async () => {
  const m = await load();
  const plan = planOf([
    node("n1", "  ", "character"),
    node("n2", "", "setting"),
    node("n3", "杨致", "character", [node("n3.1", "推门进来", "plot")]),
  ]);
  const tasks = m.buildRosterTasks(plan.set, {});
  assert.equal(tasks.characters.length, 1, "空名角色不该建卡");
  assert.equal(tasks.skippedCharacters.length, 1);
  assert.equal(tasks.settings[0].name, "未命名设定");
  assert.equal(tasks.characters[0].name, "杨致");
  assert.equal(tasks.characters[0].bio, "推门进来", "子节点原文按行拼进小传");
});

// ── 零截断（D-5 ②，与既有 ExtractPanel 的 slice(0,30) 相反）──

test("40 字角色名零截断（不能被 30 字上限砍掉）", async () => {
  const m = await load();
  const longName = "一二三四五六七八九十".repeat(4); // 40 字
  assert.equal(longName.length, 40);
  const plan = planOf([node("n1", longName, "character")]);
  const tasks = m.buildRosterTasks(plan.set, {});
  assert.equal(tasks.characters[0].name, longName);
  assert.equal(tasks.characters[0].name.length, 40);
});

test("卷/章名超 100 字被截断并计入 overLongTitle", async () => {
  const m = await load();
  const long = "甲".repeat(150);
  const plan = planOf([
    node("n1", long, "volume", [node("n1.1", long, "chapter")]),
    node("n2", "正常卷", "volume", []),
  ]);
  const tasks = m.buildOutlineTasks(plan.set, "novel");
  assert.equal(tasks.request.groups[0].title.length, m.TITLE_LIMIT);
  assert.equal(tasks.request.groups[0].documents[0].title.length, m.TITLE_LIMIT);
  assert.equal(tasks.overLongTitle, 2);
});

// ── 计数与实际落点一致（P0-10 ③）────────────────────────

test("countPlan 与 buildOutlineTasks 的卷章数完全一致", async () => {
  const m = await load();
  const plan = planOf([
    node("n1", "卷一", "volume", [
      node("n1.1", "第一章", "chapter"),
      node("n1.2", "第二章", "chapter"),
    ]),
    node("n2", "卷二", "volume", [node("n2.1", "第一章", "chapter")]),
    node("n3", "一个角色", "character"),
  ]);
  const counts = m.countPlan(plan.set, { outline: true, characters: true, setting: true });
  const tasks = m.buildOutlineTasks(plan.set, "novel");
  const realChapters = tasks.request.groups.reduce((s, g) => s + g.documents.length, 0) + tasks.request.looseDocuments.length;

  assert.equal(counts.volumes, tasks.request.groups.length, "预览卷数必须等于实际建出的卷数");
  assert.equal(counts.chapters, realChapters, "预览章数必须等于实际建出的章数");
  assert.equal(counts.characters, 1);
});

test("忽略节点的整棵子树都不计数（不能只跳过自己）", async () => {
  const m = await load();
  const plan = planOf([
    node("n1", "被忽略的卷", "ignore", [
      node("n1.1", "下面的章", "chapter"),
      node("n1.2", "再下一章", "chapter"),
    ]),
    node("n2", "真卷", "volume", [node("n2.1", "真章", "chapter")]),
  ]);
  const counts = m.countPlan(plan.set, { outline: true, characters: true, setting: true });
  assert.equal(counts.volumes, 1, "被忽略卷的子章不能算进来");
  assert.equal(counts.chapters, 1);
  assert.equal(counts.ignored, 3, "忽略节点 + 其下 2 个子节点 = 3");
});

test("短剧单层：volume 也落到未归属章，不建空卷", async () => {
  const m = await load();
  const plan = planOf([
    node("n1", "第一集", "volume"),
    node("n2", "第二集", "volume"),
  ]);
  const tasks = m.buildOutlineTasks(plan.set, "short");
  assert.equal(tasks.request.groups.length, 0, "短剧不该建卷");
  assert.equal(tasks.request.looseDocuments.length, 2);
});

// ── nodeText D-4 ────────────────────────────────────────

test("D-4：>20 字节点写 _fullText，显示截到 20 字；重复调用幂等", async () => {
  const m = await load();
  // 25 字（写死长度断言，防止以后改测试数据时又缩回 20 以内导致这条静默失去意义）
  const long = "雨夜的雾港码头，钟声从很远的地方慢慢传过来";
  assert.ok(long.length > m.MAX_TEXT, `测试数据必须真超 ${m.MAX_TEXT} 字，实际 ${long.length}`);
  const n = { data: { text: long } };
  assert.equal(m.withFullText(n), true);
  assert.equal(n.data._fullText, long);
  assert.equal(n.data.text.length, m.MAX_TEXT);
  // 再跑一次：已经是截断态，plain <= 20 且 _fullText 以 plain 开头 → 保留原文
  const again = m.withFullText(n);
  assert.equal(again, false, "第二次不该再报截断");
  assert.equal(n.data._fullText, long, "原文必须仍在");
});

test("D-4 规则 B：把长文字改写成另外 20 字 → 旧原文必须删掉", async () => {
  const m = await load();
  const n = { data: { text: "一二三四五六七八九十一二三四五六七八九十甲乙丙丁" } };
  m.withFullText(n);
  const oldFull = n.data._fullText;
  assert.ok(oldFull);
  // 用户重写成完全不同的短文字
  n.data.text = "换成完全不同的内容";
  m.withFullText(n);
  assert.equal(n.data._fullText, undefined, "旧原文不能当成新文字的原文保留");
  assert.equal(m.fullTextOf(n), "换成完全不同的内容");
});

test("D-4 规则 B：仍是原文前缀 → 保留原文（用户只是看得清）", async () => {
  const m = await load();
  const n = { data: { text: "一二三四五六七八九十一二三四五六七八九十甲乙丙丁" } };
  m.withFullText(n);
  const full = n.data._fullText;
  // 删成 10 字，仍是原文前缀
  n.data.text = "一二三四五六七八九十";
  m.withFullText(n);
  assert.equal(n.data._fullText, full, "前缀缩短应保留原文");
});

test("fullTextOf 对老数据（无 _fullText）天然回落到显示文字", async () => {
  const m = await load();
  assert.equal(m.fullTextOf({ data: { text: "短名" } }), "短名");
  assert.equal(m.fullTextOf({ data: { text: "<p>富文本</p>", richText: true } }), "富文本");
});

test("prepareImportedTree 补 uid 且不改入参", async () => {
  const m = await load();
  const tree = { data: { text: "根" }, children: [{ data: { text: "子" }, children: [] }] };
  const out = m.prepareImportedTree(tree);
  assert.ok(out.data.uid, "根必须有 uid");
  assert.ok(out.children[0].data.uid, "子节点必须有 uid");
  assert.equal(tree.data.uid, undefined, "不能修改入参");
});

// ===== 预览 = 执行（P0-10 ③ 的不变量测试）=================
//
// 上一批测试只锁了「卷章数一致」，用的树都是「卷 → 章」这种二层整齐结构 ——
// 恰恰照不出真正的窟窿：`countPlan` 递归全树、`buildOutlineTasks` 只走两层，
// 于是「卷下卷里的章」「章下挂章」「顶层章的子章」全是**预览有、执行没有**。
//
// 所以这里不逐个列举场景（列不全），改为**枚举形状 + 断言不变量**：
// 对每一棵树、每一种作品类型，`countPlan` 的四个计数必须与 `buildOutlineTasks`
// 的真实产物逐项相等。漏一条路径就会在某个形状上炸出来。
//
// 配套一条反向检查：`scanPlan` 的 items 里每个「会建」的节点，
// 必须在 `request` / `volumeTrees` / `chapterTrees` 里真的出现 —— 否则
// 「计数对上了但内容丢了」也能骗过上面的等式（两边都不建、都不数）。

/** 造树的简写 */
const V = (k, t, c = []) => node(k, t, "volume", c);
const C = (k, t, c = []) => node(k, t, "chapter", c);
const P = (k, t, c = []) => node(k, t, "plot", c);

/** 把一棵 plan 的卷章与纲树全部摊平，便于断言「真建了」 */
function flattenReal(tasks) {
  const volumes = tasks.request.groups.map((g) => g.title);
  const chapters = [
    ...tasks.request.groups.flatMap((g) => g.documents.map((d) => d.title)),
    ...tasks.request.looseDocuments.map((d) => d.title),
  ];
  return { volumes, chapters };
}

test("不变量：任意树形状下，预览计数与执行产物完全一致", async () => {
  const m = await load();

  // 覆盖「整齐的 / 嵌套的 / 跨层的 / 单层的 / 孤儿情节」各类形状。
  // 加新形状直接往这里加一行即可，不需要再写一条测试。
  const shapes = {
    "卷>章": [V("a", "卷1", [C("a1", "章1")])],
    "顶层章": [C("a", "顶层章")],
    "嵌套卷(叶子)": [V("a", "卷1", [V("a1", "卷2")])],
    "嵌套卷带章": [V("a", "卷1", [V("a1", "卷2", [C("a1x", "藏章")])])],
    "章下挂章": [V("a", "卷1", [C("a1", "章1", [C("a1x", "子章")])])],
    "章下挂卷": [V("a", "卷1", [C("a1", "章1", [V("a1v", "深卷")])])],
    "卷 + 顶层章": [V("a", "卷1"), C("b", "顶层章")],
    "卷>章>情节": [V("a", "卷1", [C("a1", "章1", [P("p", "情节")])])],
    "卷>情节(无章)": [V("a", "卷1", [P("p", "卷纲情节")])],
    "三层嵌套卷": [V("a", "卷1", [V("a1", "卷2", [V("a1x", "卷3")])])],
    "卷下忽略挂章": [V("a", "卷1", [node("ig", "忽略", "ignore", [C("igx", "被隐章")])])],
    "顶层情节点(孤儿)": [P("p", "孤儿情节")],
    "深层情节": [
      V("a", "卷1", [C("a1", "章1", [
        P("p1", "L1", [P("p2", "L2", [P("p3", "L3", [P("p4", "L4", [P("p5", "L5", [P("p6", "L6")])])])])]),
      ])]),
    ],
  };

  for (const [name, children] of Object.entries(shapes)) {
    for (const type of ["novel", "short", "film", "stage", "animation"]) {
      const plan = planOf(children);
      plan.type = type;

      const counts = m.countPlan(plan, { outline: true, characters: true, setting: true });
      const tasks = m.buildOutlineTasks(plan, type);
      const real = flattenReal(tasks);

      const where = `[${name} / ${type}]`;
      assert.equal(counts.volumes, real.volumes.length, `${where} 卷数：预览 ≠ 执行`);
      assert.equal(counts.chapters, real.chapters.length, `${where} 章数：预览 ≠ 执行`);
      assert.equal(
        counts.dropped ?? 0,
        tasks.dropped,
        `${where} dropped：预览 ≠ 执行（两个函数必须对同一份 plan 给出同一个数）`,
      );
      assert.equal(counts.overflowDepth, tasks.overflowDepth, `${where} 超纲折叠数：预览 ≠ 执行`);
    }
  }
});

test("不变量：scanPlan 判「会建」的节点必须真的出现在产物里", async () => {
  const m = await load();
  // 这条防的是「两边都不建、都不数」—— 计数相等但内容全丢，上面那条等式照样绿。
  const plan = planOf([
    V("a", "卷1", [
      C("a1", "章1", [P("p1", "章内情节")]),
      C("a2", "章2"),
      P("vp", "卷级情节"),
    ]),
    C("b", "顶层章", [P("p2", "顶层章情节")]),
  ]);
  plan.type = "novel";

  const tasks = m.buildOutlineTasks(plan, "novel");
  const scan = m.scanPlan(plan, "novel");

  const builtVolumeKeys = new Set(tasks.volumeKeys.filter(Boolean));
  const builtDocKeys = new Set([...tasks.chapterKeys.flat(), ...tasks.looseKeys].filter(Boolean));

  for (const item of scan.items) {
    if (item.land.dropped) continue;
    if (item.land.kind === "volume") {
      assert.ok(builtVolumeKeys.has(item.node.key), `卷「${item.node.text}」判了会建却没建`);
    }
    if (item.land.kind === "chapter" || item.land.kind === "episode") {
      assert.ok(builtDocKeys.has(item.node.key), `章「${item.node.text}」判了会建却没建`);
    }
  }

  // 情节点的文字必须真的进了某个纲树（不是只算了个数）
  const allPlotTexts = [];
  const collect = (list) => {
    for (const x of list) {
      allPlotTexts.push(x.text);
      if (x.children?.length) collect(x.children);
    }
  };
  for (const tree of tasks.volumeTrees.values()) collect(tree);
  for (const tree of tasks.chapterTrees.values()) collect(tree);

  for (const item of scan.items) {
    if (item.node.level !== "plot" || item.land.dropped) continue;
    if (item.outlineDepth > m.OUTLINE_MAX_DEPTH) continue; // 超层被折叠，不算丢
    assert.ok(
      allPlotTexts.includes(item.node.text),
      `情节点「${item.node.text}」没进任何纲树`,
    );
  }
});

test("嵌套结构不丢内容：卷下卷里的章挂到爷爷卷，章下章同为一级章", async () => {
  const m = await load();
  // 「卷2」被判 dropped（卷不能嵌套卷），但它下面的章不能跟着消失 ——
  // 否则用户看到「不建 1 个卷」，实际连里面的 1 章也没了。
  const plan = planOf([V("a", "卷1", [V("a1", "卷2", [C("a1x", "里面的章", [P("p", "情节")])])])]);
  plan.type = "novel";
  const tasks = m.buildOutlineTasks(plan, "novel");

  assert.equal(tasks.dropped, 1, "嵌套的那个卷要被报为不建");
  assert.equal(tasks.request.groups.length, 1);
  assert.deepEqual(
    tasks.request.groups[0].documents.map((d) => d.title),
    ["里面的章"],
    "卷2 被丢，但它下面的章要挂到卷1（内容不能跟着卷一起丢）",
  );
  // 章纲也要跟着挂对
  const ck = tasks.chapterKeys[0][0];
  assert.equal(tasks.chapterTrees.get(ck).length, 1);
  assert.equal(tasks.chapterTrees.get(ck)[0].text, "情节");
});

test("章下挂章：两个章平级挂同一卷，子章的情节进自己的章纲", async () => {
  const m = await load();
  const plan = planOf([V("a", "卷1", [C("a1", "章1", [C("a1x", "子章", [P("p", "子情节")])])])]);
  plan.type = "novel";
  const tasks = m.buildOutlineTasks(plan, "novel");

  assert.deepEqual(tasks.request.groups[0].documents.map((d) => d.title), ["章1", "子章"]);
  assert.equal(tasks.request.groups[0].documents.length, 2);
  // 情节必须进「子章」的纲，不能因为缩进关系进到「章1」
  const subKey = tasks.chapterKeys[0][1];
  assert.equal(tasks.chapterTrees.get(subKey).length, 1);
  assert.equal(tasks.chapterTrees.get(subKey)[0].text, "子情节");
  const firstKey = tasks.chapterKeys[0][0];
  assert.equal(tasks.chapterTrees.get(firstKey).length, 0, "章1 不该抢走子章的情节");
});

test("短剧单层：卷与章都落成 looseDocument，不产生「集下挂集」", async () => {
  const m = await load();
  const plan = planOf([V("a", "集1", [C("a1", "场1", [P("p", "情节")])]), V("b", "集2")]);
  plan.type = "short";
  const tasks = m.buildOutlineTasks(plan, "short");

  assert.equal(tasks.request.groups.length, 0, "短剧没有卷这一层");
  assert.deepEqual(tasks.request.looseDocuments.map((d) => d.title), ["集1", "场1", "集2"]);
  // 情节挂在「场1」的纲里
  const ck = tasks.looseKeys[1];
  assert.equal(tasks.chapterTrees.get(ck)[0].text, "情节");
});

test("角色/设定遵守 ignore：被忽略的整支不建卡、不计数", async () => {
  const m = await load();
  // 用户把一整支标成「忽略」，预览显示跳过 3 个节点、0 个角色 ——
  // 实际却把里面的角色建了卡，这是最不能接受的一类（标了忽略还是建出来）。
  const plan = planOf([
    node("ig", "这段先忽略", "ignore", [node("ch", "杨致", "character"), node("st", "雾港", "setting")]),
    node("ok", "陆离", "character"),
  ]);
  plan.type = "novel";

  const counts = m.countPlan(plan, { outline: true, characters: true, setting: true });
  const tasks = m.buildRosterTasks(plan, {}, "novel");

  assert.deepEqual(tasks.characters.map((c) => c.name), ["陆离"], "被忽略的角色不能建卡");
  assert.equal(tasks.settings.length, 0, "被忽略的设定不能建");
  assert.equal(counts.characters, 1);
  assert.equal(counts.settings, 0);
  assert.equal(counts.ignored, 3, "忽略节点 + 2 个子节点 = 3");
});

test("子设定只建一层：不会被父设定和顶层各建一遍", async () => {
  const m = await load();
  // setting 的子节点是「子设定」内容，不是新的平级落点。
  // 若遍历下探进去，雾港会带着 children=[码头] 建一次，码头又被单独建一次。
  const plan = planOf([
    node("s", "雾港", "setting", [node("s1", "码头", "setting", [node("s2", "灯塔", "setting")])]),
  ]);
  plan.type = "novel";

  const counts = m.countPlan(plan, { outline: true, characters: true, setting: true });
  const tasks = m.buildRosterTasks(plan, {}, "novel");

  assert.equal(tasks.settings.length, 1, "只建顶层那一条");
  assert.equal(tasks.settings[0].name, "雾港");
  assert.equal(tasks.settings[0].children.length, 1, "码头作为子设定挂在雾港下");
  assert.equal(tasks.settings[0].children[0].name, "码头");
  assert.equal(tasks.settings[0].children[0].children.length, 1, "灯塔作为孙设定");
  assert.equal(counts.settings, 1, "预览也只数 1 条（与执行一致）");
});

test("顶层情节点无处可挂：报 dropped，不能谎报「并入第 1 层」", async () => {
  const m = await load();
  const plan = planOf([P("p", "孤零零的情节")]);
  plan.type = "novel";

  const counts = m.countPlan(plan, { outline: true, characters: true, setting: true });
  const tasks = m.buildOutlineTasks(plan, "novel");
  const scan = m.scanPlan(plan, "novel");

  assert.equal(counts.dropped, 1);
  assert.equal(tasks.dropped, 1);
  assert.equal(tasks.request.groups.length, 0);
  assert.equal(tasks.request.looseDocuments.length, 0);
  // 预览文案必须说「不建」，不能说「并入纲树第 1 层」
  const label = m.targetLabel(plan.root.children[0], {
    type: "novel",
    item: scan.items[0],
  });
  assert.match(label, /不建/);
  assert.doesNotMatch(label, /并入/);
});