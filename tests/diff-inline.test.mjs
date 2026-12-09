// 1.4.0 版本对比·字级差异标识 纯函数单测（node:test）。
//
// 复用 TS 源码方式的选择：本机 Node ≥ 22.18 默认启用 type stripping，
// `import '../src/diff.ts'` 可直接跑（diff.ts 只有 interface / 类型标注，
// 无 enum / namespace 等需要 transform 的语法），无需 tsc 单编或额外依赖。
// 旧 Node 上可用 `node --experimental-strip-types --test tests/diff-inline.test.mjs`。
//
// 用法：node --test tests/diff-inline.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffInline, diffLines, diffStats, INLINE_MAX_CHARS } from '../src/diff.ts';

/** 把一侧 span 序列压成 [kind, text] 数组，便于 deepEqual */
const compact = spans => spans.map(s => [s.kind, s.text]);
/** span 拼接必须还原整行原文（不丢字、不重字、不乱序） */
const joinSide = spans => spans.map(s => s.text).join('');

test('纯替换：中段成对替换，左右两侧都标 replace（黄）', () => {
  const d = diffInline('今天下雨了', '今天下雪了');
  assert.deepEqual(compact(d.left), [['equal', '今天下'], ['replace', '雨'], ['equal', '了']]);
  assert.deepEqual(compact(d.right), [['equal', '今天下'], ['replace', '雪'], ['equal', '了']]);
  assert.equal(joinSide(d.left), '今天下雨了');
  assert.equal(joinSide(d.right), '今天下雪了');
});

test('纯新增：孤立 insert 只出现在右侧（绿），左侧全 equal', () => {
  const d = diffInline('他走进房间', '他慢慢走进房间');
  assert.deepEqual(compact(d.left), [['equal', '他走进房间']]);
  assert.deepEqual(compact(d.right), [['equal', '他'], ['insert', '慢慢'], ['equal', '走进房间']]);
});

test('纯删除：孤立 delete 只出现在左侧（红划线），右侧全 equal', () => {
  const d = diffInline('他慢慢地走进房间', '他走进房间');
  assert.deepEqual(compact(d.left), [['equal', '他'], ['delete', '慢慢地'], ['equal', '走进房间']]);
  assert.deepEqual(compact(d.right), [['equal', '他走进房间']]);
});

test('混合：替换 + 纯增 + 纯删同段共存，各归各色', () => {
  // 左「abcXdef」右「abcYdefZZ」：X→Y 替换，尾部 ZZ 纯增
  const d = diffInline('abcXdef', 'abcYdefZZ');
  assert.deepEqual(compact(d.left), [['equal', 'abc'], ['replace', 'X'], ['equal', 'def']]);
  assert.deepEqual(compact(d.right), [['equal', 'abc'], ['replace', 'Y'], ['equal', 'def'], ['insert', 'ZZ']]);
  // 左「abcXdefQQ」右「abcYdef」：X→Y 替换，尾部 QQ 纯删
  const d2 = diffInline('abcXdefQQ', 'abcYdef');
  assert.deepEqual(compact(d2.left), [['equal', 'abc'], ['replace', 'X'], ['equal', 'def'], ['delete', 'QQ']]);
  assert.deepEqual(compact(d2.right), [['equal', 'abc'], ['replace', 'Y'], ['equal', 'def']]);
});

test('不等长替换：delete 块 + insert 块长度不同也配对成 replace', () => {
  const d = diffInline('窗外下着小雨', '窗外下着倾盆大雨');
  // 「小」→「倾盆大」：左 1 字右 3 字，整体黄
  assert.deepEqual(compact(d.left), [['equal', '窗外下着'], ['replace', '小'], ['equal', '雨']]);
  assert.deepEqual(compact(d.right), [['equal', '窗外下着'], ['replace', '倾盆大'], ['equal', '雨']]);
});

test('公共前后缀：前后 equal 直接剪枝，中段才进 LCS', () => {
  // 中段两侧无公共字符（「旧甲」vs「新乙」），保证只有真正的替换段被标记；
  // 若中段含公共字（如「旧内容」vs「新内容」），LCS 会把公共字正确归入 equal——
  // 那属于算法正确行为，另由随机模糊测试覆盖。
  const a = '开头很长很长' + '旧甲' + '结尾也很长很长';
  const b = '开头很长很长' + '新乙' + '结尾也很长很长';
  const d = diffInline(a, b);
  assert.deepEqual(compact(d.left), [['equal', '开头很长很长'], ['replace', '旧甲'], ['equal', '结尾也很长很长']]);
  assert.deepEqual(compact(d.right), [['equal', '开头很长很长'], ['replace', '新乙'], ['equal', '结尾也很长很长']]);
});

test('emoji / 代理对按码点切：不出现半个字符', () => {
  const d = diffInline('出门😀回家', '出门😭回家');
  assert.deepEqual(compact(d.left), [['equal', '出门'], ['replace', '😀'], ['equal', '回家']]);
  assert.deepEqual(compact(d.right), [['equal', '出门'], ['replace', '😭'], ['equal', '回家']]);
  // 每个 span 内都不允许出现孤立代理项（半个 emoji）
  for (const spans of [d.left, d.right]) {
    for (const s of spans) {
      assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s.text),
        `span 切出半个代理对: ${JSON.stringify(s.text)}`);
    }
  }
  // 纯增 emoji 也整码点成段
  const d2 = diffInline('回家', '回家🎉🎉');
  assert.deepEqual(compact(d2.right), [['equal', '回家'], ['insert', '🎉🎉']]);
});

