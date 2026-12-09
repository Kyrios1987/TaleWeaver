// 1.8.0 T04：映射判定（规则引擎 + 行协议容错 + AI 分批编排）单测（node:test）。
//
// 复用 TS 源码的方式照 tests/automark.test.mjs：先用 esbuild 把入口打成一个 ESM bundle，
// 再 import 那个 bundle（esbuild 是 vite 既有依赖，零新增）。之所以不用 diff-inline 那种
// "直接 import .ts" 的写法：ai.ts 依赖链上有 `@tauri-apps/api`，Node 里进不去；
// 打包成 bundle 后能在同一个模块实例上把 `api.aiChat` 换成本地 stub。
//
// 用法：node --test tests/convert-judge.test.mjs
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const bundle = path.join(here, '.convert-judge.bundle.mjs');
const entry = path.join(here, '.convert-judge-entry.mjs');

/**
 * 入口文件在 before() 里现写，不预先落盘：本文件被别的测试的 `after()` 清过临时文件，
 * 也避免两个测试各占一个 dotfile 名字互相踩。
 */
const ENTRY_SOURCE = `
export * from '../src/mindmap/convert/ai';
export * from '../src/mindmap/convert/rules';
export { api } from '../src/api/client';
`;

let m;
before(() => {
  fs.writeFileSync(entry, ENTRY_SOURCE, 'utf8');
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
  return import(`file://${bundle}`).then((mod) => {
    m = mod;
  });
});
after(() => {
  fs.rmSync(bundle, { force: true });
  fs.rmSync(entry, { force: true });
});

/**
 * 直接手搓 MapPlan：`spec` 是 { key, text, children } 的嵌套结构。
 * 规则引擎与编排测试都用它 —— 比经 toMapPlan 更直白，也能造出 toMapPlan 造不出的边界形状。
 */
const plan = (children) => {
  const byKey = new Map();
  const build = (spec, depth) => {
    const node = {
      key: spec.key,
      text: spec.text ?? spec.key,
      depth,
      level: 'note',
      source: 'rule',
      children: [],
    };
    byKey.set(node.key, node);
    node.children = (spec.children ?? []).map((c) => build(c, depth + 1));
    return node;
  };
  const rootSpec = { key: 'n', text: '整本书', children };
  const built = build(rootSpec, 1);
  return { root: built, byKey };
};

/** 造一棵 4 层小说脑图：n1/n2 卷 → n1.1/n1.2 章 → n1.1.1 n1.1.1.1 更深 */
const novelPlan4 = () =>
  plan([
    {
      key: 'n1',
      text: '第一卷 潮汐',
      children: [
        { key: 'n1.1', text: '第一章 雨夜', children: [{ key: 'n1.1.1', text: '杨致推门' , children: [{ key: 'n1.1.1.1', text: '雨声' }] }] },
        { key: 'n1.2', text: '第二章 天亮', children: [] },
      ],
    },
    {
      key: 'n2',
      text: '第二卷 暗流',
      children: [{ key: 'n2.1', text: '第一章 靠岸', children: [] }],
    },
  ]);

/** 扁平取 level，便于深比较 */
const levels = (p) => [...p.byKey.entries()].map(([k, n]) => [k, n.level]);
const levelOf = (p, key) => p.byKey.get(key).level;

// ══════════════════════════════════════════════════════════════
// 规则引擎
// ══════════════════════════════════════════════════════════════

test('requiresAi：小说 false，剧本四类 true（P0-13 / P0-14）', () => {
  assert.equal(m.requiresAi('novel'), false);
  for (const k of ['film', 'stage', 'short', 'animation']) {
    assert.equal(m.requiresAi(k), true, `${k} 必须靠 AI`);
  }
});

test('applyNovelRule：卷 = 根的直接子节点数，章 = 各卷子节点数，第 3 层起 plot（P0-13）', () => {
  const p = novelPlan4();
  m.applyNovelRule(p);

  // 根恒 note（D-2：根只作主题容器，不建卷不建章）
  assert.equal(levelOf(p, 'n'), 'note');

  // ① 卷数 = 根的直接子节点数（2）
  const volumes = p.root.children.filter((c) => c.level === 'volume');
  assert.equal(volumes.length, 2);
  // ② 章数 = 各卷子节点数（2 + 1）
  const chapters = [...p.byKey.values()].filter((n) => n.level === 'chapter');
  assert.equal(chapters.length, 3);
  // ③ 第 3 层起一律 plot，且再深也是 plot（不折叠、不越界）
  assert.equal(levelOf(p, 'n1.1.1'), 'plot');
  assert.equal(levelOf(p, 'n1.1.1.1'), 'plot');
  assert.equal(levelOf(p, 'n1.1'), 'chapter');

  // 全量 source = rule
  for (const [k, n] of p.byKey) assert.equal(n.source, 'rule', `${k} 的 source 应为 rule`);
});

test('applyNovelRule：幂等，且不吃掉兄弟分支', () => {
  const p = novelPlan4();
  m.applyNovelRule(p);
  const once = levels(p);
  m.applyNovelRule(p);
  assert.deepEqual(levels(p), once);
});

test('applyNovelRule：清掉旧的 fellBack/needsManual（规则重算之后不该还挂失败标）', () => {
  const p = novelPlan4();
  p.byKey.get('n1').fellBack = true;
  p.byKey.get('n1.1').needsManual = true;
  m.applyNovelRule(p);
  assert.equal(p.byKey.get('n1').fellBack, undefined);
  assert.equal(p.byKey.get('n1.1').needsManual, undefined);
});

test('applySubtreeRule：相对该分支起算（分支自身=卷、其子=章、更深=plot），不碰其它分支', () => {
  const p = novelPlan4();
  // 先让 n2 分支处于一个「明显不对」的状态，验证没被顺手改掉
  p.byKey.get('n2').level = 'ignore';
  p.byKey.get('n2.1').level = 'character';

  m.applySubtreeRule(p, 'n1', true);

  assert.equal(levelOf(p, 'n1'), 'volume');
  assert.equal(levelOf(p, 'n1.1'), 'chapter');
  assert.equal(levelOf(p, 'n1.2'), 'chapter');
  assert.equal(levelOf(p, 'n1.1.1'), 'plot');
  assert.equal(levelOf(p, 'n1.1.1.1'), 'plot');

  // 其它分支一字未动
  assert.equal(levelOf(p, 'n2'), 'ignore');
  assert.equal(levelOf(p, 'n2.1'), 'character');

  // 根永远是 note
  assert.equal(levelOf(p, 'n'), 'note');
});

test('applySubtreeRule(…, true)：子树每个节点都打 fellBack，且 source 全为 rule', () => {
  const p = novelPlan4();
  m.applySubtreeRule(p, 'n1', true);
  for (const k of ['n1', 'n1.1', 'n1.2', 'n1.1.1', 'n1.1.1.1']) {
    assert.equal(p.byKey.get(k).fellBack, true, `${k} 应标 fellBack`);
    assert.equal(p.byKey.get(k).source, 'rule', `${k} 的 source 应为 rule`);
  }
  // 没传的路径下不该有标
  assert.equal(p.byKey.get('n2').fellBack, undefined);
});

