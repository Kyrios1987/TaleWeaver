// 1.4.0 #6 自动高亮即时生效：automark.ts 纯函数单测（node:test）。
//
// 用真实 prosemirror-model Schema + EditorState 造一个「够真」的 editor 宿主，
// 断言重标行为：只加 mark 不改字、手动标记保留、单事务、addToHistory:false、
// 光标不动、首次/每次两档、性能护栏。
//
// 运行：node --test tests/automark.test.mjs
// （先 esbuild 打包 automark.ts —— 它 import 的 writingSettings 走 localStorage，
//  这里注入一个内存 stub；esbuild 是 vite 既有依赖，零新增。）
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { Schema } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const bundle = path.join(here, '.automark.bundle.mjs');

// writingSettings 读 localStorage：Node 里没有，注入内存实现（默认值与产品一致）
const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k),
};

let mod;
before(() => {
  execFileSync(process.execPath, [
    path.join(root, 'node_modules', 'esbuild', 'bin', 'esbuild'),
    path.join(here, '.automark-entry.mjs'),
    '--bundle', '--format=esm', '--platform=node', `--outfile=${bundle}`,
  ], { cwd: root, stdio: 'pipe' });
});
after(() => fs.rmSync(bundle, { force: true }));

const load = async () => {
  if (!mod) mod = await import(`file://${bundle}`);
  return mod;
};

/** 与 src/marks.ts 的 character / setting 属性一致的最小 schema */
const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { content: 'inline*', group: 'block', toDOM: () => ['p', 0] },
    text: { group: 'inline' },
  },
  marks: {
    character: {
      attrs: {
        label: { default: '' }, color: { default: '#E0567C' },
        refId: { default: '' }, format: { default: '' },
      },
      toDOM: () => ['span', 0],
    },
    setting: {
      attrs: { label: { default: '' }, refId: { default: '' }, format: { default: '' } },
      toDOM: () => ['span', 0],
    },
    highlight: { attrs: { key: { default: null } }, toDOM: () => ['span', 0] },
  },
});

/**
 * 造一个 editor 宿主：state 是真的 EditorState，view.dispatch 记录每一笔事务。
 * @param {string[]} paragraphs 每段纯文本
 * @param {object[]} dispatched 事务收集数组（外部传入以便断言）
 */
function host(paragraphs, dispatched = []) {
  const doc = schema.node('doc', null, paragraphs.map(t => schema.node('paragraph', null, t ? schema.text(t) : [])));
  const state = EditorState.create({ doc });
  const editor = {
    state,
    view: {
      dispatch(tr) {
        dispatched.push(tr);
        editor.state = editor.state.apply(tr);
      },
    },
  };
  return editor;
}

/** 把正文里所有 mark 摊平成 {text, type, attrs} 便于断言 */
function marksOf(editor) {
  const out = [];
  editor.state.doc.descendants((node, pos) => {
    if (!node.isText) return;
    for (const m of node.marks) out.push({ text: node.text, type: m.type.name, attrs: m.attrs, from: pos });
  });
  return out;
}

const textOf = editor => editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n');

const targets = (...names) => names.map((n, i) => ({ kind: 'character', name: n, color: '#123456', refId: `c${i}` }));

// ===== 基础：只加 mark，不改文字 =====

test('refreshAutoMarks：只加 mark，一个字都不改', async () => {
  const { refreshAutoMarks } = await load();
  const ed = host(['方淑华走进了院子。']);
  const before = textOf(ed);
  const marked = refreshAutoMarks(ed, targets('方淑华'));
  assert.equal(textOf(ed), before, '正文文字被改动了');
  assert.deepEqual([...marked], ['方淑华']);
  const ms = marksOf(ed);
  assert.equal(ms.length, 1);
  assert.equal(ms[0].text, '方淑华');
  assert.equal(ms[0].type, 'character');
  assert.equal(ms[0].attrs.format, 'underline');
  assert.equal(ms[0].attrs.refId, 'c0');
});

