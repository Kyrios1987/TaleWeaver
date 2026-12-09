// 验证 `mindmapError`（脑图窗专用剥壳函数）的行为。
//
// ## 为什么单独一个文件
//
// `errText` 在 `src/errors.ts` 里，可以直接打包测。但 `mindmapError` 定义在
// `src/views/MindMapWindow.tsx` 里 —— 那个文件 import 了 `simple-mind-map` 和一堆
// 浏览器插件，在 node 里跑起来会炸。
//
// 而"把函数抄一份进测试"是我这次已经批评过的反模式：抄的那一刻两者相等，之后就不是了。
// 所以这里**直接从源文件里抽出函数体求值** —— 测的是生产代码本身。源码改了函数名或
// 正则，这个脚本立刻报错，而不是继续对着一个过期的副本点头。
//
// ## 测什么
//
// 1. `invalid` 码：剥掉「输入无效：」+「（invalid）」
// 2. **非 `invalid` 码：原样返回**（这条最关键 —— 证明剥壳不误伤。）
//    尤其 `not_found`：「找不到要导入的脑图文件（not_found）」套前缀是通顺的，
//    不该被剥；若正则写宽了（比如 `/^输入无效：|（.*）$/`），`not_found` 会被误剥。
// 3. 纯字符串 / null / Error 实例：与 `errText` 一致，不因多一层而崩
//
// 用法：node --test tests/verify-mindmap-error-180.mjs
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

// ---- 1) 真实 errText（打包 src/errors.ts，与 errors.test.mjs 同法）----
const bundle = path.join(here, '.mindmap-error.bundle.mjs');
execFileSync(process.execPath, [
  path.join(root, 'node_modules', 'esbuild', 'bin', 'esbuild'),
  path.join(root, 'src', 'errors.ts'),
  '--bundle', '--format=esm', '--platform=node',
  `--outfile=${bundle}`,
], { stdio: 'pipe' });
const { errText } = await import(pathToFileURL(bundle).href);
after(() => { try { fs.unlinkSync(bundle); } catch { /* 已删 */ } });

// ---- 2) 从源文件抽取 mindmapError 的真实实现 ----
const source = fs.readFileSync(
  path.join(root, 'src', 'views', 'MindMapWindow.tsx'), 'utf8');

// 抓 `function mindmapError(e: unknown): string { ... }` 整块（含函数体）
const match = source.match(/function mindmapError\(e: unknown\): string \{[\s\S]*?\n\}/);
assert.ok(match, '在 MindMapWindow.tsx 里找不到 mindmapError —— 函数被改名或删了？');

// 去掉 TS 类型标注，让 eval 能跑
const body = match[0].replace(/\(e: unknown\): string/, '(e)');
// eslint-disable-next-line no-new-func
const mindmapError = new Function('errText', `${body}; return mindmapError;`)(errText);

// 前置自检：确认真的抽到了实现，不是空壳
assert.equal(typeof mindmapError, 'function');
assert.equal(mindmapError({ code: 'invalid', message: '输入无效：X' }), 'X',
  '抽出来的函数没在剥壳，说明抽取或实现有问题');

// ---- 3) `invalid` 码：必须剥 ----
test('invalid：剥掉「输入无效：」前缀与「（invalid）」后缀', () => {
  const real = {
    code: 'invalid',
    message: '输入无效：无法解析该文件，可能已损坏或不是有效的 XMind / FreeMind / OPML 文件',
  };
  assert.equal(mindmapError(real),
    '无法解析该文件，可能已损坏或不是有效的 XMind / FreeMind / OPML 文件');
});

test('invalid：剥完没有残留外壳，且文案与 PRD 7.1.1 逐字一致', () => {
  const shown = mindmapError({
    code: 'invalid',
    message: '输入无效：无法解析该文件，可能已损坏或不是有效的 XMind / FreeMind / OPML 文件',
  });
  assert.ok(!shown.startsWith('输入无效：'), shown);
  assert.ok(!shown.includes('（invalid）'), shown);
  // PRD 1.8.0-脑图导入与转化.md 7.1.1 逐字
  assert.equal(shown, '无法解析该文件，可能已损坏或不是有效的 XMind / FreeMind / OPML 文件');
});

