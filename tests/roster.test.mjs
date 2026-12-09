// 1.4.0 角色/设定数据层（roster.ts）纯函数单测（node:test）。
//
// 运行方式：先 esbuild 打包 roster.ts（它 import 的 marks.ts 带 @tiptap 运行时依赖，
// Node 的 type stripping 不解析无扩展名 import），再 import 产物跑测试：
//   npx esbuild src/roster.ts --bundle --format=esm --platform=node --outfile=tests/.roster.bundle.mjs
//   node --test tests/roster.test.mjs
// 本文件会自动完成打包（esbuild 是 vite 的既有依赖，零新增），产物用后即删。
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const bundle = path.join(here, '.roster.bundle.mjs');
execFileSync(process.execPath, [
  path.join(root, 'node_modules', 'esbuild', 'bin', 'esbuild'),
  path.join(root, 'src', 'roster.ts'),
  '--bundle', '--format=esm', '--platform=node', `--outfile=${bundle}`,
], { cwd: root, stdio: 'pipe' });
after(() => fs.rmSync(bundle, { force: true }));

const {
  UNCLASSIFIED_ID, isUnclassified, effectiveCategoryId, findParentId,
  moveCharacter, moveSettingRoot, reorderChild, setSettingCategoryDeep,
  withCategories, castSettings, flattenSettings, mentionsOf,
} = await import(`file://${bundle}`);

const cats = [{ id: 'a' }, { id: 'b' }];
const ch = (id, categoryId) => ({ id, name: id, categoryId, aliases: [] });
const st = (id, categoryId, children) => ({ id, name: id, categoryId, children });

// ===== 未分类语义 =====

test('UNCLASSIFIED_ID 只是 UI key', () => {
  assert.equal(UNCLASSIFIED_ID, '__unclassified__');
});

test('isUnclassified：空值 / 悬空 id 为真，有效分类为假', () => {
  assert.equal(isUnclassified(undefined, cats), true);
  assert.equal(isUnclassified('gone', cats), true);
  assert.equal(isUnclassified('a', cats), false);
});

test('effectiveCategoryId：子设定恒等于根；悬空根分类视为未分类', () => {
  const roots = [st('r', 'a', [st('c1', undefined, [st('c2', 'b')])]), st('loose', 'gone')];
  const setCats = [{ id: 'a' }, { id: 'b' }];
  assert.equal(effectiveCategoryId(roots[0].children[0], roots, setCats), 'a');
  assert.equal(effectiveCategoryId(roots[0].children[0].children[0], roots, setCats), 'a');
  assert.equal(effectiveCategoryId(roots[0], roots, setCats), 'a');
  assert.equal(effectiveCategoryId(roots[1], roots, setCats), undefined);
});

test('findParentId：根返回 null，后代返回直接父 id', () => {
  const roots = [st('r', 'a', [st('c1', 'a', [st('c2', 'a')])])];
  assert.equal(findParentId(roots, 'r'), null);
  assert.equal(findParentId(roots, 'c1'), 'r');
  assert.equal(findParentId(roots, 'c2'), 'c1');
});

// ===== 读时兼容（withCategories）=====

test('字面「未分类」实体收编：成员置空、实体删除，其余分类不动（R1）', () => {
  const p = {
    characterCategories: [{ id: 'u', name: '未分类', color: '#123456', highlight: true }, { id: 'a', name: '主角', color: '#234567', highlight: true }],
    characters: [ch('c1', 'u'), ch('c2', 'a'), ch('c3', undefined)],
    settingCategories: [{ id: 'su', name: ' 未分类 ', highlight: true }, { id: 'sa', name: '道具', highlight: true }],
    settings: [st('s1', 'su'), st('s2', 'sa')],
  };
  const out = withCategories(p);
  assert.deepEqual(out.characterCategories.map(c => c.id), ['a']);
  assert.deepEqual(out.settingCategories.map(c => c.id), ['sa']);
  assert.equal(out.characters.find(c => c.id === 'c1').categoryId, undefined);
  assert.equal(out.characters.find(c => c.id === 'c2').categoryId, 'a');
  assert.equal(out.settings.find(s => s.id === 's1').categoryId, undefined);
});

test('用户自建的其他分类不受收编影响；无字面未分类时原样返回', () => {
  const p = {
    characterCategories: [{ id: 'a', name: '未分类整理', color: '#111111', highlight: true }],
    characters: [ch('c1', 'a')],
  };
  const out = withCategories(p);
  assert.deepEqual(out.characterCategories.map(c => c.name), ['未分类整理']);
  assert.equal(out.characters[0].categoryId, 'a');
});

test('子设定分类读时归一：后代 categoryId 全部改写为根的分类（含根为空）', () => {
  const p = {
    settingCategories: [{ id: 'a', name: '道具', highlight: true }],
    settings: [
      st('r1', 'a', [st('c1', undefined, [st('c2', 'zzz')])]),
      st('r2', undefined, [st('c3', 'a')]),
    ],
  };
  const out = withCategories(p);
  assert.equal(out.settings[0].children[0].categoryId, 'a');
  assert.equal(out.settings[0].children[0].children[0].categoryId, 'a');
  assert.equal(out.settings[1].children[0].categoryId, undefined);
});

test('旧数据迁移：角色不再造「未分类」实体；设定按旧 category 名建实体、无名落空值', () => {
  const p = {
    characters: [ch('c1', undefined)],
    settings: [{ id: 's1', name: 's1', category: '世界观' }, { id: 's2', name: 's2' }],
  };
  const out = withCategories(p);
  assert.equal(out.characterCategories, undefined);
  assert.equal(out.characters[0].categoryId, undefined);
  assert.deepEqual(out.settingCategories.map(c => c.name), ['世界观']);
  assert.equal(out.settings[0].categoryId, out.settingCategories[0].id);
  assert.equal(out.settings[1].categoryId, undefined);
});

