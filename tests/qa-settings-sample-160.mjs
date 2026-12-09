// 1.6.0 #9 设置面板样张截图（写作页 + 外观页，浅深两主题）+ #4 主页标签 / AI 页二级卡片观感。
// 双隔离铁律：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER。
// 用法：node tests/qa-settings-sample-160.mjs（截图存 tests/artifacts/settings-sample-160-*.png）
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const artifactsDir = resolve(fileURLToPath(new URL('.', import.meta.url)), 'artifacts');
mkdirSync(artifactsDir, { recursive: true });
const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa160-sample-'));
const probe = createServer();
await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
const port = probe.address().port;
await new Promise(res => probe.close(res));
const app = spawn(resolve('src-tauri/target/release/TaleWeaver.exe'), [], {
  windowsHide: true,
  env: { ...process.env, TALEWEAVER_DATA_DIR: join(temporary, 'projects'),
    WEBVIEW2_USER_DATA_FOLDER: join(temporary, 'profile'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}` },
});

async function until(read, message, timeout = 25000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const v = await read(); if (v) return v; } catch (e) { last = e; }
    await sleep(150);
  }
  throw new Error(`${message}${last ? `: ${last.message}` : ''}`);
}

let ws;
try {
  const target = await until(async () => {
    if (app.exitCode !== null) throw new Error(`应用退出 ${app.exitCode}`);
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl);
  }, '连不上窗口');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
  let seq = 0; const pending = new Map();
  ws.onmessage = ev => {
    const p = JSON.parse(ev.data);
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
  const shot = async name => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(artifactsDir, `settings-sample-160-${name}.png`), Buffer.from(data, 'base64'));
    console.log(`shot: ${name}`);
  };
  const clickText = (selector, text) => evaluate(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(b => (b.textContent||'').trim().includes(${JSON.stringify(text)}));
    if (!el) return false; el.click(); return true;
  })()`);

  await send('Page.enable');
  // 跳过引导：写 onboarding 后重载
  await until(() => evaluate(`typeof localStorage !== 'undefined'`), 'localStorage 未就绪');
  await evaluate(`localStorage.setItem('tw.onboarding', JSON.stringify({ done: true, type: 'novel' })); location.reload(); true`);
  await sleep(1500);
  await until(() => evaluate(`[...document.querySelectorAll('button')].some(b => (b.textContent||'').includes('设置'))`), '书架未出现');

  // 打开设置（书架顶栏 ⚙ 设置）
  await clickText('button', '设置');
  await until(() => evaluate(`!!document.querySelector('.tw-settings')`), '设置弹窗未打开');
  await sleep(400);

  // 外观页（默认页）浅色
  await shot('appearance-light');
  // 写作页 浅色
  await clickText('.tw-settings-tab', '写作');
  await sleep(300);
  await shot('writing-light');
  // AI 页（二级列表空态）
  await clickText('.tw-settings-tab', 'AI');
  await sleep(300);
  await shot('ai-list-empty');
  // 点添加模型 → 二级卡片
  await clickText('.tw-settings button', '添加模型');
  await sleep(300);
  await shot('ai-card');
  // 返回 → 切深色 → 外观/写作再截
  await clickText('.tw-settings button', '返回');
  await sleep(200);
  await clickText('.tw-settings-tab', '外观');
  await sleep(200);
  // 1.7.0 #14：十套主题选择器，深色样张取「溟夜」（旧 dark 的迁移目标）
  await clickText('.tw-theme-card', '溟夜');
  await sleep(400);
  await shot('appearance-dark');
  await clickText('.tw-settings-tab', '写作');
  await sleep(300);
  await shot('writing-dark');
  // 恢复默认浅色，关弹窗，截主页标签（1.7.0 #13：素色底 + 地球图标，不再是粉块）
  await clickText('.tw-settings-tab', '外观');
  await sleep(200);
  await clickText('.tw-theme-card', '默认');
  await sleep(300);
  await evaluate(`document.querySelector('.tw-modal-head .tw-icon-btn')?.click(); true`);
  await sleep(400);
  await shot('home-tab');
  console.log('DONE');
} finally {
  try { ws?.close(); } catch {}
  app.kill();
}