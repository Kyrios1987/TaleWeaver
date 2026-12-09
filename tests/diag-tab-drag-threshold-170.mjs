// 阈值边界扫描：Chromium 对 CDP 合成 mousemove 的「单步位移上限」是多少像素。
//
// 已验证事实（diag-tab-drag-matrix-170）：
//   · gap（16/30/50ms）对结果完全无影响 → 不是时序问题
//   · 4 步时两版都失败 → 存在与版本无关的合成输入阈值
//   · 1.6.0 在 8 步（12.25px/步）成功，1.7.0 在 8 步（15.75px/步）失败、12 步（10.5px/步）成功
//
// 本脚本在两版上各扫 steps = 5..14，测出「每步位移 ≤ N px 才触发 drag」的分界。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const STEPS = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14];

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
  const tmp = mkdtempSync(join(tmpdir(), 'tw-thr-'));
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
  const res = {};
  let centerGap = null;
  try {
    await until(async () => {
      try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); return r.ok; } catch { return false; }
    }, '端口未就绪', 30000);
    const conn = await cdp(port);
    await sleep(1200);
    const skip = () => conn.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(x=>/开始|跳过|进入/.test(x.textContent)); if(b)b.click(); return true; })()`);
    await skip(); await sleep(400);
    const invoke = (m, p, b) => conn.evaluate(`(async () => window.__TAURI__.core.invoke('project_request', ${JSON.stringify({ method: m, path: p, body: b ?? null })}))()`);
    await invoke('POST', '/projects', { type: 'novel', title: '阈甲' });
    await invoke('POST', '/projects', { type: 'novel', title: '阈乙' });
    await conn.send('Page.reload');
    await sleep(1800);
    await skip();
    await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 2`), '书架未列出', 15000);
    for (const n of ['阈甲', '阈乙']) {
      await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(n)})).click()`);
      await sleep(700);
      await conn.evaluate(`document.querySelector('.tab-home').click()`);
      await sleep(350);
    }
    await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '标签未就位', 15000);

    const read = () => conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
    centerGap = await conn.evaluate(`(() => {
      const r = [...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => t.getBoundingClientRect());
      return +( (r[1].x + r[1].width/2) - (r[0].x + r[0].width/2) ).toFixed(1);
    })()`);

    const resetOrder = async () => {
      if ((await read())[0] === '阈甲') return true;
      await conn.evaluate(`(() => {
        const tabs = [...document.querySelectorAll('.tab-item:not(.tab-home)')];
        const [a, b] = tabs; const dt = new DataTransfer();
        a.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
        b.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        b.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        a.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
      })()`);
      await sleep(250);
      return (await read())[0] === '阈甲';
    };
    const mouse = (type, x, y, extra = {}) => conn.send('Input.dispatchMouseEvent', {
      type, x: Math.round(x), y: Math.round(y), button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra,
    });
    await conn.evaluate(`window.__dropSeen = 0; document.addEventListener('drop', () => window.__dropSeen++, true);`);

    for (const steps of STEPS) {
      let ok = 0;
      for (let k = 0; k < 2; k++) {
        await resetOrder();
        const rects = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }; })`);
        await conn.evaluate(`window.__dropSeen = 0`);
        await mouse('mouseMoved', rects[0].x, rects[0].y, { buttons: 0 });
        await mouse('mousePressed', rects[0].x, rects[0].y);
        for (let i = 1; i <= steps; i++) {
          const p = i / steps;
          await mouse('mouseMoved', rects[0].x + (rects[1].x - rects[0].x) * p, rects[0].y + (rects[1].y - rects[0].y) * p);
          await sleep(20);
        }
        await mouse('mouseReleased', rects[1].x, rects[1].y);
        await sleep(400);
        if ((await read())[0] === '阈乙') ok++;
      }
      res[steps] = ok;
      process.stdout.write(`\r${label} 中心距=${centerGap} steps=${steps} 每步=${(centerGap / steps).toFixed(2)}px → ${ok}/2   `);
    }
    conn.close();
  } catch (e) {
    res.error = e.message;
  } finally {
    try { app.kill(); } catch {}
    await sleep(400);
  }
  return { centerGap, res };
}

const A = await run(resolve('release/portable-1.6.0/TaleWeaver.exe'), '1.6.0');
const B = await run(resolve('src-tauri/target/release/TaleWeaver.exe'), '1.7.0');

const lines = [];
lines.push('Chromium CDP 合成 mousemove「单步位移上限」阈值扫描（gap 固定 20ms，每组 2 次）');
lines.push('');
lines.push(`1.6.0 标签中心距 = ${A.centerGap}px，1.7.0 = ${B.centerGap}px`);
lines.push('');
lines.push('| steps | 1.6.0 每步(px) | 1.6.0 成功率 | 1.7.0 每步(px) | 1.7.0 成功率 |');
lines.push('| --- | --- | --- | --- | --- |');
for (const s of STEPS) {
  lines.push(`| ${s} | ${(A.centerGap / s).toFixed(2)} | ${A.res[s]}/2 | ${(B.centerGap / s).toFixed(2)} | ${B.res[s]}/2 |`);
}
lines.push('');
const firstOkA = STEPS.find(s => A.res[s] === 2);
const firstOkB = STEPS.find(s => B.res[s] === 2);
lines.push(`1.6.0 首次稳定成功: ${firstOkA} 步（≤ ${(A.centerGap / firstOkA).toFixed(2)}px/步）`);
lines.push(`1.7.0 首次稳定成功: ${firstOkB} 步（≤ ${(B.centerGap / firstOkB).toFixed(2)}px/步）`);
lines.push('');
lines.push('原始: 1.6.0 ' + JSON.stringify(A.res) + ' / 1.7.0 ' + JSON.stringify(B.res));

writeFileSync(resolve('tests/logs/diag-tab-drag-threshold.log'), lines.join('\n'), 'utf8');
console.log('\n\n' + lines.join('\n'));