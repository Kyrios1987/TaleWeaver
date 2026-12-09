// 1.8.0 T02：导入层的纯逻辑单测（node:test）
//
// 只测**不碰网络 / 不碰磁盘**的那部分：`toMindNode` 与 `importNotices`。
// 这两块最容易「静默错」，且错了完全没有报错：
//   · `toMindNode` 少递归一层 → 画布上看着有节点，转换时只剩前两层（用户以为自己的图被吃了）；
//   · `importNotices` 漏一条 → 用户不知道「6 层以上被砍了 3 个节点」，还以为文件本身就那样。
//
// 运行：node --test tests/mindmap-import-180.test.mjs
// （先 esbuild 打包，照 tests/convert-apply.test.mjs 的既有做法，零新增依赖）
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const bundle = path.join(here, '.import.bundle.mjs');
const entry = path.join(here, '.import-entry.mjs');

before(() => {
  fs.writeFileSync(entry, `export * from '../src/mindmap/import.ts';\n`);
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

// ───────────────────────────── toMindNode ─────────────────────────────

test('toMindNode：单节点 → data.text + 空 children', async () => {
  const { toMindNode } = await load();
  const node = toMindNode({ text: '根', children: [] });
  assert.equal(node.data.text, '根');
  assert.deepEqual(node.children, []);
});

test('toMindNode：递归转换且保序（源文件顺序就是画布顺序）', async () => {
  const { toMindNode } = await load();
  const node = toMindNode({
    text: '第一卷',
    children: [
      { text: '第一章', children: [] },
      { text: '第二章', children: [{ text: '场景 A', children: [] }] },
      { text: '第三章', children: [] },
    ],
  });
  // 顺序必须是 一/二/三，不能因为用了 Map / 对象键而重排
  assert.deepEqual(
    node.children.map((c) => c.data.text),
    ['第一章', '第二章', '第三章'],
  );
  // 第三层也要在（少递归一层是最常见的写法错误）
  assert.equal(node.children[1].children[0].data.text, '场景 A');
});

test('toMindNode：不做文字截断 —— 截断与原文是 prepareImportedTree 的职责', async () => {
  const { toMindNode } = await load();
  const long = '雨'.repeat(40);
  const node = toMindNode({ text: long, children: [] });
  // 这里必须保留 40 字：若在转换阶段就截，prepareImportedTree 拿到的原文也只剩 20 字，
  // D-4 的「原文」就永远补不回来了。
  assert.equal(node.data.text.length, 40);
  assert.equal(node.data._fullText, undefined);
});

test('toMindNode：缺 children 字段时给空数组（不必到处判 undefined）', async () => {
  const { toMindNode } = await load();
  const node = toMindNode({ text: 'A' });
  assert.deepEqual(node.children, []);
});

test('toMindNode：不修改入参（后端返回值可能被别处复用）', async () => {
  const { toMindNode } = await load();
  const raw = { text: '根', children: [{ text: '子', children: [] }] };
  const snapshot = JSON.stringify(raw);
  const node = toMindNode(raw);
  node.children[0].data.text = '改掉了';
  assert.equal(JSON.stringify(raw), snapshot);
});

// ───────────────────────────── importNotices ─────────────────────────────

/** 造一个 importNotices 只需要字段的 outcome */
const outcome = ({ multiCanvas = 1, textsOver20 = 0, truncatedDepth = 0 } = {}, lenientXml = false) => ({
  item: { id: 'x', name: '书' },
  maps: [],
  stats: { multiCanvas, textsOver20, truncatedDepth },
  lenientXml,
  format: 'xmind',
});

test('importNotices：一切正常 → 空数组（不要为正常情况弹提示）', async () => {
  const { importNotices } = await load();
  assert.deepEqual(importNotices(outcome()), []);
});

test('importNotices：多画布 → 逐字「源文件有 N 个画布，本次只导入第一个」', async () => {
  const { importNotices } = await load();
  const notices = importNotices(outcome({ multiCanvas: 2 }));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /源文件有 2 个画布，本次只导入第一个/);
});

test('importNotices：单画布不提示（multiCanvas=1 是正常值，不是「1 个画布」的提示）', async () => {
  const { importNotices } = await load();
  assert.deepEqual(importNotices(outcome({ multiCanvas: 1 })), []);
});

test('importNotices：超长节点数来自后端，不能自己数（口径是 UTF-16 code unit）', async () => {
  const { importNotices } = await load();
  const notices = importNotices(outcome({ textsOver20: 11 }));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /有 11 个节点原文超过 20 字/);
  // 必须点明计数口径，否则 emoji 场景用户对不上数（验收第 ⑫ 条）
  assert.match(notices[0], /表情/);
  assert.match(notices[0], /已保留完整原文/);
});