test('applySubtreeRule：不传 fellBackMark 时不打标（默认不伪造失败语义）', () => {
  const p = novelPlan4();
  m.applySubtreeRule(p, 'n1');
  assert.equal(p.byKey.get('n1').fellBack, undefined);
});

test('applySubtreeRule：key 不存在时静默返回，不崩、不改任何节点', () => {
  const p = novelPlan4();
  const before = levels(p);
  m.applySubtreeRule(p, 'n.不存在', true);
  assert.deepEqual(levels(p), before);
});

test('applySubtreeRule(根 key)：退化为全量规则，绝不把根变成卷', () => {
  const p = novelPlan4();
  m.applySubtreeRule(p, 'n', false);
  assert.equal(levelOf(p, 'n'), 'note');
  assert.equal(levelOf(p, 'n1'), 'volume');
  assert.equal(levelOf(p, 'n1.1'), 'chapter');
});

// ══════════════════════════════════════════════════════════════
// parseJudgeLines 容错（验收 ④ 逐条）
// ══════════════════════════════════════════════════════════════

const KEYS = new Set(['n2', 'n3', 'n4', 'n5']);

test('parseJudgeLines 基线：干净输出', () => {
  const r = m.parseJudgeLines('n2|卷\nn3|章\nn4|情节点', KEYS);
  assert.equal(r.failed, false);
  assert.equal(r.lines, 3);
  assert.equal(r.invalid, 0);
  assert.equal(r.hits.get('n2').level, 'volume');
  assert.equal(r.hits.get('n3').level, 'chapter');
  assert.equal(r.hits.get('n4').level, 'plot');
});

test('parseJudgeLines ①：带「1. 」「2) 」「（3）」编号前缀', () => {
  const r = m.parseJudgeLines('1. n2|卷\n2) n3|章\n（3）n4|情节点', KEYS);
  assert.equal(r.lines, 3, `实际: ${JSON.stringify([...r.hits])}`);
  assert.equal(r.invalid, 0);
  assert.equal(r.hits.get('n2').level, 'volume');
  assert.equal(r.hits.get('n3').level, 'chapter');
  assert.equal(r.hits.get('n4').level, 'plot');
});

test('parseJudgeLines ②：被 ``` 围栏包着（含 ```text 变体）', () => {
  const raw = '```text\nn2|卷\nn3|章\nn4|情节点\n```';
  const r = m.parseJudgeLines(raw, KEYS);
  assert.equal(r.lines, 3);
  assert.equal(r.invalid, 0, '围栏行不该记 invalid');
});

test('parseJudgeLines ③：全角竖线 ｜', () => {
  const r = m.parseJudgeLines('n2｜卷\nn3｜章', KEYS);
  assert.equal(r.lines, 2);
  assert.equal(r.invalid, 0);
  assert.equal(r.hits.get('n3').level, 'chapter');
});

test('parseJudgeLines ④：tab 分隔', () => {
  const r = m.parseJudgeLines('n2\t卷\nn3\t章\nn4\t情节点', KEYS);
  assert.equal(r.lines, 3);
  assert.equal(r.invalid, 0);
  assert.equal(r.hits.get('n4').level, 'plot');
});

test('parseJudgeLines ⑤：层级同义词全部归一（分卷/卷一/volume/章节/chapter/情节/plot/细节/人物/character/世界观/setting/批注/note/skip/none）', () => {
  const cases = [
    ['分卷', 'volume'],
    ['卷一', 'volume'],
    ['volume', 'volume'],
    ['章节', 'chapter'],
    ['chapter', 'chapter'],
    ['情节', 'plot'],
    ['plot', 'plot'],
    ['细节', 'plot'],
    ['人物', 'character'],
    ['character', 'character'],
    ['世界观', 'setting'],
    ['setting', 'setting'],
    ['批注', 'note'],
    ['note', 'note'],
    ['skip', 'ignore'],
    ['none', 'ignore'],
    // 大小写与空格
    ['VOLUME', 'volume'],
    [' Plot ', 'plot'],
  ];
  for (const [word, want] of cases) {
    const r = m.parseJudgeLines(`n2|${word}`, KEYS);
    assert.equal(r.lines, 1, `「${word}」没认出来`);
    assert.equal(r.hits.get('n2').level, want, `「${word}」应归一为 ${want}`);
  }
});

test('parseJudgeLines ⑥：夹杂多余解释行 → 记 invalid，不崩、不误判', () => {
  const raw = [
    '好的，以下是我的判定结果：',
    'n2|卷',
    '',
    '说明：n3 看起来像一章。',
    'n3|章',
    '希望对你有帮助！',
  ].join('\n');
  const r = m.parseJudgeLines(raw, KEYS);
  assert.equal(r.lines, 2, '两行有效');
  assert.equal(r.invalid, 3, '三行无分隔符的解释行记 invalid');
  assert.equal(r.failed, false, '2/4 = 50%，刚好不判失败');
  assert.deepEqual([...r.hits.keys()].sort(), ['n2', 'n3']);
});

test('parseJudgeLines ⑦：key 不在 keys 集合 → 记 invalid（防 AI 自编 key 串味）', () => {
  const r = m.parseJudgeLines('n2|卷\nx9|章\n第一章|章', KEYS);
  assert.equal(r.lines, 1, '只有 n2 有效');
  assert.equal(r.invalid, 2, 'x9 与「第一章」都不是允许的 key');
  assert.equal(r.hits.has('x9'), false);
  assert.equal(r.hits.has('第一章'), false, '用节点文字冒充 key 的行必须丢掉');
});

test('parseJudgeLines ③ 失败判据：有效 key 全部在分支外 → failed', () => {
  // 分支 key 是 n2..n5，AI 只回了别的分支的 key
  const r = m.parseJudgeLines('n7|卷\nn8|章\nn9|情节点', KEYS);
  assert.equal(r.lines, 0);
  assert.equal(r.invalid, 3);
  assert.equal(r.failed, true, '一条有效行都没有必须判失败');
});

test('parseJudgeLines（点名）：角色 / 设定带点名时解析出 name，其它层级忽略多余字段', () => {
  const r = m.parseJudgeLines('n2|角色|杨致\nn3|设定|雾港\nn4|plot|不该有点名', KEYS);
  assert.equal(r.hits.get('n2').name, '杨致');
  assert.equal(r.hits.get('n3').name, '雾港');
  assert.equal(r.hits.get('n4').name, '不该有点名', '协议外的字段原样保留，由上层决定用不用');
});

