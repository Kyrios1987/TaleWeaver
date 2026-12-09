// 1.5.0 T01：剧本条目 marks 升级为 {type, attrs} 的数据层单测（node:test）。
//
// 覆盖架构师 §2.1 的兼容矩阵与「唯一归一入口」约定：
//   · 旧字符串 marks / 旧对象 marks 读入不丢字不丢 B/I/U
//   · 六类语义标记的 attrs 白名单与空值裁剪
//   · 同 run 内同 type 去重、输出顺序稳定（runsKey 判等稳定，防逐键 setContent）
//   · 写侧与小说 run 完全同构（后端 markers() 零改动即可读）
//   · 畸形节点（content 是字符串 / null）不抛穿
//
// 运行：node --test tests/scriptcard.test.mjs
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const bundle = path.join(here, '.scriptcard.bundle.mjs');

let mod;
before(() => {
  execFileSync(process.execPath, [
    path.join(root, 'node_modules', 'esbuild', 'bin', 'esbuild'),
    path.join(here, '.scriptcard-entry.mjs'),
    '--bundle', '--format=esm', '--platform=node', `--outfile=${bundle}`,
  ], { cwd: root, stdio: 'pipe' });
});
after(() => fs.rmSync(bundle, { force: true }));

const load = async () => {
  if (!mod) mod = await import(`file://${bundle}`);
  return mod;
};

/** 造一份后端剧本文档：meta + 若干条目 */
function scriptDoc(id, items) {
  return {
    schema_version: 1,
    document_id: id,
    nodes: [
      { id: 'meta', type: 'script_meta', attrs: { location: '客厅' }, content: [] },
      ...items.map((it, i) => ({ id: it.id ?? `i${i + 1}`, type: 'script_item', attrs: { kind: it.kind ?? 'action', who: it.who ?? '' }, content: it.content })),
    ],
  };
}

// ===== normalizeMarks：唯一归一入口 =====

test('旧字符串 marks 归一为对象；未知类型丢弃', async () => {
  const { normalizeMarks } = await load();
  assert.deepEqual(normalizeMarks(['bold', 'italic']), [{ type: 'bold' }, { type: 'italic' }]);
  assert.deepEqual(normalizeMarks(['bold', 'strike', 'nope']), [{ type: 'bold' }]);
  assert.deepEqual(normalizeMarks(null), []);
  assert.deepEqual(normalizeMarks('bold'), []);
});

test('六类语义标记的 attrs 按白名单过滤，内部属性不落库', async () => {
  const { normalizeMarks } = await load();
  const out = normalizeMarks([
    { type: 'character', attrs: { label: '林晚', refId: 'c1', color: '#E0567C', format: 'underline', __internal: 'x' } },
    { type: 'highlight', attrs: { key: 'yellow', bogus: 1 } },
    { type: 'foreshadow', attrs: { id: 'f1', resolved: true, recovery: true, junk: 2 } },
    { type: 'comment', attrs: { text: '这里要改' } },
    { type: 'status', attrs: { text: '待定' } },
    { type: 'setting', attrs: { label: '玄铁剑', refId: 's1' } },
  ]);
  const byType = Object.fromEntries(out.map(m => [m.type, m.attrs ?? {}]));
  assert.deepEqual(byType.character, { color: '#E0567C', format: 'underline', label: '林晚', refId: 'c1' });
  assert.deepEqual(byType.highlight, { key: 'yellow' });
  assert.deepEqual(byType.foreshadow, { id: 'f1', recovery: true, resolved: true });
  assert.deepEqual(byType.comment, { text: '这里要改' });
  assert.deepEqual(byType.status, { text: '待定' });
  assert.deepEqual(byType.setting, { label: '玄铁剑', refId: 's1' });
});