// ===== 拖拽移动 =====

test('moveCharacter：同分类排序 = 插到目标之前，分类不变', () => {
  const list = [ch('x', 'a'), ch('y', 'a'), ch('z', 'a')];
  const out = moveCharacter(list, 'z', 'a', 'x');
  assert.deepEqual(out.map(c => c.id), ['z', 'x', 'y']);
  assert.ok(out.every(c => c.categoryId === 'a'));
});

test('moveCharacter：跨分类 = 改 categoryId + 插到目标之前', () => {
  const list = [ch('x', 'a'), ch('y', 'b'), ch('z', 'b')];
  const out = moveCharacter(list, 'x', 'b', 'z');
  assert.deepEqual(out.map(c => c.id), ['y', 'x', 'z']);
  assert.equal(out.find(c => c.id === 'x').categoryId, 'b');
});

test('moveCharacter：拖组头（beforeId=null）= 追加到该类最后一个成员之后', () => {
  const list = [ch('x', 'a'), ch('y', 'b'), ch('z', 'b'), ch('w', 'a')];
  const out = moveCharacter(list, 'x', 'b', null);
  assert.deepEqual(out.map(c => c.id), ['y', 'z', 'x', 'w']);
  assert.equal(out.find(c => c.id === 'x').categoryId, 'b');
});

test('moveCharacter：移入未分类 = categoryId 置 undefined；空组落数组尾', () => {
  const list = [ch('x', 'a'), ch('y', 'a')];
  const out = moveCharacter(list, 'x', undefined, null);
  assert.equal(out.find(c => c.id === 'x').categoryId, undefined);
  assert.deepEqual(out.map(c => c.id), ['y', 'x']);
});

test('moveSettingRoot：整棵子树随走，后代分类递归同步', () => {
  const roots = [st('r1', 'a', [st('c1', 'a', [st('c2', 'a')])]), st('r2', 'b')];
  const out = moveSettingRoot(roots, 'r1', 'b', null);
  assert.deepEqual(out.map(s => s.id), ['r2', 'r1']);
  const moved = out.find(s => s.id === 'r1');
  assert.equal(moved.categoryId, 'b');
  assert.equal(moved.children[0].categoryId, 'b');
  assert.equal(moved.children[0].children[0].categoryId, 'b');
});

test('moveSettingRoot：插到目标根之前；移入未分类置空', () => {
  const roots = [st('r1', 'a'), st('r2', 'b'), st('r3', 'b')];
  const out = moveSettingRoot(roots, 'r1', 'b', 'r3');
  assert.deepEqual(out.map(s => s.id), ['r2', 'r1', 'r3']);
  const loose = moveSettingRoot(out, 'r1', undefined, null);
  assert.equal(loose.find(s => s.id === 'r1').categoryId, undefined);
});

test('reorderChild：仅重排父 children，不动其他节点与分类', () => {
  const roots = [st('r', 'a', [st('c1', 'a'), st('c2', 'a'), st('c3', 'a')])];
  const out = reorderChild(roots, 'r', 'c3', 'c1');
  assert.deepEqual(out[0].children.map(c => c.id), ['c3', 'c1', 'c2']);
  assert.equal(out[0].categoryId, 'a');
  const tail = reorderChild(out, 'r', 'c3', null);
  assert.deepEqual(tail[0].children.map(c => c.id), ['c1', 'c2', 'c3']);
});

test('setSettingCategoryDeep：自身与全部后代同改', () => {
  const out = setSettingCategoryDeep(st('r', 'a', [st('c', 'a', [st('g', 'a')])]), undefined);
  assert.equal(out.categoryId, undefined);
  assert.equal(out.children[0].categoryId, undefined);
  assert.equal(out.children[0].children[0].categoryId, undefined);
});

// ===== 展平 / autoMark 随根 =====

test('flattenSettings：后代 categoryId 下传为根的值（修死参数）', () => {
  const flat = flattenSettings([st('r', 'a', [st('c', undefined)])]);
  assert.equal(flat[1].categoryId, 'a');
});

test('castSettings：子设定 autoMark 随根分类的高亮开关（关根则子不自动描边）', () => {
  const p = {
    settingCategories: [{ id: 'a', name: '道具', highlight: false }],
    settings: [st('r', 'a', [st('c', 'a')])],
  };
  const cast = castSettings(p);
  assert.equal(cast[0].autoMark, false);
  assert.equal(cast[1].autoMark, false);
});

// ===== 提及反查对 synthetic 零改动兼容 =====

test('mentionsOf：synthetic 条目与真实标记同构反查，按章聚合去重', () => {
  const markers = [
    { type: 'setting', refId: 's1', text: '玄铁令', count: 3, synthetic: true, documentId: 'd1', documentTitle: '第一章' },
    { type: 'setting', refId: 's1', text: '玄铁令', count: 3, documentId: 'd1', documentTitle: '第一章' },
    { type: 'character', refId: 'c1', text: '李昂', count: 2, synthetic: true, documentId: 'd2', documentTitle: '第二章' },
  ];
  const m = mentionsOf(markers, 'setting', 's1');
  assert.deepEqual(m, [{ documentId: 'd1', documentTitle: '第一章', count: 3 }]);
  assert.equal(mentionsOf(markers, 'character', 'c1')[0].count, 2);
  assert.deepEqual(mentionsOf(markers, 'setting', 'nope'), []);
});