test('invalid：其余四条脑图文案也一并剥壳', () => {
  const cases = [
    ['输入无效：这个文件是空文件', '这个文件是空文件'],
    ['输入无效：脑图文件超过 64 MB 上限', '脑图文件超过 64 MB 上限'],
    ['输入无效：这个脑图节点太多，超过 2 万个上限', '这个脑图节点太多，超过 2 万个上限'],
    ['输入无效：这个脑图里没有可导入的内容', '这个脑图里没有可导入的内容'],
  ];
  for (const [message, expected] of cases) {
    assert.equal(mindmapError({ code: 'invalid', message }), expected, message);
  }
});

// ---- 4) 非 invalid 码：必须原样返回（最关键的一组）----
test('not_found：原样返回，不被误剥', () => {
  const real = { code: 'not_found', message: '找不到要导入的脑图文件' };
  assert.equal(mindmapError(real), '找不到要导入的脑图文件（not_found）');
});

test('storage / conflict / corrupt 等都原样返回', () => {
  for (const code of ['storage', 'conflict', 'corrupt', 'ai', 'library', 'unsupported_format']) {
    const shown = mindmapError({ code, message: 'X' });
    assert.equal(shown, `X（${code}）`, `${code} 被误剥了：${shown}`);
  }
});

test('无 code 但文案以「输入无效：」开头时，也剥（按形状剥，不按 code 判）', () => {
  // 这条我最初断言成「不该剥」，跑出来才发现是我想错了。
  //
  // 为什么不按 code 判、而是按形状剥：
  //   ① `（invalid）$` 这个后缀本身就已经把「有 code 且为 invalid」筛出来了 ——
  //      code 不是 invalid 时 `errText` 拼的是 `（not_found）`，正则匹配不上。
  //      所以后缀这半段天然完成了 code 过滤，前缀这半段不需要再判一次。
  //   ② 剥壳要消除的是「前缀重复」这个**文字现象**，不是「某个 code」。
  //      只要文案里真的出现了 `输入无效：` 开头，不论来源，用户看到的都是那层套娃。
  //      典型来源：dialog plugin 的 `save()` 失败可能 reject 一个字符串而不是裸对象。
  //   ③ 若额外加 `code === 'invalid'` 判断，代码多一层分支，却挡不住上面那个来源。
  assert.equal(
    mindmapError({ message: '输入无效：这个文件是空文件' }),
    '这个文件是空文件',
    '前缀该剥（后缀不存在，说明本来就没有 code，这不是 IPC 错误）');
});

test('正文里恰好含「（invalid）」但不以它结尾时不误伤', () => {
  // 正文提及这个码是合法的（例如帮助文案），只有结尾那一段才是 errText 加的
  const message = '输入无效：文件里出现了（invalid）字样，但这不是错误码';
  const shown = mindmapError({ code: 'invalid', message });
  assert.equal(shown, '文件里出现了（invalid）字样，但这不是错误码');
});

// ---- 5) 兜底输入 ----
test('纯字符串原样返回', () => {
  assert.equal(mindmapError('渲染进程已断开'), '渲染进程已断开');
});

test('null / undefined 走 errText 兜底，不崩', () => {
  assert.equal(mindmapError(null), '未知错误');
  assert.equal(mindmapError(undefined), '未知错误');
});

test('Error 实例取 message', () => {
  assert.equal(mindmapError(new Error('磁盘写满')), '磁盘写满');
});

test('永远不产出 [object Object]', () => {
  const shown = mindmapError({ code: 'invalid', message: '输入无效：X' });
  assert.ok(!shown.includes('[object Object]'), shown);
});

// ---- 6) 与 Writer.tsx 的先例保持同一正则 ----
test('剥壳正则与 Writer.tsx 的先例逐字相同（避免两处行为漂移）', () => {
  const writer = fs.readFileSync(path.join(root, 'src', 'views', 'Writer.tsx'), 'utf8');
  const writerRule = writer.match(/\.replace\(\/\^输入无效：\/, ""\)\.replace\(\/（invalid）\$\/, ""\)/);
  assert.ok(writerRule, 'Writer.tsx 里的剥壳正则变了 —— 两处必须同步');
  const mine = match[0].match(/\.replace\(\/\^输入无效：\/, ""\)\.replace\(\/（invalid）\$\/, ""\)/);
  assert.ok(mine, 'MindMapWindow.tsx 的剥壳正则与 Writer.tsx 不一致');
  assert.equal(mine[0], writerRule[0]);
});