test('parseJudgeLines 失败判据 ①：空输入 / 纯空白 → failed', () => {
  for (const raw of ['', '   ', '\n\n\n']) {
    const r = m.parseJudgeLines(raw, KEYS);
    assert.equal(r.lines, 0);
    assert.equal(r.failed, true);
  }
});

test('parseJudgeLines 失败判据 ②：有效行 / 节点数 < 0.5 → failed', () => {
  // 5 个节点只判出 2 行 = 40% < 50%
  const keys5 = new Set(['n1', 'n2', 'n3', 'n4', 'n5']);
  const r = m.parseJudgeLines('n2|卷\nn3|章', keys5);
  assert.equal(r.lines, 2);
  assert.equal(r.failed, true, '40% 必须判失败');

  // 3 行 = 60% ≥ 50% → 不算失败（未判的节点按规则兜底）
  const ok = m.parseJudgeLines('n2|卷\nn3|章\nn4|情节', KEYS);
  assert.equal(ok.failed, false, '60% 不该判失败');
});

test('parseJudgeLines 失败判据 ② 边界：恰好 50% 不判失败', () => {
  const keys4 = new Set(['a', 'b', 'c', 'd']);
  const r = m.parseJudgeLines('a|卷\nb|章', keys4);
  assert.equal(r.failed, false, '2/4 恰好 50%，判据是「< 0.5」');
});

test('parseJudgeLines 失败判据 ②：重复行不能把有效率刷上去（判据看的是「判出几个节点」，不是「几行」）', () => {
  // 5 个节点，模型把同一个 key 重复写了 4 遍：行数 4/5 = 80% 看着合格，
  // 但实际只判出 1 个节点（20%）—— 必须判失败，否则整支分支会挂 source="ai" 的假成功标。
  const keys5 = new Set(['n1', 'n2', 'n3', 'n4', 'n5']);
  const r = m.parseJudgeLines('n1|卷\nn1|章\nn1|情节点\nn1|角色', keys5);
  assert.equal(r.lines, 4, '行数照实记 4 行');
  assert.equal(r.hits.size, 1, '但只判出 1 个节点');
  assert.equal(r.failed, true, '重复行不许骗过 50% 判据');
});

test('parseJudgeLines：CRLF、行尾标点、括号包裹的层级都能吃', () => {
  const r = m.parseJudgeLines('n2|卷。\r\nn3|（章）\r\nn4|【情节点】', KEYS);
  assert.equal(r.lines, 3);
  assert.equal(r.hits.get('n2').level, 'volume');
  assert.equal(r.hits.get('n3').level, 'chapter');
  assert.equal(r.hits.get('n4').level, 'plot');
});

test('parseJudgeLines：同一 key 重复出现时后者覆盖前者', () => {
  const r = m.parseJudgeLines('n2|章\nn2|卷', KEYS);
  assert.equal(r.hits.size, 1);
  assert.equal(r.hits.get('n2').level, 'volume');
});

test('parseJudgeLines：层级写 prototype 链上的词（constructor/toString/__proto__）→ 记 invalid，不许回填成函数', () => {
  const r = m.parseJudgeLines('n2|constructor\nn3|toString\nn4|__proto__\nn5|卷', KEYS);
  assert.equal(r.lines, 1, '只有 n5|卷 有效');
  assert.equal(r.invalid, 3);
  // 关键：hits 里绝不能有 level 是函数/对象的条目
  for (const [, hit] of r.hits) {
    assert.equal(typeof hit.level, 'string');
  }
  assert.equal(r.hits.get('n5').level, 'volume');
});

test('parseJudgeLines：层级写「第 3 章」「卷二」「（场）」这类变体也能归一', () => {
  const cases = [
    ['第3章', 'chapter'],
    ['第三章', 'chapter'],
    ['卷二', 'volume'],
    ['第十幕', 'volume'],
    ['章层', 'chapter'],
    ['plot级', 'plot'],
  ];
  for (const [word, want] of cases) {
    const r = m.parseJudgeLines(`n2|${word}`, KEYS);
    assert.equal(r.lines, 1, `「${word}」没认出来`);
    assert.equal(r.hits.get('n2').level, want, `「${word}」应归一为 ${want}`);
  }
});

// ══════════════════════════════════════════════════════════════
// buildPrompt / buildMessages（§4.4.2 骨架 + 裁剪口径）
// ══════════════════════════════════════════════════════════════

test('buildMessages：system 段是 SYSTEM_PROMPT，user 段是 buildPrompt', () => {
  const p = novelPlan4();
  const msgs = m.buildMessages(p, 'n1', 'novel');
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[0].content, m.SYSTEM_PROMPT);
  assert.equal(msgs[1].role, 'user');
  assert.equal(msgs[1].content, m.buildPrompt(p, 'n1', 'novel'));
});

test('buildPrompt：六个分段齐全，且写明「共 N 个 / 第 i 个」', () => {
  const p = novelPlan4();
  const text = m.buildPrompt(p, 'n2', 'novel');
  assert.match(text, /【作品】类型：小说/);
  assert.match(text, /【层级含义】/);
  assert.match(text, /【整图概览】/);
  assert.match(text, /【本次只判定这一个一级分支（共 2 个，这是第 2 个）/);
  assert.match(text, /【输出格式】/);
  // 本分支全量：该分支的 key 都在，别的分支的深层节点不在
  assert.match(text, /n2 第二卷 暗流/);
  assert.match(text, /n2\.1 第一章 靠岸/);
  assert.doesNotMatch(text, /n1\.1\.1 杨致推门/, '别分支的深层节点不该进本分支段');
});

test('buildPrompt：整图概览只放前两层（深层节点不进概览）', () => {
  const p = novelPlan4();
  const text = m.buildPrompt(p, 'n1', 'novel');
  const overview = text.slice(text.indexOf('【整图概览】'), text.indexOf('【本次只判定'));
  assert.match(overview, /n1 /, '第 2 层在概览里');
  assert.match(overview, /n2 /, '第 2 层在概览里');
  assert.doesNotMatch(overview, /n1\.1\.1/, '第 4 层不该进概览');
});

test('buildPrompt：本分支超 6000 字按 BFS 截断并追加省略提示', () => {
  // 每条 200 字的节点 × 80 个 = 16000 字，远超 6000
  const kids = Array.from({ length: 80 }, (_, i) => ({ key: `n1.${i + 1}`, text: '字'.repeat(200) }));
  const p = plan([{ key: 'n1', text: '第一卷', children: kids }]);
  const text = m.buildPrompt(p, 'n1', 'novel');
  const branchSeg = text.slice(text.indexOf('第一卷\n') + 4, text.indexOf('【输出格式】'));
  assert.ok(branchSeg.length <= m.BRANCH_LIMIT + 40, `本分支段应被截到 6000 字附近，实际 ${branchSeg.length}`);
  assert.match(branchSeg, /…（其余 \d+ 个节点省略）/);
});

