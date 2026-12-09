// 1.4.0 大纲导图闪烁修复：数据层稳定性单测（node:test）。
//
// 闪烁根因（#8）：
//   1. treeOf 对「没有树」的大纲每次现造兜底节点（新 id）→ OutlineGraph 的外部刷新 effect
//      每次 planning 更新都判「数据变了」→ setData → data_change → onChange → update → …回环；
//   2. OutlineGraph 用 JSON.stringify 直接比较「库内树 vs 外部树」，children/marks 的
//      undefined 与 [] 序列化差异永远判不等 → 同上回环。
// 本文件验证第 1 点的修复（treeOf 兜底缓存幂等）；第 2 点由 qa-outline-graph-140.mjs 实机覆盖。
//
// 运行：node --test tests/outline-stable.test.mjs（自动 esbuild 打包 outline.ts，用后即删）
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const bundle = path.join(here, '.outline.bundle.mjs');
execFileSync(process.execPath, [
  path.join(root, 'node_modules', 'esbuild', 'bin', 'esbuild'),
  path.join(root, 'src', 'outline.ts'),
  '--bundle', '--format=esm', '--platform=node', `--outfile=${bundle}`,
], { cwd: root, stdio: 'pipe' });
after(() => fs.rmSync(bundle, { force: true }));

const { treeOf, normalizeOutline, setOutlineTree } = await import(`file://${bundle}`);

test('treeOf：空大纲的兜底树按 key 缓存，重复调用引用稳定', () => {
  const outline = normalizeOutline({});
  const a = treeOf(outline, 'total', '');
  const b = treeOf(outline, 'total', '');
  assert.equal(a, b, '同 key 同正文两次调用应返回同一个数组引用');
  assert.equal(a[0].id, b[0].id, '兜底节点 id 不得每次新造');
});

test('treeOf：不同 key 各自缓存，互不串树', () => {
  const outline = normalizeOutline({});
  const t = treeOf(outline, 'total', '');
  const c = treeOf(outline, 'c:doc1', '');
  assert.notEqual(t[0].id, c[0].id);
  assert.equal(treeOf(outline, 'c:doc1', ''), c);
});

test('treeOf：正文变化时重新迁移（不吐陈旧缓存）', () => {
  // htmlToText 需要 DOM；这里用带标签的 HTML 会走 document —— Node 没有，
  // 改用纯文本正文（textToHtml 路径不需要 DOM 的部分是 treeFromHtml → htmlToText）。
  // htmlToText 对纯文本（无 <）仍会 createElement；给 Node 补一个最小 document stub。
  globalThis.document = {
    createElement: () => {
      const el = { innerHTML: '', textContent: '' };
      Object.defineProperty(el, 'innerHTML', {
        set(v) { this.textContent = String(v).replace(/<[^>]*>/g, '\n'); },
        get() { return ''; },
      });
      return el;
    },
  };
  try {
    const outline = normalizeOutline({});
    const first = treeOf(outline, 'c:doc2', '第一行');
    assert.equal(first[0].text, '第一行');
    const second = treeOf(outline, 'c:doc2', '第一行\n第二行');
    assert.equal(second.length, 2);
    assert.notEqual(second, first, '正文变了应重新迁移');
    assert.equal(treeOf(outline, 'c:doc2', '第一行\n第二行'), second, '新正文再次调用应稳定');
  } finally {
    delete globalThis.document;
  }
});

test('treeOf：已有树直接命中，不受缓存影响', () => {
  const stored = [{ id: 'n1', text: '甲', children: [], marks: [] }];
  const outline = normalizeOutline({ trees: { total: stored } });
  const hit = treeOf(outline, 'total', '');
  assert.equal(hit[0].id, 'n1');
  assert.equal(treeOf(outline, 'total', ''), hit, 'sanitize 后的树引用也应稳定');
});

test('setOutlineTree 落库后 treeOf 命中持久树（兜底只存在于首次 commit 前）', () => {
  const outline = normalizeOutline({});
  const fallback = treeOf(outline, 'total', '');
  const next = setOutlineTree(outline, 'total', fallback);
  const persisted = treeOf(next, 'total', next.total);
  assert.equal(persisted[0].id, fallback[0].id, 'commit 后 id 不变，导图不会因换 id 而重绘');
});
