// #13 的前端半边：`purge` 后灵感条的 `anchor.document_id` 指向已删章，面板必须不崩、条目不消失。
//
// 为什么这样测而不是起 UI：
//   项目没有 vitest / jsdom（package.json 里零测试库），起 React 树要新增依赖。
//   而 #13 真正怕的失败只有两种，都在**纯函数**里：
//     ① `titleOf` 对不存在的 document_id 抛错（比如 `chapters.find(...).title` 少了 `?.`）
//     ② 悬空锚点渲染出一个空的「锚定：」标签
//   这两条由源码里的 `titleOf` 与渲染守卫 `{anchored && ...}` 决定，与 React 无关。
//
// 假绿条件（本轮纪律：每条判据都要写它在什么情况下会给出假绿）：
//   - 若本文件**抄一份** titleOf 来测，源码改成会崩的写法时本测试仍绿 → 所以必须**从源码抽**。
//   - 若只断言「不抛错」而不断言「空锚点不渲染标签」，则「anchorBadge 恒渲染」这种回归会绿。
//   - 若断言 `titleOf` 返回 `""` 但不检查 `anchored &&`，则「渲染空 span」会绿。
//   本文件同时抽这两处并分别断言。
//
// 运行：node --test tests/s11-round3/q13_inspiration_dangling.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const SRC = readFileSync(join(ROOT, 'src', 'components', 'panels.tsx'), 'utf8');

/** 从源码抽出 `const titleOf = (id) => ...` 的**箭头右侧表达式**，求值成真函数。
 *
 *  只取 `=>` 右边，是因为左边带 TS 类型注解（`(id?: string | null)`），
 *  直接扔给 `new Function` 会 `Unexpected token ':'`。
 *  这也顺带保证了「抽的是表达式而不是整行」——整行里混着类型注解时求值必然失败，
 *  失败会当场炸在这里，不会静默退化成恒真。
 */
function extractTitleOf() {
  const line = SRC.split('\n').find((l) => l.includes('const titleOf = (id?'));
  assert.ok(line, 'panels.tsx 里找不到 titleOf —— 实现改名了？本测试已失效，必须先修测试');
  // 参数：`(id?: string | null)` → `id`。去类型注解只留标识符。
  const param = line.match(/const\s+titleOf\s*=\s*\(\s*([A-Za-z_$][\w$]*)/);
  assert.ok(param, 'titleOf 的参数形式变了 —— 本抽取方式已失效，必须先修测试');
  const arrowAt = line.indexOf('=>');
  assert.ok(arrowAt > 0, 'titleOf 不再是单行箭头函数 —— 本抽取方式已失效，必须先修测试');
  const body = line.slice(arrowAt + 2).trim().replace(/;$/, '');
  assert.ok(body.length > 0, 'titleOf 的箭头体是空的');
  // 参数名必须出现在箭头体里，否则抽错了东西（比如抽到别的同名变量）
  assert.ok(body.includes(param[1]), `箭头体里没有参数 ${param[1]}，抽取结果可疑`);
  // eslint-disable-next-line no-new-func
  return new Function('chapters', `return (${param[1]}) => (${body});`);
}

/** 抽出渲染守卫，确认是「有值才渲染」而不是无条件渲染。 */
function anchorRenderGuard() {
  const m = SRC.match(/\{(anchored)\s*&&\s*<span className="insp-anchor"/);
  return m ? m[0] : null;
}

const chapters = [
  { id: 'd-alive', title: '活着的章' },
  { id: 'd-renamed', title: '改过名的章' },
];

test('#13 · 悬空 document_id 不抛错，且返回空串（不给用户看假标题）', () => {
  const make = extractTitleOf();
  const titleOf = make(chapters);
  // purge 之后，灵感锚点仍指向已经被删掉的章
  assert.equal(titleOf('d-purged'), '', '已删章必须返回空串（不是 undefined、不是 "(已删除)"）');
  // 边界：null / undefined / 空串 三种「没锚定」形态都不能崩
  assert.equal(titleOf(undefined), '');
  assert.equal(titleOf(null), '');
  assert.equal(titleOf(''), '');
  // 正例：活着的章仍能取到标题（证明不是「永远返回空串」这种假通过）
  assert.equal(titleOf('d-alive'), '活着的章');
});

test('#13 · 空锚点不渲染「锚定：」标签（否则每条灵感后面挂一个空标签）', () => {
  const guard = anchorRenderGuard();
  assert.ok(guard, '渲染处必须是 `{anchored && <span className="insp-anchor"` —— 无条件渲染会让悬空锚点显示空标签');
  // 用抽出来的 titleOf 复算 anchored，确认悬空时它是假值
  const titleOf = extractTitleOf()(chapters);
  assert.equal(Boolean(titleOf('d-purged')), false, '悬空锚点算出的 anchored 必须是假值，守卫才拦得住');
});

test('#13 · 条目本身不因锚点悬空而消失（列表 key 与渲染不依赖 titleOf）', () => {
  // 灵感条目的渲染不读章节；`insp-item` 的 className 只由 pinned 决定。
  // 若哪天有人把条目写成 `items.filter(i => titleOf(i.anchor.document_id))`，
  // purge 一次用户的灵感就全消失了 —— 这里钉住「过滤条件里没有 titleOf 决定存在性」。
  const filterUsesTitleOf = /const\s+\w+\s*=\s*[^;]*\.filter\([^)]*titleOf\(/.test(SRC);
  assert.equal(filterUsesTitleOf, false,
    '有 filter 用 titleOf 决定条目是否存在 —— 锚点悬空时会把用户灵感藏掉');
  assert.ok(SRC.includes('insp-item'), '找不到 insp-item 渲染点，实现可能已重构，先修本测试');
});