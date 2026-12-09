// 节奏矩阵：定量定位 1.7.0 标签 HTML5 拖拽的失败边界。
//
// 已排除的假设：
//   · 几何不足 —— 1.7.0 中心距 126px > 1.6.0 98px，8 段每步 15.75px > 12.25px（diag-tab-geometry-170）
//   · CSS 造型 —— 关 drag-over 阴影 / 去 -7px 叠压 / 关 ::after+::before / strip overflow 可见，
//     6 个变体全失败（diag-tab-drag-variants-170）
//   · React 处理器 —— 页内合成 DragEvent 在 1.7.0 上能正常重排（diag-tab-drag-attribution）
//
// 本脚本只测一个变量：步进间隔 gap 与步数 steps。
//   真人/OS 级拖拽的 mousemove 密度 ≈ 8-16ms（60-120Hz），CDP 合成用的是离散跳跃。
//   若 1.7.0 在 16ms 密集步进下稳定成功、只在 50ms 稀疏步进下失败，则对真人无影响。
//
// 用法：node tests/diag-tab-drag-matrix-170.mjs
// 每次拖完用页内合成 DragEvent 强制复位，避免累积污染。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const STEPS = [4, 8, 12, 20];
const GAPS = [16, 30, 50];
const REPEAT = 2;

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

async function run(exePath, label) {
  const tmp = mkdtempSync(join(tmpdir(), 'tw-matrix-'));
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
  const rows = [];
  try {
    await until(async () => {
      try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); return r.ok; } catch { return false; }
    }, '端口未就绪', 30000);
    const conn = await cdp(port);
    await sleep(1200);
    const skip = () => conn.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(x=>/开始|跳过|进入/.test(x.textContent)); if(b)b.click(); return true; })()`);
    await skip(); await sleep(400);
    const invoke = (m, p, b) => conn.evaluate(`(async () => window.__TAURI__.core.invoke('project_request', ${JSON.stringify({ method: m, path: p, body: b ?? null })}))()`);
    await invoke('POST', '/projects', { type: 'novel', title: '矩阵甲' });
    await invoke('POST', '/projects', { type: 'novel', title: '矩阵乙' });
    await conn.send('Page.reload');
    await sleep(1800);
    await skip();
    await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 2`), '书架未列出', 15000);
    for (const n of ['矩阵甲', '矩阵乙']) {
      await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(n)})).click()`);
      await sleep(700);
      await conn.evaluate(`document.querySelector('.tab-home').click()`);
      await sleep(350);
    }
    await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '标签未就位', 15000);

    const read = () => conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
    // 强制复位到 [矩阵甲, 矩阵乙]：页内合成 DragEvent（已验证有效，不依赖原生 drag 启动）
    const resetOrder = async () => {
      const cur = await read();
      if (cur[0] === '矩阵甲') return true;
      await conn.evaluate(`(() => {
        const tabs = [...document.querySelectorAll('.tab-item:not(.tab-home)')];
        if (tabs.length < 2) return false;
        const [a, b] = tabs;
        const dt = new DataTransfer();
        a.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
        b.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        b.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        a.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
        return true;
      })()`);
      await sleep(250);
      const after = await read();
      return after[0] === '矩阵甲';
    };

    const mouse = (type, x, y, extra = {}) => conn.send('Input.dispatchMouseEvent', {
      type, x: Math.round(x), y: Math.round(y), button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra,
    });

    await conn.evaluate(`window.__dropSeen = 0; document.addEventListener('drop', () => window.__dropSeen++, true);`);

    for (const steps of STEPS) {
      for (const gap of GAPS) {
        let ok = 0, drops = 0, resets = 0;
        for (let k = 0; k < REPEAT; k++) {
          const good = await resetOrder();
          if (!good) { resets++; continue; }
          const rects = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }; })`);
          await conn.evaluate(`window.__dropSeen = 0`);
          await mouse('mouseMoved', rects[0].x, rects[0].y, { buttons: 0 });
          await mouse('mousePressed', rects[0].x, rects[0].y);
          for (let i = 1; i <= steps; i++) {
            const p = i / steps;
            await mouse('mouseMoved', rects[0].x + (rects[1].x - rects[0].x) * p, rects[0].y + (rects[1].y - rects[0].y) * p);
            await sleep(gap);
          }
          await mouse('mouseReleased', rects[1].x, rects[1].y);
          await sleep(450);
          const order = await read();
          const d = await conn.evaluate(`window.__dropSeen`);
          if (order[0] === '矩阵乙') ok++;
          if (d > 0) drops++;
        }
        rows.push({ steps, gap, ok, drops, resets, total: REPEAT });
        process.stdout.write(`\r${label} steps=${steps} gap=${gap} → 翻转 ${ok}/${REPEAT} drop ${drops}/${REPEAT}   `);
      }
    }
    conn.close();
  } catch (e) {
    rows.push({ error: e.message });
  } finally {
    try { app.kill(); } catch {}
    await sleep(400);
  }
  return rows;
}

const out = [];
const A = await run(resolve('release/portable-1.6.0/TaleWeaver.exe'), '1.6.0');
const B = await run(resolve('src-tauri/target/release/TaleWeaver.exe'), '1.7.0');

const report = [];
report.push('标签 HTML5 拖拽节奏矩阵（每组 2 次，翻转 = 顺序真的换位）');
report.push('');
report.push('| steps | gap(ms) | 总时长(ms) | 每步位移(px) | 1.6.0 翻转 | 1.7.0 翻转 | 1.6.0 drop | 1.7.0 drop |');
report.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
for (let i = 0; i < A.length; i++) {
  const a = A[i], b = B[i];
  if (a?.error || b?.error) { report.push(`| ${a?.steps} | ${a?.gap} | - | - | ${a?.error ?? '-'} | ${b?.error ?? '-'} | - | - |`); continue; }
  const gapPx = a.steps === 4 ? 24.5 : a.steps === 8 ? 12.25 : a.steps === 12 ? 8.17 : 4.9;
  report.push(`| ${a.steps} | ${a.gap} | ${a.steps * a.gap} | ${gapPx} | ${a.ok}/2 | ${b.ok}/2 | ${a.drops}/2 | ${b.drops}/2 |`);
}
report.push('');
report.push('1.6.0 原始: ' + JSON.stringify(A));
report.push('1.7.0 原始: ' + JSON.stringify(B));

writeFileSync(resolve('tests/logs/diag-tab-drag-matrix.log'), report.join('\n'), 'utf8');
console.log('\n\n' + report.join('\n'));