test('buildPrompt：分支 key 不存在时不崩，仍产出可读 prompt', () => {
  const p = novelPlan4();
  const text = m.buildPrompt(p, 'n.ghost', 'film');
  assert.match(text, /【作品】类型：影视/);
  assert.match(text, /该分支不存在/);
});

// ══════════════════════════════════════════════════════════════
// judgeByBranches：调用次数 / 回填 / 兜底 / fatal / 中断
// ══════════════════════════════════════════════════════════════

/** 从 user 段里取出「本次只判定这一个一级分支」那一行给的分支 key */
const branchOf = (messages) => {
  const hit = messages[1].content.match(/【本次只判定这一个一级分支（共 \d+ 个，这是第 \d+ 个）：(\S+)/);
  return hit ? hit[1] : '';
};

/** 装 stub：handler 决定第 n 次调用返回什么；records 记录每次调用参数 */
const installStub = (handler) => {
  const records = [];
  m.api.aiChat = async (messages, model, temperature, timeoutMs) => {
    records.push({ messages, model, temperature, timeoutMs });
    return handler(messages, records.length);
  };
  return records;
};

test('judgeByBranches：调用次数恰等于一级分支数（验收 ③ / P0-12 ①）', async () => {
  // 6 个分支，每个都正常返回
  const p = plan(
    Array.from({ length: 6 }, (_, i) => ({
      key: `n${i + 1}`,
      text: `第${i + 1}卷`,
      children: [{ key: `n${i + 1}.1`, text: '第一章' }],
    })),
  );
  const records = installStub((messages) => {
    // 把本分支的 key 全部判成章（百分百有效）
    const top = branchOf(messages);
    return { content: [top, `${top}.1`].map((k) => `${k}|章`).join('\n'), usage: {} };
  });
  const called = [];
  const outcomes = [];
  await m.judgeByBranches(p, 'novel', {
    onBranch: (r) => outcomes.push(r),
    signal: { stop: false },
    onCall: (k) => called.push(k),
  });

  assert.equal(records.length, 6, '调用次数必须恰为分支数');
  assert.equal(called.length, 6);
  assert.equal(new Set(called).size, 6, '每个分支只调一次，不许重复');
  assert.equal(outcomes.length, 6);
  assert.ok(outcomes.every((o) => !o.failed));
});

test('judgeByBranches：每次调用都带 temperature 0.2 与 45s 超时（§8.1 / 7.2.2）', async () => {
  const p = novelPlan4();
  const records = installStub(() => ({ content: 'n1|卷\nn1.1|章\nn1.2|章\nn1.1.1|plot\nn1.1.1.1|plot', usage: {} }));
  await m.judgeByBranches(p, 'novel', { onBranch: () => {}, signal: { stop: false } });
  assert.equal(records.length, 2);
  for (const r of records) {
    assert.equal(r.temperature, 0.2);
    assert.equal(r.timeoutMs, 45_000);
    assert.equal(r.model, undefined, '不传 model，走用户配置的默认模型');
    assert.equal(r.messages[0].role, 'system');
  }
});

test('judgeByBranches：成功分支回填 level + source="ai"，且不串到别分支（P0-12 ②）', async () => {
  const p = novelPlan4();
  installStub((messages) => {
    // n1 分支：判成 角色 / 设定混合，与规则结果完全不同，便于验证真的用了 AI 的判定
    if (branchOf(messages) === 'n1') return { content: 'n1|角色\nn1.1|设定\nn1.2|plot', usage: {} };
    return { content: 'n2|卷\nn2.1|章', usage: {} };
  });
  await m.judgeByBranches(p, 'novel', { onBranch: () => {}, signal: { stop: false } });

  assert.equal(levelOf(p, 'n1'), 'character');
  assert.equal(levelOf(p, 'n1.1'), 'setting');
  assert.equal(levelOf(p, 'n1.2'), 'plot');
  assert.equal(p.byKey.get('n1').source, 'ai');
  // n2 分支用的是它自己那次调用的结果，没有被 n1 的行覆盖
  assert.equal(levelOf(p, 'n2'), 'volume');
  assert.equal(levelOf(p, 'n2.1'), 'chapter');
  assert.equal(p.byKey.get('n2').source, 'ai');
  // 根永远不动
  assert.equal(levelOf(p, 'n'), 'note');
});

test('judgeByBranches：AI 漏判的节点按规则兜底（6000 字截断的那些）', async () => {
  const p = novelPlan4();
  // 只判 n1 自己，剩下 4 个节点漏判 → 4/5 = 20% < 50% 会判失败；
  // 为了单独验证「漏判兜底」，改用 3 个节点的分支并给出 2 行（66%）
  const p2 = plan([{ key: 'n1', text: '第一卷', children: [{ key: 'n1.1', text: '第一章' }, { key: 'n1.2', text: '第二章' }] }]);
  installStub(() => ({ content: 'n1|角色\nn1.1|设定', usage: {} }));
  await m.judgeByBranches(p2, 'novel', { onBranch: () => {}, signal: { stop: false } });
  assert.equal(levelOf(p2, 'n1'), 'character');
  assert.equal(levelOf(p2, 'n1.1'), 'setting');
  // n1.2 漏判 → 相对层级 2 → chapter，source 回 rule
  assert.equal(levelOf(p2, 'n1.2'), 'chapter');
  assert.equal(p2.byKey.get('n1.2').source, 'rule');

  // 顺带确认 4 层那棵在同样 handler 下确实判失败（覆盖率不足）
  const outcomes = [];
  await m.judgeByBranches(p, 'novel', { onBranch: (r) => outcomes.push(r), signal: { stop: false } });
  assert.equal(outcomes[0].failed, true);
});

test('judgeByBranches 失败兜底（小说）：该分支回落规则 + fellBack，其它分支不受影响（验收 ⑤）', async () => {
  const p = novelPlan4();
  installStub((messages) => {
    if (branchOf(messages) === 'n1') return { content: '完全不是判定行的一段话', usage: {} };
    return { content: 'n2|角色\nn2.1|设定', usage: {} };
  });
  const outcomes = [];
  await m.judgeByBranches(p, 'novel', { onBranch: (r) => outcomes.push(r), signal: { stop: false } });

  const failed = outcomes.filter((o) => o.failed);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].branchKey, 'n1');
  // 文案必须自证：同时给出「行数」和「节点数」，否则「有效 10 行 / 20 个节点」这种
  // 情况用户算 50% 会认为该判成功、而我们判了失败，只会认定是我们的 bug
  assert.equal(
    failed[0].reason,
    '判定结果无法解析（有效 0 行，判出 0 个节点 / 本分支共 5 个，1 行无效）',
  );

  // 回落规则：分支自身 = 卷，其子 = 章，更深 = plot
  assert.equal(levelOf(p, 'n1'), 'volume');
  assert.equal(levelOf(p, 'n1.1'), 'chapter');
  assert.equal(levelOf(p, 'n1.1.1'), 'plot');
  assert.equal(p.byKey.get('n1').fellBack, true);
  assert.equal(p.byKey.get('n1').source, 'rule');

  // 另一分支保持 AI 判定，没有被打上 fellBack
  assert.equal(levelOf(p, 'n2'), 'character');
  assert.equal(p.byKey.get('n2').source, 'ai');
  assert.equal(p.byKey.get('n2').fellBack, undefined);
});

