// 验证 errText 对 Tauri IPC 真实错误形状的处理（node:test）。
//
// 为什么需要这个测试：后端 ServiceError 是 `{ code, message }` 结构化对象，
// 直接 String(e) 得到 "[object Object]"。2026-12-10 lead 通过 CDP 取到的 err
// 就是 [object Object]，需要确认这是"CDP 表达式"还是"用户真看到的 toast"。
//
// 运行：
//   npx esbuild src/errors.ts --bundle --format=esm --platform=node --outfile=tests/.errors.bundle.mjs
//   node --test tests/errors.test.mjs
// 本文件自动完成打包（esbuild 是 vite 既有依赖，零新增），产物用后即删。
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const bundle = path.join(here, '.errors.bundle.mjs');

execFileSync(process.execPath, [
  path.join(root, 'node_modules', 'esbuild', 'bin', 'esbuild'),
  path.join(root, 'src', 'errors.ts'),
  '--bundle',
  '--format=esm',
  '--platform=node',
  `--outfile=${bundle}`,
], { stdio: 'pipe' });

const { errText } = await import(pathToFileURL(bundle).href);

after(() => { try { fs.unlinkSync(bundle); } catch { /* 已删 */ } });

/** Tauri v2 invoke 失败时前端实际拿到的对象（serde Serialize 的小写字段） */
const ipcError = { code: 'invalid', message: '无法解析该文件，可能已损坏或不是有效的 XMind / FreeMind / OPML 文件' };

test('IPC 结构化错误取到中文文案 + 错误码', () => {
  assert.equal(errText(ipcError), `${ipcError.message}（invalid）`);
});

test('真实线上文案带「输入无效：」前缀（Error::Invalid 的 thiserror 模板，store.rs:44）', () => {
  // 这是从 Rust 侧 service_error_serializes_to_code_and_message 对齐过来的真实形状：
  // message 不是裸文案，而是 "输入无效：<文案>"
  const real = { code: 'invalid', message: '输入无效：无法解析该文件，可能已损坏或不是有效的 XMind / FreeMind / OPML 文件' };
  assert.equal(errText(real), `${real.message}（invalid）`);
  assert.ok(errText(real).startsWith('输入无效：'), errText(real));
});

test('直接 String(e) 的对照：这就是 [object Object] 的来源', () => {
  // lead 在 CDP 里用 String(err) 取值，得到的就是这个
  assert.equal(String(ipcError), '[object Object]');
  // errText 的存在意义就是把上面这行变成可读文案
  assert.notEqual(errText(ipcError), '[object Object]');
});

test('用户可见文案始终包含「无法解析」而不是对象字面量', () => {
  const shown = errText(ipcError);
  assert.ok(shown.includes('无法解析该文件'), shown);
  assert.ok(!shown.includes('[object Object]'), shown);
});

test('没有 code 时只返回 message，不追加空括号', () => {
  assert.equal(errText({ message: '这个文件是空文件' }), '这个文件是空文件');
});

test('message 为空串时退回 JSON 序列化，不显示空', () => {
  assert.equal(errText({ code: 'invalid', message: '' }), '{"code":"invalid","message":""}');
});

test('字符串错误原样返回（旧式 throw "xxx" 仍可用）', () => {
  assert.equal(errText('渲染进程已断开'), '渲染进程已断开');
});

test('null / undefined 有兜底', () => {
  assert.equal(errText(null), '未知错误');
  assert.equal(errText(undefined), '未知错误');
});

test('Error 实例走 JSON 分支（无 message 字段时不会崩）', () => {
  // Error 有 message 属性，因此取到的是 message 本身
  assert.equal(errText(new Error('磁盘写满')), '磁盘写满');
});

test('IPC 各错误码都能带出，不被吞掉', () => {
  for (const code of ['invalid', 'not_found', 'unsupported_format', 'conflict', 'corrupt', 'storage', 'ai', 'library']) {
    const shown = errText({ code, message: 'X' });
    assert.equal(shown, `X（${code}）`);
  }
});