test('空值裁剪：等于默认值的键不写回，resolved/recovery=true 必须保留', async () => {
  const { normalizeMarks } = await load();
  const out = normalizeMarks([
    { type: 'foreshadow', attrs: { id: 'f1', resolved: false, recovery: false, recoveredDoc: '', recoveredText: null } },
    { type: 'character', attrs: { label: '林晚', refId: '', format: '' } },
    { type: 'bold', attrs: { whatever: 1 } },
  ]);
  assert.deepEqual(out.find(m => m.type === 'foreshadow'), { type: 'foreshadow', attrs: { id: 'f1' } });
  assert.deepEqual(out.find(m => m.type === 'character'), { type: 'character', attrs: { label: '林晚' } });
  assert.deepEqual(out.find(m => m.type === 'bold'), { type: 'bold' }, '基础格式不该带 attrs');
});

test('同 run 内同 type 去重（后者覆盖），输出顺序稳定', async () => {
  const { normalizeMarks } = await load();
  const a = normalizeMarks([
    { type: 'highlight', attrs: { key: 'red' } },
    { type: 'bold' },
    { type: 'highlight', attrs: { key: 'blue' } },
  ]);
  assert.deepEqual(a, [{ type: 'bold' }, { type: 'highlight', attrs: { key: 'blue' } }]);
  // 输入顺序不同、attrs 键序不同 → 归一结果必须逐字节相同（runsKey 判等的前提）
  const b = normalizeMarks([
    { type: 'highlight', attrs: { key: 'blue' } },
    { type: 'bold' },
  ]);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test('runsKey：键序不同但语义相同的 runs 判等相等', async () => {
  const { runsKey } = await load();
  const a = [{ text: '林晚', marks: [{ type: 'character', attrs: { refId: 'c1', label: '林晚' } }] }];
  const b = [{ text: '林晚', marks: [{ type: 'character', attrs: { label: '林晚', refId: 'c1' } }] }];
  assert.equal(runsKey(a), runsKey(b));
  const c = [{ text: '林晚', marks: [{ type: 'character', attrs: { label: '林晚', refId: 'c2' } }] }];
  assert.notEqual(runsKey(a), runsKey(c), 'refId 变了却判等相等，会漏保存');
});

// ===== 读侧兼容矩阵 =====

test('1.4.0 旧剧本（对象 marks，只有 B/I/U）读入不丢字不丢格式', async () => {
  const { readScriptCard, cardText } = await load();
  const doc = scriptDoc('d1', [
    { kind: 'dialogue', who: '林晚', content: [{ text: '你终于', marks: [{ type: 'bold' }] }, { text: '回来了。', marks: [{ type: 'italic' }] }] },
  ]);
  const card = readScriptCard(doc, 'film');
  assert.equal(card.items.length, 1);
  assert.equal(card.items[0].text, '你终于回来了。');
  assert.deepEqual(card.items[0].runs, [
    { text: '你终于', marks: [{ type: 'bold' }] },
    { text: '回来了。', marks: [{ type: 'italic' }] },
  ]);
  assert.equal(cardText(card), '林晚：你终于回来了。');
});

test('更早期字符串 marks 读入归一；再次保存写成对象格式', async () => {
  const { readScriptCard, writeScriptCard } = await load();
  const doc = scriptDoc('d1', [{ content: [{ text: '老稿', marks: ['bold'] }] }]);
  const card = readScriptCard(doc, 'short');
  assert.deepEqual(card.items[0].runs, [{ text: '老稿', marks: [{ type: 'bold' }] }]);
  const back = writeScriptCard('d1', card);
  assert.deepEqual(back.nodes[1].content, [{ text: '老稿', marks: [{ type: 'bold' }] }]);
});

test('六类 mark 的后端 JSON 能读入 → 写回，attrs 一个不丢', async () => {
  const { readScriptCard, writeScriptCard } = await load();
  const runs = [
    { text: '你终于回来了。', marks: [{ type: 'highlight', attrs: { key: 'yellow' } }, { type: 'foreshadow', attrs: { id: 'f1' } }] },
    { text: '林晚', marks: [{ type: 'character', attrs: { label: '林晚', refId: 'c1', color: '#E0567C', format: 'underline' } }] },
    { text: '玄铁剑', marks: [{ type: 'setting', attrs: { label: '玄铁剑', refId: 's1' } }] },
    { text: '这里要改', marks: [{ type: 'comment', attrs: { text: '这里要改' } }] },
    { text: '待定', marks: [{ type: 'status', attrs: { text: '待定' } }] },
  ];
  const card = readScriptCard(scriptDoc('d1', [{ content: runs }]), 'film');
  const back = writeScriptCard('d1', card);
  const stored = back.nodes[1].content;
  assert.equal(stored.length, runs.length);
  for (let i = 0; i < runs.length; i++) {
    assert.equal(stored[i].text, runs[i].text);
    const got = Object.fromEntries(stored[i].marks.map(m => [m.type, m.attrs ?? {}]));
    const want = Object.fromEntries(runs[i].marks.map(m => [m.type, m.attrs ?? {}]));
    assert.deepEqual(got, want, `第 ${i} 段 attrs 丢失`);
  }
});

test('未知 type 丢弃但保留文字（不新增数据损失）', async () => {
  const { readScriptCard } = await load();
  const card = readScriptCard(scriptDoc('d1', [{ content: [{ text: '未来标记', marks: [{ type: 'telepathy', attrs: { x: 1 } }] }] }]), 'film');
  assert.deepEqual(card.items[0].runs, [{ text: '未来标记' }]);
  assert.equal(card.items[0].text, '未来标记');
});

test('畸形节点（content 是字符串 / null / 非对象项）不抛穿', async () => {
  const { readScriptCard } = await load();
  const doc = {
    schema_version: 1, document_id: 'd1',
    nodes: [
      { id: 'meta', type: 'script_meta', attrs: {}, content: [] },
      { id: 'i1', type: 'script_item', attrs: { kind: 'action' }, content: '畸形字符串' },
      { id: 'i2', type: 'script_item', attrs: { kind: 'action' }, content: null },
      { id: 'i3', type: 'script_item', attrs: { kind: 'action' }, content: [null, 3, { text: '正常' }] },
      'not-a-node',
    ],
  };
  const card = readScriptCard(doc, 'film');
  assert.equal(card.items.length, 3);
  assert.deepEqual(card.items[0].runs, [{ text: '' }]);
  assert.deepEqual(card.items[2].runs, [{ text: '正常' }]);
});

test('无 marks 的 run 不写 marks 字段；空条目保底一个空 run', async () => {
  const { readScriptCard, writeScriptCard } = await load();
  const card = readScriptCard(scriptDoc('d1', [{ content: [{ text: '素文本' }] }, { content: [] }]), 'film');
  const back = writeScriptCard('d1', card);
  assert.deepEqual(back.nodes[1].content, [{ text: '素文本' }]);
  assert.deepEqual(back.nodes[2].content, [{ text: '' }]);
});

test('非法条目类型回落 action；schema_version 保持 1', async () => {
  const { readScriptCard, writeScriptCard } = await load();
  const card = readScriptCard(scriptDoc('d1', [{ kind: 'telepathy', content: [{ text: 'x' }] }]), 'film');
  assert.equal(card.items[0].kind, 'action');
  assert.equal(writeScriptCard('d1', card).schema_version, 1);
});

test('castList 只汇总「人物」字段，不因正文自动高亮而变', async () => {
  const { readScriptCard, castList } = await load();
  const card = readScriptCard(scriptDoc('d1', [
    { kind: 'dialogue', who: '林晚', content: [{ text: '阿福来了', marks: [{ type: 'character', attrs: { label: '阿福', refId: 'c2' } }] }] },
    { kind: 'dialogue', who: '林晚', content: [{ text: '再说一句' }] },
    { kind: 'action', who: '', content: [{ text: '阿福推门' }] },
  ]), 'film');
  assert.deepEqual(castList(card), ['林晚']);
});