test('judgeByBranches 失败兜底（剧本）：不回落，全部 note + needsManual（验收 ⑤ / P0-14）', async () => {
  for (const kind of ['film', 'stage', 'short', 'animation']) {
    const p = novelPlan4();
    installStub(() => ({ content: '模型今天不想干活', usage: {} }));
    const outcomes = [];
    await m.judgeByBranches(p, kind, { onBranch: (r) => outcomes.push(r), signal: { stop: false } });

    assert.equal(outcomes.filter((o) => o.failed).length, 2, `${kind}: 两个分支都失败`);
    for (const k of ['n1', 'n1.1', 'n1.1.1', 'n1.1.1.1', 'n2', 'n2.1']) {
      assert.equal(levelOf(p, k), 'note', `${kind}/${k} 必须标备注`);
      assert.equal(p.byKey.get(k).needsManual, true, `${kind}/${k} 必须标 needsManual`);
      assert.equal(p.byKey.get(k).fellBack, undefined, `${kind}/${k} 不许回落`);
    }
  }
});

test('judgeByBranches：鉴权错误置 fatal 并终止后续分支（7.2.3）', async () => {
  const p = plan(
    Array.from({ length: 5 }, (_, i) => ({ key: `n${i + 1}`, text: `卷${i + 1}`, children: [{ key: `n${i + 1}.1`, text: '章' }] })),
  );
  installStub(() => {
    throw Object.assign(new Error('x'), { message: '尚未接入 API，请在设置里填写 API Key', code: 'invalid' });
  });
  const outcomes = [];
  const called = [];
  await m.judgeByBranches(p, 'novel', {
    onBranch: (r) => outcomes.push(r),
    signal: { stop: false },
    onCall: (k) => called.push(k),
  });

  // 并发 2：两个 worker 各打一枪，都 fatal 后不再发起
  assert.ok(called.length <= 2, `fatal 之后不许再发起请求，实际打了 ${called.length} 次`);
  assert.ok(outcomes.length <= 2);
  assert.ok(outcomes.some((o) => o.fatal === true), '必须有一个带 fatal');
  assert.equal(outcomes[0].fatal, true);
  assert.match(outcomes[0].reason, /尚未接入 API/);
});

test('judgeByBranches：401 / 402 / 余额 都算 fatal，超时不算', () => {
  for (const msg of ['API 返回错误（401 Unauthorized）：bad key', 'API 返回错误（402 Payment Required）', '余额不足', '账户额度已用完']) {
    assert.equal(m.isFatalAiError(msg), true, `「${msg}」应判 fatal`);
  }
  for (const msg of ['请求超时（45 秒），该分支已跳过', 'API 返回错误（500）：upstream error', '响应解析失败：xxx']) {
    assert.equal(m.isFatalAiError(msg), false, `「${msg}」不该判 fatal（其余分支还能继续）`);
  }
});

// ══════════════════════════════════════════════════════════════
// 收尾 sealUnjudgedBranches：中断 / fatal 后「从未判过」的分支
//
// t05-dialog 报的真缺口：`toMapPlan` 初值是 level="note", source="rule"，
// 中断 / fatal 后剩下的分支节点停在这个初值上，**没有任何 needsManual**。
// 确认页的可执行性判断数 needsManual（manualGate），于是按钮可点 →
// 剧本四类静默产出空结构，正是 PRD 6「宁可拦截，不静默出错」禁止的事。
// ══════════════════════════════════════════════════════════════

/** 数一支分支里有多少个 needsManual */
const manualCount = (p, topKey) => {
  let n = 0;
  const walk = (node) => {
    if (node.needsManual) n += 1;
    for (const c of node.children) walk(c);
  };
  walk(p.byKey.get(topKey));
  return n;
};

test('seal（剧本 + fatal）：剩余分支全部补 needsManual，按钮因此会置灰（PRD 6 拦截）', async () => {
  const p = plan(
    [1, 2, 3, 4, 5].map((i) => ({ key: `n${i}`, text: `第${i}集`, children: [{ key: `n${i}.1`, text: '场' }] })),
  );
  installStub(() => {
    throw new Error('尚未接入 API，请在设置里填写 API Key');
  });
  const outcomes = [];
  await m.judgeByBranches(p, 'film', { onBranch: (r) => outcomes.push(r), signal: { stop: false } });

  // 只有并发 2 的那两支回调过
  assert.ok(outcomes.length <= 2, `fatal 后不该继续发起，实际 ${outcomes.length}`);
  assert.ok(outcomes.some((o) => o.fatal === true));

  // 关键：5 个分支的全部 10 个节点都必须是 needsManual
  // —— 包括「一次都没被判过」的 n3/n4/n5 及其子节点
  for (const top of ['n1', 'n2', 'n3', 'n4', 'n5']) {
    assert.equal(manualCount(p, top), 2, `${top} 整支应全部标 needsManual`);
  }
});

test('seal（剧本 + 中断）：在途丢弃 + 剩余分支都补 needsManual', async () => {
  const p = plan(
    [1, 2, 3, 4].map((i) => ({ key: `n${i}`, text: `第${i}集`, children: [{ key: `n${i}.1`, text: '场' }] })),
  );
  const signal = { stop: false };
  m.api.aiChat = async () => {
    signal.stop = true; // 第一次请求返回前用户点了中断
    return { content: 'n1|卷\nn1.1|章', usage: {} };
  };
  const outcomes = [];
  await m.judgeByBranches(p, 'film', { onBranch: (r) => outcomes.push(r), signal });

  assert.equal(outcomes.length, 0, '在途结果丢弃，一个都不回调');
  // 4 支 × 2 节点 = 8 个，全部要标
  for (const top of ['n1', 'n2', 'n3', 'n4']) {
    assert.equal(manualCount(p, top), 2, `${top} 整支应全部标 needsManual`);
  }
});

test('seal（小说 + 中断）：不补 needsManual，未判分支保持初值（可继续转换）', async () => {
  const p = plan(
    [1, 2, 3, 4].map((i) => ({ key: `n${i}`, text: `第${i}卷`, children: [{ key: `n${i}.1`, text: '章' }] })),
  );
  const signal = { stop: false };
  m.api.aiChat = async () => {
    signal.stop = true;
    return { content: '', usage: {} };
  };
  await m.judgeByBranches(p, 'novel', { onBranch: () => {}, signal });

  for (const top of ['n1', 'n2', 'n3', 'n4']) {
    assert.equal(manualCount(p, top), 0, `${top} 小说不该被拦（needsManual 只给剧本四类）`);
  }
});