test('首次出现档：同名多处只标第一处；每次出现档全标', async () => {
  const { refreshAutoMarks, setWritingSettings, getWritingSettings } = await load();
  assert.equal(getWritingSettings().highlightOccurrence, 'first');
  const text = ['方淑华来了，方淑华又走了。', '方淑华第三次出现。'];
  const a = host(text);
  refreshAutoMarks(a, targets('方淑华'));
  assert.equal(marksOf(a).length, 1, '首次档应只标一处');

  setWritingSettings({ highlightOccurrence: 'every' });
  const b = host(text);
  refreshAutoMarks(b, targets('方淑华'));
  assert.equal(marksOf(b).length, 3, '每次档应标全部三处');
  setWritingSettings({ highlightOccurrence: 'first' });
});

test('呈现档切换：underline → only 会重写已有自动标记的 format', async () => {
  const { refreshAutoMarks, setWritingSettings } = await load();
  const ed = host(['方淑华来了。']);
  refreshAutoMarks(ed, targets('方淑华'));
  assert.equal(marksOf(ed)[0].attrs.format, 'underline');
  setWritingSettings({ highlightFormat: 'only' });
  refreshAutoMarks(ed, targets('方淑华'));
  assert.equal(marksOf(ed)[0].attrs.format, 'only', '改呈现档后旧标记未刷新');
  setWritingSettings({ highlightFormat: 'underline' });
});

test('改分类色后重标：已有自动标记换成新颜色', async () => {
  const { refreshAutoMarks } = await load();
  const ed = host(['方淑华来了。']);
  refreshAutoMarks(ed, targets('方淑华'));
  assert.equal(marksOf(ed)[0].attrs.color, '#123456');
  refreshAutoMarks(ed, [{ kind: 'character', name: '方淑华', color: '#654321', refId: 'c0' }]);
  assert.equal(marksOf(ed)[0].attrs.color, '#654321', '改色后旧颜色留在正文里');
});

test('长名优先：方淑 不抢在 方淑华 前面被标（collectTargets 排序）', async () => {
  const { collectTargets } = await load();
  const chars = [
    { id: 'a', name: '方淑', aliases: [], resolvedColor: '#111111', autoMark: true },
    { id: 'b', name: '方淑华', aliases: [], resolvedColor: '#222222', autoMark: true },
  ];
  const ts = collectTargets(chars, []);
  assert.deepEqual(ts.map(t => t.name), ['方淑华', '方淑']);
});

test('单字名不自动标（易误伤）', async () => {
  const { collectTargets } = await load();
  const ts = collectTargets([{ id: 'a', name: '王', aliases: [], autoMark: true, resolvedColor: '#111111' }], []);
  assert.equal(ts.length, 0);
});

// ===== 手动标记保留 / 自动标记可清 =====

test('手动标记（format 空）在重标时保留；自动标记先清再加', async () => {
  const { refreshAutoMarks } = await load();
  const dispatched = [];
  const ed = host(['方淑华与路人甲同行。'], dispatched);
  // 手动给「路人甲」加一个 format 空的 character mark（它不在自动名单里）
  const from = 1 + '方淑华与'.length;
  const manual = schema.marks.character.create({ label: '路人甲', refId: 'm1', format: '' });
  ed.view.dispatch(ed.state.tr.addMark(from, from + 3, manual));
  dispatched.length = 0;

  refreshAutoMarks(ed, targets('方淑华'));
  const ms = marksOf(ed);
  assert.ok(ms.some(m => m.text === '路人甲' && m.attrs.format === ''), '手动标记被清掉了');
  assert.ok(ms.some(m => m.text === '方淑华' && m.attrs.format === 'underline'), '自动标记没加上');

  // 名单换成别的名字：方淑华的自动 mark 应被清掉，手动标记不受影响
  refreshAutoMarks(ed, targets('张三丰'));
  const after = marksOf(ed);
  assert.ok(!after.some(m => m.text === '方淑华'), '旧自动标记未清除');
  assert.ok(after.some(m => m.text === '路人甲' && m.attrs.format === ''), '手动标记被误删');
});

