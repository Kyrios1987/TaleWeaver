// 1.8.4：资料合并的 id 护栏单测（node:test）。
//
// 背景（P3 #5）：`saveMerged` 以前是「服务端最新 + 我这次改过的键」整份替换。
// 角色 / 设定这类**带 id 的列表**一旦整份替换，另一台机器刚新建的条目就被抹掉了——
// generation 乐观锁拦不住，因为冲突的是内容不是版本号。
//
// 但也不能无脑并集：我在这一侧删掉的条目同样「只存在于服务端」，并集会让删除永远失效。
// 所以用底稿 `base` 区分两件事，规则只有一条：**只并对方新增方向**。
//
// 运行：node --test tests/planning-merge-184.test.mjs
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const bundle = path.join(here, '.planning-merge.bundle.mjs');
execFileSync(process.execPath, [
  path.join(root, 'node_modules', 'esbuild', 'bin', 'esbuild'),
  path.join(root, 'src', 'api', 'planningKeys.ts'),
  '--bundle', '--format=esm', '--platform=node', `--outfile=${bundle}`,
], { cwd: root, stdio: 'pipe' });
after(() => fs.rmSync(bundle, { force: true }));

const { mergeById, mergeOwnedPatch } = await import(`file://${bundle}`);

const c = (id, bio = '') => ({ id, name: id, bio });

test('mergeById：对方新增的条目被保留', () => {
  const base = [c('a')];
  const mine = [c('a', '我改过')];
  const server = [c('a'), c('b')];          // b 是另一台机器刚建的
  const merged = mergeById(base, mine, server);
  assert.deepEqual(merged.map((x) => x.id), ['a', 'b']);
  assert.equal(merged[0].bio, '我改过', '同一个 id 以我这侧的版本为准');
});

test('mergeById：我删掉的条目不会被复活', () => {
  const base = [c('a'), c('b')];
  const mine = [c('a')];                     // 我删了 b
  const server = [c('a'), c('b')];
  const merged = mergeById(base, mine, server);
  assert.deepEqual(merged.map((x) => x.id), ['a'], 'b 在底稿里出现过 → 是我删的，不该并回来');
});

test('mergeById：既没底稿也没对方时，行为退化成「用我这侧」', () => {
  assert.deepEqual(mergeById(null, [c('a')], [c('a'), c('b')]).map((x) => x.id), ['a', 'b']);
  assert.deepEqual(mergeById([c('a')], [c('a')], []).map((x) => x.id), ['a']);
});

test('mergeOwnedPatch：只处理带 id 的列表键，其它键照旧整份替换', () => {
  const base = { characters: [c('a')], settings: [{ id: 's1' }], outline: { total: '旧' } };
  const patch = { characters: [c('a')], settings: [{ id: 's1' }], outline: { total: '新' } };
  const server = { characters: [c('a'), c('b')], settings: [{ id: 's1' }, { id: 's2' }], outline: { total: '别人的' } };
  const out = mergeOwnedPatch(base, patch, server);
  assert.deepEqual(out.characters.map((x) => x.id), ['a', 'b']);
  assert.deepEqual(out.settings.map((x) => x.id), ['s1', 's2']);
  assert.equal(out.outline.total, '新', 'outline 不是带 id 的列表，仍然整份替换（与 1.8.3 一致）');
});

test('mergeOwnedPatch：没有底稿时原样返回，行为与旧版逐字节一致', () => {
  const patch = { characters: [c('a')] };
  assert.equal(mergeOwnedPatch(null, patch, { characters: [c('a'), c('b')] }), patch);
});