test('seal：全部成功时是 no-op（不误伤已判定结果）', async () => {
  const p = novelPlan4();
  // 分支内节点数必须全判到（n1 那支有 5 个节点，只回 2 行会 40% < 50% 判失败）
  installStub(() => ({
    content: [
      'n1|角色', 'n1.1|设定', 'n1.2|plot', 'n1.1.1|plot', 'n1.1.1.1|plot',
      'n2|角色', 'n2.1|设定',
    ].join('\n'),
    usage: {},
  }));
  const outcomes = [];
  await m.judgeByBranches(p, 'film', { onBranch: (r) => outcomes.push(r), signal: { stop: false } });

  assert.equal(outcomes.length, 2);
  assert.ok(outcomes.every((o) => !o.failed), '两支都成功');
  // 剧本类型但全都判成功了 → 一个 needsManual 都不该有
  assert.equal(manualCount(p, 'n1'), 0);
  assert.equal(manualCount(p, 'n2'), 0);
  // 已判定的层级也不许被 seal 改回 note
  assert.equal(levelOf(p, 'n1'), 'character');
});

test('seal：不覆盖用户已手改（touched）与已判定节点的层级', async () => {
  const p = plan(
    [1, 2, 3].map((i) => ({ key: `n${i}`, text: `第${i}集`, children: [{ key: `n${i}.1`, text: '场' }] })),
  );
  // 模拟用户先手改了 n3.1
  p.byKey.get('n3.1').level = 'plot';
  p.byKey.get('n3.1').touched = true;

  installStub(() => {
    throw new Error('尚未接入 API，请在设置里填写 API Key');
  });
  await m.judgeByBranches(p, 'film', { onBranch: () => {}, signal: { stop: false } });

  // n3.1 已不是 note 且 touched → seal 不许把它改成 note，也不打标
  assert.equal(levelOf(p, 'n3.1'), 'plot', '用户手改的层级不许被覆盖');
  assert.equal(p.byKey.get('n3.1').needsManual, undefined, '用户已指定的不该再要求手动指定');
  // 同支的 n3 仍是初值 → 要补标
  assert.equal(p.byKey.get('n3').needsManual, true);
});

test('seal（剧本 + 单分支重试）：已成功的分支不被后续 fatal 的 seal 误伤', async () => {
  const p = plan(
    [1, 2, 3].map((i) => ({ key: `n${i}`, text: `第${i}集`, children: [{ key: `n${i}.1`, text: '场' }] })),
  );
  // n1 成功，n2/n3 遇到 fatal
  installStub((messages) => {
    const k = branchOf(messages);
    if (k === 'n1') return { content: 'n1|角色\nn1.1|设定', usage: {} };
    throw new Error('API 返回错误（402 Payment Required）：Insufficient Balance');
  });
  const outcomes = [];
  await m.judgeByBranches(p, 'film', { onBranch: (r) => outcomes.push(r), signal: { stop: false } });

  // n1 已判成功 → 不该被补 needsManual
  assert.equal(manualCount(p, 'n1'), 0, '已成功的分支不许被 seal 补标');
  assert.equal(levelOf(p, 'n1'), 'character');
  assert.equal(levelOf(p, 'n1.1'), 'setting');
  // n2/n3 要么 fatal 兜底、要么从未判过 —— 都必须全部 needsManual
  assert.equal(manualCount(p, 'n2'), 2);
  assert.equal(manualCount(p, 'n3'), 2);
});

test('seal 在 onBranch 抛错时仍然执行（组件侧异常不该让剧本静默放行）', async () => {
  const p = plan(
    [1, 2, 3].map((i) => ({ key: `n${i}`, text: `第${i}集`, children: [{ key: `n${i}.1`, text: '场' }] })),
  );
  installStub(() => ({ content: 'n1|卷\nn1.1|章', usage: {} }));
  // 模拟组件 setState 抛错：这是调用方的代码，不许让它把「剩余分支的拦截标」一起废掉
  await assert.rejects(
    () =>
      m.judgeByBranches(p, 'film', {
        onBranch: () => {
          throw new Error('组件炸了');
        },
        signal: { stop: false },
      }),
    /组件炸了/,
    'onBranch 的异常不许被吞掉（确认页靠 reject 显示错误）',
  );

  // n1 那一支在 onBranch 抛错**之前**就已经 applyHits 成功（level 已变），
  // 所以它不该被补 needsManual —— 节点有真实层级，不需要人工指定。
  assert.equal(manualCount(p, 'n1'), 0, '已判定成功的分支不该被补标');
  assert.equal(levelOf(p, 'n1'), 'volume');
  assert.equal(levelOf(p, 'n1.1'), 'chapter');

  // 真正「一次都没判过」的是 n2 / n3（第一个 worker 就抛错退出，循环不再推进）
  for (const top of ['n2', 'n3']) {
    assert.equal(manualCount(p, top), 2, `${top} 从未判过，必须补标才能拦住按钮`);
  }
});

test('onBranch 抛错 + 该支判成 note：不许被误拦（judged 登记必须抢在回调之前）', async () => {
  // 这条锁的是一个**极易漏的边界**：`opts.onBranch(outcome)` 在 `judgeBranch` 的 return
  // **之前**执行。回调抛错时 judgeBranch 直接抛出去、永不返回，若 `judged.add` 写在
  // `await judgeBranch(...)` 之后，这支就永远不会被登记 → seal 把它当「从未判过」。
  //
  // 而 `markUntouchedAsManual` 的守卫是 `level === "note"`，**挡不住 AI 判成 note 的分支**
  // （那种分支 level 恰好就是 note）。于是「AI 明确说这是备注」的分支会被硬扣上
  // 「AI 未判出，请手动指定」—— 用户被要求手动指定一个 AI 已经判好的东西。
  const p = plan([
    { key: 'n1', text: '第1集', children: [{ key: 'n1.1', text: '场' }] },
    { key: 'n2', text: '第2集', children: [{ key: 'n2.1', text: '场' }] },
  ]);
  // n1 判成 note（= AI 说「这是备注，不是剧情」），n2 从未判过
  installStub((messages) => {
    if (branchOf(messages) === 'n1') return { content: 'n1|note\nn1.1|note', usage: {} };
    return { content: '', usage: {} };
  });

  let calls = 0;
  await assert.rejects(
    () =>
      m.judgeByBranches(p, 'film', {
        onBranch: () => {
          calls += 1;
          throw new Error('setState 炸了');
        },
        signal: { stop: false },
      }),
    /setState 炸了/,
  );

  // n1 的 level 确实是 note（AI 的判定），但它**有确定结局**，不该被补 needsManual
  assert.equal(levelOf(p, 'n1'), 'note');
  assert.equal(
    p.byKey.get('n1').needsManual,
    undefined,
    'n1 是 AI 明确判成备注的分支，不该被要求手动指定（judged 必须抢在 onBranch 之前登记）',
  );
  assert.equal(p.byKey.get('n1.1').needsManual, undefined);
  // 真正没判过的那支仍要补标
  assert.ok(calls >= 1, '至少回调过一次');
});