test('超长行退化：任一侧超过 INLINE_MAX_CHARS 码点返回 undefined', () => {
  const long = '字'.repeat(INLINE_MAX_CHARS + 1);
  assert.equal(diffInline(long, '短'), undefined);
  assert.equal(diffInline('短', long), undefined);
  // emoji 按码点计数：1500 个 emoji（UTF-16 长度 3000 > 阈值）不应误退化
  const emoji = '😀'.repeat(1500);
  assert.ok(emoji.length > INLINE_MAX_CHARS, 'UTF-16 长度应超阈值（验证码点计数）');
  assert.ok(diffInline(emoji, emoji + '尾'), '1500 码点不应按 UTF-16 长度误退化');
  // 恰好阈值（两侧各 2000 码点）仍做字级：末位 emoji 替换
  const exactA = '😀'.repeat(INLINE_MAX_CHARS - 1) + '🎉';
  const exactB = '😀'.repeat(INLINE_MAX_CHARS - 1) + '😭';
  const dExact = diffInline(exactA, exactB);
  assert.ok(dExact, '按码点恰好阈值不应退化');
  assert.deepEqual(compact(dExact.left).slice(-1), [['replace', '🎉']]);
  assert.deepEqual(compact(dExact.right).slice(-1), [['replace', '😭']]);
});

test('空行 / 空串：一侧为空时全部是纯增或纯删', () => {
  const d = diffInline('', '新写的一行');
  assert.deepEqual(compact(d.left), []);
  assert.deepEqual(compact(d.right), [['insert', '新写的一行']]);
  const d2 = diffInline('删掉的一行', '');
  assert.deepEqual(compact(d2.left), [['delete', '删掉的一行']]);
  assert.deepEqual(compact(d2.right), []);
  const d3 = diffInline('', '');
  assert.deepEqual(d3, { left: [], right: [] });
});

test('diffLines 集成：change 行带 inline，add/del/same 行不带', () => {
  const rows = diffLines(
    ['第一行不变', '今天下雨了', '只有旧版有'],
    ['第一行不变', '今天下雪了', '只有新版有'],
  );
  assert.equal(rows[0].kind, 'same');
  assert.equal(rows[0].inline, undefined);
  assert.equal(rows[1].kind, 'change');
  assert.deepEqual(compact(rows[1].inline.left), [['equal', '今天下'], ['replace', '雨'], ['equal', '了']]);
  assert.deepEqual(compact(rows[1].inline.right), [['equal', '今天下'], ['replace', '雪'], ['equal', '了']]);
  // 第三行「只有旧版有」→「只有新版有」也被配对成 change（旧→新 替换）
  assert.equal(rows[2].kind, 'change');
  // 行级统计口径不变
  assert.deepEqual(diffStats(rows), { added: 0, removed: 0, changed: 2 });
});

test('diffLines 集成：整行增删仍无 inline，行级统计口径不变', () => {
  const rows = diffLines(['甲', '乙'], ['甲', '丙', '丁']);
  const change = rows.filter(r => r.kind === 'change');
  const add = rows.filter(r => r.kind === 'add');
  for (const r of [...rows.filter(r => r.kind !== 'change')]) assert.equal(r.inline, undefined);
  for (const r of change) assert.ok(r.inline, 'change 行应带字级 span');
  assert.deepEqual(diffStats(rows), { added: add.length, removed: 0, changed: change.length });
});

test('diffLines 集成：超长改动行退化后 inline 缺席，行 kind 仍是 change', () => {
  const long = '字'.repeat(INLINE_MAX_CHARS + 1);
  const rows = diffLines([long + '旧'], [long + '新']);
  assert.equal(rows[0].kind, 'change');
  assert.equal(rows[0].inline, undefined);
});

test('span 序列还原性（随机模糊）：任意输入拼接都能还原左右原文', () => {
  // 简单可复现的伪随机（不用 Math.random，失败可重放）
  let seed = 42;
  const rand = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const pool = Array.from('中文测试abc字级差异😀🎉段落');
  const gen = len => Array.from({ length: len }, () => pool[rand(pool.length)]).join('');
  for (let t = 0; t < 200; t++) {
    const a = gen(rand(40));
    const b = gen(rand(40));
    const d = diffInline(a, b);
    assert.equal(joinSide(d.left), a, `左还原失败 a=${a} b=${b}`);
    assert.equal(joinSide(d.right), b, `右还原失败 a=${a} b=${b}`);
    // 同一位置 replace 段左右必须同时出现（成对性）
    const lRep = d.left.filter(s => s.kind === 'replace').length;
    const rRep = d.right.filter(s => s.kind === 'replace').length;
    assert.equal(lRep, rRep, `replace 段数左右不一致 a=${a} b=${b}`);
  }
});