test('importNotices：未转义的 & → 说明「已按原样读取」（别让用户以为我们改坏了他的文件）', async () => {
  const { importNotices } = await load();
  const notices = importNotices(outcome({}, true));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /未转义的 &/);
  assert.match(notices[0], /原样读取/);
});

test('importNotices：超深节点被折叠 → 必须告知具体个数', async () => {
  const { importNotices } = await load();
  const notices = importNotices(outcome({ truncatedDepth: 3 }));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /有 3 个超深节点未能读取/);
});

// ───────────────────────────── mergeConcurrentEdits ─────────────────────────────

/** 造一份脑图清单项（只写合并关心的字段） */
const mm = (id, name) => ({ id, name, layout: "logicalStructure", theme: "default", data: {}, createdAt: "", updatedAt: "" });

test('mergeConcurrentEdits：无并发改动时与 imported 完全一致', async () => {
  const { mergeConcurrentEdits } = await load();
  const imported = [mm('a', 'A'), mm('n', '导入图')];
  const merged = mergeConcurrentEdits(imported, imported, new Set(['a']));
  assert.deepEqual(merged.map((m) => m.id), ['a', 'n']);
});

test('mergeConcurrentEdits：老图被并发改过 → 用 pending 的新版本（不能回退成旧名字）', async () => {
  const { mergeConcurrentEdits } = await load();
  const imported = [mm('a', '旧名字'), mm('n', '导入图')];
  const pending = [mm('a', '新名字')];
  const merged = mergeConcurrentEdits(imported, pending, new Set(['a']));
  assert.equal(merged.find((m) => m.id === 'a').name, '新名字');
});

test('mergeConcurrentEdits：本次导入的图不受 pending 影响（只有 imported 那份带 source）', async () => {
  const { mergeConcurrentEdits } = await load();
  const imported = [{ ...mm('n', '导入图'), source: { name: '书', importedAt: 'T' } }];
  // pending 是一份「导入前」的清单，理论上不会有 n；即便有也不能盖掉 source
  const pending = [mm('n', '别的')];
  const merged = mergeConcurrentEdits(imported, pending, new Set());
  assert.deepEqual(merged[0].source, { name: '书', importedAt: 'T' });
});

test('mergeConcurrentEdits：并发期间新建的图必须保留（否则用户刚建的图凭空消失）', async () => {
  const { mergeConcurrentEdits } = await load();
  const imported = [mm('a', 'A')];
  const pending = [mm('a', 'A'), mm('fresh', '刚建的')];
  const merged = mergeConcurrentEdits(imported, pending, new Set(['a']));
  assert.deepEqual(merged.map((m) => m.id), ['a', 'fresh']);
});

test('mergeConcurrentEdits：并发期间删掉的图不能复活', async () => {
  const { mergeConcurrentEdits } = await load();
  const imported = [mm('a', 'A'), mm('b', 'B')];
  const pending = [mm('a', 'A')]; // 用户删了 b
  const merged = mergeConcurrentEdits(imported, pending, new Set(['a', 'b']));
  assert.deepEqual(merged.map((m) => m.id), ['a'], 'b 被删掉了，不能因为还在 imported 里就回来');
});

test('mergeConcurrentEdits：顺序 = imported 顺序，并发新建追加在后', async () => {
  const { mergeConcurrentEdits } = await load();
  const imported = [mm('a', 'A'), mm('b', 'B'), mm('n', '导入图')];
  const pending = [mm('fresh', '刚建的'), mm('b', 'B'), mm('a', 'A')];
  const merged = mergeConcurrentEdits(imported, pending, new Set(['a', 'b']));
  assert.deepEqual(merged.map((m) => m.id), ['a', 'b', 'n', 'fresh']);
});

test('mergeConcurrentEdits：不修改入参（调用方还要用 imported 落盘）', async () => {
  const { mergeConcurrentEdits } = await load();
  const imported = [mm('a', 'A')];
  const pending = [mm('a', 'B'), mm('fresh', 'F')];
  const before = JSON.stringify([imported, pending]);
  mergeConcurrentEdits(imported, pending, new Set(['a']));
  assert.equal(JSON.stringify([imported, pending]), before);
});