test('judgeByBranches：普通失败（超时/500）不 fatal，后续分支照常调用（7.2.2）', async () => {
  const p = plan(
    Array.from({ length: 4 }, (_, i) => ({ key: `n${i + 1}`, text: `卷${i + 1}`, children: [{ key: `n${i + 1}.1`, text: '章' }] })),
  );
  let n = 0;
  installStub(() => {
    n += 1;
    if (n === 1) throw new Error('请求超时（45 秒），该分支已跳过');
    return { content: 'n2|卷\nn2.1|章', usage: {} };
  });
  const called = [];
  const outcomes = [];
  await m.judgeByBranches(p, 'novel', {
    onBranch: (r) => outcomes.push(r),
    signal: { stop: false },
    onCall: (k) => called.push(k),
  });
  assert.equal(called.length, 4, '非 fatal 失败不许中止后续分支');
  assert.equal(outcomes.length, 4);
  assert.equal(outcomes.filter((o) => o.fatal).length, 0);
});

test('judgeByBranches：signal.stop = true 后不再发起新分支，在途结果丢弃', async () => {
  const p = plan(
    Array.from({ length: 6 }, (_, i) => ({ key: `n${i + 1}`, text: `卷${i + 1}`, children: [{ key: `n${i + 1}.1`, text: '章' }] })),
  );
  const signal = { stop: false };
  const called = [];
  const outcomes = [];
  installStub((messages) => {
    // 第一次调用返回前用户点了「中断」
    signal.stop = true;
    return { content: 'n1|角色\nn1.1|设定', usage: {} };
  });
  await m.judgeByBranches(p, 'novel', { onBranch: (r) => outcomes.push(r), signal, onCall: (k) => called.push(k) });

  assert.ok(called.length <= 2, `中断后不许再发起新分支，实际 ${called.length} 次`);
  assert.equal(outcomes.length, 0, '在途结果必须丢弃（不回填、不回调）');
  // 关键：丢弃 = 一个节点都没被改
  for (const [k, node] of p.byKey) {
    if (k === 'n') continue;
    assert.equal(node.level, 'note', `${k} 不该被回填`);
    assert.equal(node.source, 'rule');
  }
});

test('judgeByBranches：空分支（只有根）直接返回，零调用', async () => {
  const p = plan([]);
  const called = [];
  await m.judgeByBranches(p, 'novel', { onBranch: () => {}, signal: { stop: false }, onCall: (k) => called.push(k) });
  assert.equal(called.length, 0);
});

test('judgeByBranches：onBranch 按分支逐个回调（已出结果的分支先渲染，PRD 4.2-5）', async () => {
  const p = novelPlan4();
  installStub(() => ({ content: 'n1|卷\nn1.1|章\nn1.2|章\nn1.1.1|plot\nn1.1.1.1|plot', usage: {} }));
  const order = [];
  await m.judgeByBranches(p, 'novel', { onBranch: (r) => order.push(r.branchKey), signal: { stop: false } });
  assert.equal(order.length, 2);
  assert.deepEqual([...order].sort(), ['n1', 'n2']);
});

test('judgeByBranches：并发上限 2（用计数器验证同时在飞的请求不超过 2）', async () => {
  const p = plan(
    Array.from({ length: 8 }, (_, i) => ({ key: `n${i + 1}`, text: `卷${i + 1}`, children: [{ key: `n${i + 1}.1`, text: '章' }] })),
  );
  let inflight = 0;
  let peak = 0;
  m.api.aiChat = async (messages) => {
    inflight += 1;
    peak = Math.max(peak, inflight);
    await new Promise((r) => setTimeout(r, 5));
    inflight -= 1;
    return { content: '', usage: {} };
  };
  await m.judgeByBranches(p, 'novel', { onBranch: () => {}, signal: { stop: false } });
  assert.equal(m.BRANCH_CONCURRENCY, 2);
  assert.ok(peak <= 2, `并发峰值 ${peak} 超过 ${m.BRANCH_CONCURRENCY}`);
  assert.ok(peak >= 2, '并发应该真的用上 2，否则 40 个分支会慢一倍');
});

test('judgeByBranches：onCall 记录次数 = onBranch 记录次数（无中断无 fatal 时）', async () => {
  const p = novelPlan4();
  installStub(() => ({ content: 'n1|卷\nn1.1|章\nn1.2|章\nn1.1.1|plot\nn1.1.1.1|plot', usage: {} }));
  const called = [];
  const done = [];
  await m.judgeByBranches(p, 'novel', { onBranch: (r) => done.push(r), signal: { stop: false }, onCall: (k) => called.push(k) });
  assert.equal(called.length, done.length);
});

// ══════════════════════════════════════════════════════════════
// 集成一：错误从真实 Error 对象（含 code）里也能认出 fatal
// ══════════════════════════════════════════════════════════════

test('judgeByBranches：后端抛 {message, code} 结构化错误时 reason 走 errText 三段拼接', async () => {
  const p = plan([{ key: 'n1', text: '第一卷', children: [{ key: 'n1.1', text: '第一章' }] }]);
  installStub(() => {
    throw { message: 'API 返回错误（402）：Insufficient Balance', code: 'invalid' };
  });
  const outcomes = [];
  await m.judgeByBranches(p, 'novel', { onBranch: (r) => outcomes.push(r), signal: { stop: false } });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].fatal, true);
  assert.equal(outcomes[0].reason, 'API 返回错误（402）：Insufficient Balance（invalid）');
});

// ══════════════════════════════════════════════════════════════
// judgeBranch：单分支重试（P1-06 的底座）
// ══════════════════════════════════════════════════════════════

test('judgeBranch：只重跑指定分支，不动已成功的其它分支', async () => {
  const p = novelPlan4();
  // 第一轮：n1 失败回落，n2 成功
  installStub((messages) => {
    if (branchOf(messages) === 'n1') return { content: '垃圾输出', usage: {} };
    return { content: 'n2|角色\nn2.1|设定', usage: {} };
  });
  await m.judgeByBranches(p, 'novel', { onBranch: () => {}, signal: { stop: false } });
  assert.equal(p.byKey.get('n1').fellBack, true);

  // 第二轮：只重试 n1
  const records = installStub(() => ({ content: 'n1|卷\nn1.1|章\nn1.2|章\nn1.1.1|plot\nn1.1.1.1|plot', usage: {} }));
  const outcome = await m.judgeBranch(p, 'novel', 'n1', { onBranch: () => {}, signal: { stop: false } });

  assert.equal(records.length, 1, '重试只发一次请求');
  assert.equal(outcome.failed, false);
  assert.equal(levelOf(p, 'n1'), 'volume');
  assert.equal(p.byKey.get('n1').source, 'ai');
  assert.equal(p.byKey.get('n1').fellBack, undefined, '重试成功后必须抹掉 fellBack');
  // n2 分支一字未动（还是第一轮 AI 判的 角色/设定）
  assert.equal(levelOf(p, 'n2'), 'character');
  assert.equal(levelOf(p, 'n2.1'), 'setting');
});