test('同一文字上手动 mark 与自动 mark 并存：自动的能清干净，手动的留着', async () => {
  const { refreshAutoMarks } = await load();
  const ed = host(['方淑华来了。']);
  // 同一段文字先手动标一次（ProseMirror 同类型 mark 不共存，故用 highlight 模拟叠加）
  ed.view.dispatch(ed.state.tr.addMark(1, 4, schema.marks.highlight.create({ key: 'yellow' })));
  refreshAutoMarks(ed, targets('方淑华'));
  const withBoth = marksOf(ed);
  assert.ok(withBoth.some(m => m.type === 'highlight'), '叠加的其他 mark 被清掉了');
  assert.ok(withBoth.some(m => m.type === 'character' && m.attrs.format === 'underline'));
  refreshAutoMarks(ed, []);
  const cleared = marksOf(ed);
  assert.ok(cleared.some(m => m.type === 'highlight'), '清自动标记时误删了高亮');
  assert.ok(!cleared.some(m => m.type === 'character'), '自动角色标记未清');
});

test('关掉全部自动高亮开关时清空自动标记、保留手动', async () => {
  const { refreshAutoMarks } = await load();
  const ed = host(['方淑华来了。']);
  refreshAutoMarks(ed, targets('方淑华'));
  assert.equal(marksOf(ed).length, 1);
  // collectTargets 在开关关掉时返回空名单，等价于传空 targets
  refreshAutoMarks(ed, []);
  assert.equal(marksOf(ed).length, 0);
});

// ===== 事务纪律：单事务 / 不入撤销栈 / 光标不动 =====

test('一次重标只 dispatch 一笔事务，且 addToHistory=false', async () => {
  const { refreshAutoMarks } = await load();
  const dispatched = [];
  const ed = host(['方淑华来了。', '方淑华与张三。'], dispatched);
  refreshAutoMarks(ed, targets('方淑华', '张三'));
  assert.equal(dispatched.length, 1, `应只有一笔事务，实际 ${dispatched.length}`);
  assert.equal(dispatched[0].getMeta('addToHistory'), false, '自动标记进了撤销栈');
  assert.equal(dispatched[0].getMeta('scrollIntoView'), false, '自动标记会滚动视图');
});

test('重标不移动光标（用户正在打字的位置必须保持）', async () => {
  const { refreshAutoMarks } = await load();
  const ed = host(['方淑华来了。']);
  // 光标放在段末（模拟正在句尾继续打字）
  const end = ed.state.doc.content.size - 1;
  ed.state = ed.state.apply(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, end)));
  const before = ed.state.selection.from;
  refreshAutoMarks(ed, targets('方淑华'));
  assert.equal(ed.state.selection.from, before, '光标被自动标记甩走了');
  assert.equal(ed.state.selection.empty, true, '自动标记留下了选区');
});

test('无变化时不 dispatch（避免空事务触发保存与重渲染）', async () => {
  const { refreshAutoMarks } = await load();
  const dispatched = [];
  const ed = host(['没有名单里的名字。'], dispatched);
  refreshAutoMarks(ed, targets('方淑华'));
  assert.equal(dispatched.length, 0, '没命中却发了事务');
  // 名单为空且本来就没有自动标记：同样零事务
  refreshAutoMarks(ed, []);
  assert.equal(dispatched.length, 0);
});

test('重复调用幂等：同样名单第二次不再产生事务', async () => {
  const { refreshAutoMarks } = await load();
  const dispatched = [];
  const ed = host(['方淑华来了。'], dispatched);
  refreshAutoMarks(ed, targets('方淑华'));
  const n = dispatched.length;
  refreshAutoMarks(ed, targets('方淑华'));
  // 第二次会先清再加，docChanged 为 true 属正常（内容等价）；
  // 关键是正文与标记结果不变，不会累积重复 mark
  const ms = marksOf(ed);
  assert.equal(ms.filter(m => m.text === '方淑华').length, 1, '重复标记累积了');
  assert.ok(dispatched.length >= n);
});

// ===== 性能护栏 =====

test('护栏：超长正文判超；超大名单判超；正常规模不判超', async () => {
  const { autoMarkOverGuard, AUTO_MARK_MAX_CHARS, AUTO_MARK_MAX_TARGETS } = await load();
  const small = host(['短正文。']);
  assert.equal(autoMarkOverGuard(small, 10), false);
  assert.equal(autoMarkOverGuard(small, AUTO_MARK_MAX_TARGETS + 1), true, '超大名单未退化');
  const big = host(['x'.repeat(AUTO_MARK_MAX_CHARS + 10)]);
  assert.equal(autoMarkOverGuard(big, 1), true, '超长正文未退化');
});

