// QA 独立加测（qa-140）：畸形工作稿的健壮性取证。
//
// 背景：qa-independent-edge-140 造数据时误把 paragraph.content 写成字符串，
// 后端 PUT /work 照单全收；打开该作品时前端 jsonToText（Writer.tsx，
// aiContext useMemo 内）抛「((intermediate value) ?? []).map is not a function」，
// React 整树卸载 → 全窗白屏（root 空），无任何错误提示。
//
// 本探针最小复现 + 判定两个问题：
//   P1（后端）：validate_document 是否拦截 content 非数组的畸形文档？
//   P2（前端）：即使后端放行，打开畸形文档是否应白屏（无 ErrorBoundary）？
//
// 双隔离铁律。用法：node tests/qa-malformed-doc-140.mjs [exe]
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const artifactsDir = resolve(fileURLToPath(new URL('.', import.meta.url)), 'artifacts');
mkdirSync(artifactsDir, { recursive: true });
const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-malformed-'));
const probe = createServer();
await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
const port = probe.address().port;
await new Promise(res => probe.close(res));
const exe = process.argv[2] ?? resolve('src-tauri/target/release/taleweaver.exe');
const app = spawn(exe, [], {
  windowsHide: true,
  env: { ...process.env, TALEWEAVER_DATA_DIR: join(temporary, 'projects'),
    WEBVIEW2_USER_DATA_FOLDER: join(temporary, 'profile'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}` },
});
async function until(read, message, timeout = 20000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const value = await read(); if (value) return value; } catch (e) { last = e; }
    await sleep(100);
  }
  throw new Error(`${message}${last ? `: ${last.message}` : ''}`);
}
const raw = JSON.stringify;
try {
  const target = await until(async () => {
    if (app.exitCode !== null) throw new Error(`应用退出 ${app.exitCode}`);
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl);
  }, '连不上窗口', 25000);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
  let seq = 0; const pending = new Map(); const errors = [];
  ws.onmessage = ev => {
    const p = JSON.parse(ev.data);
    if (p.method === 'Runtime.exceptionThrown') {
      const d = p.params?.exceptionDetails;
      errors.push(d?.exception?.description ?? d?.text ?? 'unknown');
    }
    if (!p.id || !pending.has(p.id)) return;
    const { resolve: r, reject } = pending.get(p.id); pending.delete(p.id);
    if (p.error) reject(new Error(p.error.message)); else r(p.result);
  };
  const send = (m, params = {}) => new Promise((r, rej) => { const id = ++seq; pending.set(id, { resolve: r, reject: rej }); ws.send(JSON.stringify({ id, method: m, params })); });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const ipc = (method, path, body = null) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${raw(method)}, path: ${raw(path)}, body: ${raw(body)} })`);
  await send('Runtime.enable');
  await send('Page.bringToFront');
  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.onboarding, .bookshelf'))`), '应用未就绪');
  if (await evaluate(`Boolean(document.querySelector('.onboarding'))`)) {
    await evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
  }
  await until(() => evaluate(`Boolean(document.querySelector('.bookshelf'))`), '书架未出现');

  const project = await ipc('POST', '/projects', { type: 'novel', title: '畸形稿取证' });
  const pid = project.id;
  const details = await ipc('GET', `/projects/${pid}`);
  const docId = details.documents[0].id;
  // 畸形：paragraph.content 是字符串而非 runs 数组
  const malformed = {
    schema_version: 1, document_id: docId,
    nodes: [{ id: 'p0', type: 'paragraph', content: '这是一段字符串形态的正文' }],
  };
  let putError = null;
  try {
    await ipc('PUT', `/projects/${pid}/documents/${docId}/work`, { generation: 0, operationId: randomUUID(), document: malformed });
  } catch (e) { putError = String(e); }
  console.log(`P1 后端校验：PUT content=字符串 ${putError ? `被拒绝（${putError.slice(0, 120)}）→ 后端有校验` : '被接受 → 【缺陷】后端不校验 content 形态'}`);
  if (putError) {
    console.log('QA malformed-doc-140：后端拦截畸形文档，前端白屏路径不可达（通过）');
  } else {
    // 重载 → 打开该作品 → 观察是否白屏
    await send('Page.reload');
    await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.bookshelf, .tab-home'))`), '重载未就绪');
    if (await evaluate(`Boolean(document.querySelector('.tab-home'))`)) await evaluate(`document.querySelector('.tab-home').click()`);
    await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('畸形稿取证'))`), '书架未列出');
    await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('畸形稿取证')).click()`);
    await sleep(2500);
    const state = await evaluate(`(() => ({
      rootEmpty: (document.getElementById('root')?.innerHTML ?? '') === '',
      hasWriter: Boolean(document.querySelector('.writer')),
      hasEditor: Boolean(document.querySelector('.editor-content .ProseMirror')),
      errorUi: Boolean(document.querySelector('.error-boundary, .tw-error')),
    }))()`);
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(artifactsDir, 'malformed-doc-140-whitescreen.png'), Buffer.from(data, 'base64'));
    console.log(`P2 前端表现：${JSON.stringify(state)}；异常=${JSON.stringify(errors.slice(0, 1).map(e => e.slice(0, 200)))}`);
    const whiteScreen = state.rootEmpty && !state.hasWriter;
    console.log(`QA malformed-doc-140 结论：${whiteScreen ? '【缺陷确认】畸形工作稿 → 打开作品全窗白屏（jsonToText 抛 TypeError，无 ErrorBoundary），且后端不拦截' : '打开畸形稿未白屏（有兜底）'}`);
    console.log(`截图：${join(artifactsDir, 'malformed-doc-140-whitescreen.png')}`);
  }
} finally {
  try { ws.close(); } catch { /* 忽略 */ }
  app.kill();
  await sleep(500);
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* 忽略 */ }
  console.log('隔离目录已清理');
}