test('judgeBranch：重试后仍未判出 → 再次回落，fellBack 保持', async () => {
  const p = novelPlan4();
  installStub(() => ({ content: 'n1|卷\nn1.1|章\nn1.2|章\nn1.1.1|plot\nn1.1.1.1|plot', usage: {} }));
  await m.judgeBranch(p, 'novel', 'n1', { onBranch: () => {}, signal: { stop: false } });
  assert.equal(p.byKey.get('n1').fellBack, undefined);

  installStub(() => ({ content: '还是不行', usage: {} }));
  const outcome = await m.judgeBranch(p, 'novel', 'n1', { onBranch: () => {}, signal: { stop: false } });
  assert.equal(outcome.failed, true);
  assert.equal(p.byKey.get('n1').fellBack, true);
});

test('judgeBranch：分支 key 不存在 → 不崩、不回调、不请求', async () => {
  const p = novelPlan4();
  const records = installStub(() => ({ content: 'n1|卷', usage: {} }));
  let called = 0;
  const outcome = await m.judgeBranch(p, 'novel', 'n.ghost', {
    onBranch: () => {
      called += 1;
    },
    signal: { stop: false },
  });
  assert.equal(records.length, 0);
  assert.equal(called, 0);
  assert.equal(outcome.failed, true);
  assert.match(outcome.reason, /该分支不存在/);
});

test('judgeBranch：已中断时不发起请求、不回填、返回 cancelled', async () => {
  const p = novelPlan4();
  const records = installStub(() => ({ content: 'n1|卷', usage: {} }));
  const outcome = await m.judgeBranch(p, 'novel', 'n1', { onBranch: () => {}, signal: { stop: true } });
  assert.equal(records.length, 0);
  assert.equal(outcome.cancelled, true);
  assert.equal(p.byKey.get('n1').level, 'note', '不该被回填');
});

test('names 通道：AI 给的点名被收集到 opts.names（T05 落点名的可选来源）', async () => {
  const p = novelPlan4();
  installStub(() => ({ content: 'n1|角色|杨致\nn1.1|设定|雾港\nn1.2|plot', usage: {} }));
  const names = new Map();
  await m.judgeByBranches(p, 'novel', {
    onBranch: () => {},
    signal: { stop: false },
    names,
  });
  assert.equal(names.get('n1'), '杨致');
  assert.equal(names.get('n1.1'), '雾港');
  assert.equal(names.has('n1.2'), false, 'plot 没有点名，不该写进 names');
});

// ══════════════════════════════════════════════════════════════
// BranchOutcome 的定位字段：index / total / keys（T05 增量渲染用）
// ══════════════════════════════════════════════════════════════

test('BranchOutcome 带 index / total / keys：回调顺序 ≠ 分支顺序，必须按 index 定位', async () => {
  // 4 个分支，让后发的先返回（模拟网络乱序）
  const p = plan(
    [1, 2, 3, 4].map((i) => ({ key: `n${i}`, text: `卷${i}`, children: [{ key: `n${i}.1`, text: '章' }] })),
  );
  m.api.aiChat = async (messages) => {
    const key = messages[1].content.match(/【本次只判定这一个一级分支（共 \d+ 个，这是第 \d+ 个）：(\S+)/)[1];
    const order = Number(key.slice(1));
    // 分支号越大，返回越快 → 回调顺序与分支顺序相反
    await new Promise((r) => setTimeout(r, (5 - order) * 4));
    return { content: `${key}|卷\n${key}.1|章`, usage: {} };
  };

  const outcomes = [];
  await m.judgeByBranches(p, 'novel', { onBranch: (r) => outcomes.push(r), signal: { stop: false } });

  assert.equal(outcomes.length, 4);
  assert.equal(outcomes[0].total, 4, 'total 每次回调都带');
  // index 与 branchKey 必须对得上每个分支，不受回调顺序影响
  for (const o of outcomes) {
    assert.equal(o.total, 4);
    assert.equal(p.root.children[o.index].key, o.branchKey, 'index 必须指向正确的分支');
    assert.deepEqual(o.keys, [o.branchKey, `${o.branchKey}.1`], 'keys 是该分支全量 key（前序）');
  }
  // 回调顺序确实是乱序的（否则这条测试没验到东西）
  assert.notDeepEqual(
    outcomes.map((o) => o.index),
    [0, 1, 2, 3],
    '本测试需要乱序回调才有意义',
  );
});

test('judgeBranch 失败文案自证：同 key 重复 10 遍时，用户能看出「10 行但只判出 1 个节点」', async () => {
  // team-lead 指出的具体场景：20 个节点的分支，模型把 n1 重复写了 10 遍。
  // lines=10、hits.size=1、keys.size=20。用户若只看「有效 10 行 / 20 个节点」会算 50%
  // 认为该成功，而我们判失败 → 只会认定是我们的 bug。所以文案必须把 hits.size 也写出来。
  const kids = Array.from({ length: 19 }, (_, i) => ({ key: `n1.${i + 1}`, text: `细节${i + 1}` }));
  const p = plan([{ key: 'n1', text: '第一卷', children: kids }]);
  installStub(() => ({ content: Array.from({ length: 10 }, () => 'n1|卷').join('\n'), usage: {} }));

  const outcomes = [];
  await m.judgeByBranches(p, 'novel', { onBranch: (r) => outcomes.push(r), signal: { stop: false } });

  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].failed, true, '1/20 = 5% < 50%，必须判失败');
  // 文案里三个数字缺一不可：行数（10）、判出节点数（1）、分支总数（20）
  assert.match(outcomes[0].reason, /有效 10 行/);
  assert.match(outcomes[0].reason, /判出 1 个节点/);
  assert.match(outcomes[0].reason, /本分支共 20 个/);
});

test('BranchOutcome.keys 在失败分支上也完整（T05 要按 key 给整支标「已回落」）', async () => {
  const p = plan([{ key: 'n1', text: '第一卷', children: [{ key: 'n1.1', text: '第一章', children: [{ key: 'n1.1.1', text: '细节' }] }] }]);
  installStub(() => ({ content: '不是判定行', usage: {} }));
  const outcomes = [];
  await m.judgeByBranches(p, 'novel', { onBranch: (r) => outcomes.push(r), signal: { stop: false } });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].failed, true);
  assert.deepEqual(outcomes[0].keys, ['n1', 'n1.1', 'n1.1.1']);
  assert.equal(outcomes[0].index, 0);
  assert.equal(outcomes[0].total, 1);
});