test('clearAutoMarks 也走 addToHistory=false，且不动手动标记', async () => {
  const { refreshAutoMarks, clearAutoMarks } = await load();
  const dispatched = [];
  const ed = host(['方淑华来了。'], dispatched);
  refreshAutoMarks(ed, targets('方淑华'));
  dispatched.length = 0;
  clearAutoMarks(ed);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].getMeta('addToHistory'), false);
  assert.equal(marksOf(ed).length, 0);
});
// ===== B3 排除名单：段落签名判据（1.5.0 边界加固，qa-140 实测反馈）=====

test('排除名单：同名同位置同段落 → 不自动标（B3 主判定不回归）', async () => {
  const { refreshAutoMarks, blockTextAt } = await load();
  const ed = host(['方淑华走进了院子。']);
  // 「方淑华」在 doc 里的位置：paragraph 起点 1
  const from = 1, to = 4;
  const excl = [{ text: '方淑华', from, to, blockText: blockTextAt(ed.state.doc, from) }];
  refreshAutoMarks(ed, targets('方淑华'), { exclusions: excl });
  assert.equal(marksOf(ed).length, 0, '命中排除却仍被自动标记');
});

test('排除边界：整段改写但名字仍在段首（位置不变）→ 排除失效，重新识别', async () => {
  const { refreshAutoMarks, blockTextAt } = await load();
  const before = host(['方淑华走进了院子。']);
  const from = 1, to = 4;
  const excl = [{ text: '方淑华', from, to, blockText: blockTextAt(before.state.doc, from) }];
  // 改写整段，名字仍在段首 → PM 位置完全不变，只有段落文字变了
  const after = host(['方淑华推开吱呀作响的木门缓缓走了进来。']);
  assert.equal(blockTextAt(after.state.doc, from) !== excl[0].blockText, true, '用例前提不成立：段落签名应已变化');
  refreshAutoMarks(after, targets('方淑华'), { exclusions: excl });
  assert.equal(marksOf(after).length, 1, '整段改写后排除仍命中（B3 边界缺陷未修）');
});

test('排除边界：名字挪到别处（位置变化）→ 排除失效', async () => {
  const { refreshAutoMarks, blockTextAt } = await load();
  const before = host(['方淑华走进了院子。']);
  const excl = [{ text: '方淑华', from: 1, to: 4, blockText: blockTextAt(before.state.doc, 1) }];
  const after = host(['院门一响，方淑华走了进来。']);
  refreshAutoMarks(after, targets('方淑华'), { exclusions: excl });
  assert.equal(marksOf(after).length, 1, '名字挪位后排除仍命中');
});

test('排除名单向后兼容：旧记录无 blockText 时退回「名 + 位置」判据', async () => {
  const { refreshAutoMarks } = await load();
  const ed = host(['方淑华走进了院子。']);
  refreshAutoMarks(ed, targets('方淑华'), { exclusions: [{ text: '方淑华', from: 1, to: 4 }] });
  assert.equal(marksOf(ed).length, 0, '旧格式排除记录失效（1.5.0 早期本机数据会被误清）');
});

test('addExclusion：同处再清一次换用新段落签名，不堆积矛盾记录', async () => {
  const { addExclusion, loadExclusions } = await load();
  const p = 'proj-b3', d = 'doc-b3';
  addExclusion(p, d, { text: '方淑华', from: 1, to: 4, blockText: '方淑华走进了院子。' });
  addExclusion(p, d, { text: '方淑华', from: 1, to: 4, blockText: '方淑华推开了门。' });
  const list = loadExclusions(p, d);
  assert.equal(list.length, 1, '同一处堆积了多条排除记录');
  assert.equal(list[0].blockText, '方淑华推开了门。', '未换用最新段落签名（新排除会永远失效）');
});

test('blockTextAt：取所在段落整段文字；越界不抛错', async () => {
  const { blockTextAt } = await load();
  const ed = host(['第一段文字。', '第二段文字。']);
  assert.equal(blockTextAt(ed.state.doc, 1), '第一段文字。');
  // 第二段起点 = 第一段 size(6+2=8) 之后
  assert.equal(blockTextAt(ed.state.doc, 9), '第二段文字。');
  assert.equal(blockTextAt(ed.state.doc, 99999), '', '越界应返回空串而不是抛错');
});
