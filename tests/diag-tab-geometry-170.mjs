// 几何假设验证：1.7.0 #13 Chrome 式标签是否缩短了「两标签中心距」，
// 从而使同一段 CDP 合成拖拽序列的每步物理位移变小、无法触发 Chromium 的拖出判定。
//
// 若 1.6.0 中心距显著大于 1.7.0（约 126px），则「8 段/50ms 失败、12 段/60ms 成功」
// 属测量工具对几何敏感，而非产品拖拽功能回归（真人 OS 级拖拽事件密度 ~8-16ms/次，
// 远高于 CDP 合成的 50-60ms）。
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

async function until(read, message, timeout = 25000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const v = await read(); if (v) return v; } catch (e) { last = e; }
    await sleep(150);
  }
  throw new Error(`${message}${last ? `: ${last.message}` : ''}`);
}
async function freePort() {
  const s = createServer();
  await new Promise((res, rej) => s.listen(0, '127.0.0.1', res).once('error', rej));
  const p = s.address().port;
  await new Promise(r => s.close(r));
  return p;
}
async function cdp(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = list.find(t => t.type === 'page');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const mid = ++id;
    pending.set(mid, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)));
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval error');
    return r.result.value;
  };
  return { send, evaluate, close: () => ws.close() };
}

async function measure(exePath, label) {
  const tmp = mkdtempSync(join(tmpdir(), 'tw-geo-'));
  const port = await freePort();
  const app = spawn(exePath, [], {
    windowsHide: true,
    env: {
      ...process.env,
      TALEWEAVER_DATA_DIR: join(tmp, 'projects'),
      WEBVIEW2_USER_DATA_FOLDER: join(tmp, 'profile'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`,
    },
  });
  try {
    await until(async () => {
      try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); return r.ok; } catch { return false; }
    }, '端口未就绪', 30000);
    const conn = await cdp(port);
    await sleep(1200);
    const skip = () => conn.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(x=>/开始|跳过|进入/.test(x.textContent)); if(b)b.click(); return true; })()`);
    await skip(); await sleep(400);
    const invoke = (m, p, b) => conn.evaluate(`(async () => window.__TAURI__.core.invoke('project_request', ${JSON.stringify({ method: m, path: p, body: b ?? null })}))()`);
    await invoke('POST', '/projects', { type: 'novel', title: '几何甲' });
    await invoke('POST', '/projects', { type: 'novel', title: '几何乙' });
    await conn.send('Page.reload');
    await sleep(1800);
    await skip();
    await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 2`), '书架未列出', 15000);
    for (const n of ['几何甲', '几何乙']) {
      await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(n)})).click()`);
      await sleep(700);
      await conn.evaluate(`document.querySelector('.tab-home').click()`);
      await sleep(350);
    }
    await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '标签未就位', 15000);

    const geo = await conn.evaluate(`(() => {
      const tabs = [...document.querySelectorAll('.tab-item:not(.tab-home)')];
      const info = tabs.map(t => {
        const r = t.getBoundingClientRect();
        const cs = getComputedStyle(t);
        return {
          x: +r.x.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1),
          cx: +(r.x + r.width / 2).toFixed(1),
          marginLeft: cs.marginLeft, minWidth: cs.minWidth, maxWidth: cs.maxWidth,
          padding: cs.padding, borderRadius: cs.borderRadius,
          hasInner: Boolean(t.querySelector('.tab-inner')),
          childCount: t.children.length,
        };
      });
      const centers = info.map(i => i.cx);
      return {
        tabs: info,
        centerGap: centers.length >= 2 ? +(centers[1] - centers[0]).toFixed(1) : null,
        // 8 段 / 12 段下每步物理位移
        stepPx8: centers.length >= 2 ? +((centers[1] - centers[0]) / 8).toFixed(2) : null,
        stepPx12: centers.length >= 2 ? +((centers[1] - centers[0]) / 12).toFixed(2) : null,
      };
    })()`);
    conn.close();
    console.log(`\n===== ${label} =====`);
    console.log('标签几何:', JSON.stringify(geo.tabs, null, 0));
    console.log(`中心距 = ${geo.centerGap}px | 8 段每步 ${geo.stepPx8}px | 12 段每步 ${geo.stepPx12}px`);
    return geo;
  } finally {
    try { app.kill(); } catch {}
    await sleep(500);
  }
}

const a = await measure(resolve('release/portable-1.6.0/TaleWeaver.exe'), '1.6.0 正式包');
const b = await measure(resolve('src-tauri/target/release/TaleWeaver.exe'), '1.7.0 构建');
console.log('\n===== 对照 =====');
console.log(`中心距: 1.6.0 ${a.centerGap}px → 1.7.0 ${b.centerGap}px`);
console.log(`8 段每步: 1.6.0 ${a.stepPx8}px → 1.7.0 ${b.stepPx8}px`);
console.log(`差值: ${(a.centerGap - b.centerGap).toFixed(1)}px（${((1 - b.centerGap / a.centerGap) * 100).toFixed(1)}% 缩短）`);