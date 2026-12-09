// 用 CDP Browser.getWindowForTarget 拿准确窗口矩形（物理像素），再做 OS 级真实拖拽。
//
// 之前两次失败的原因：
//   · window.screenX 在 WebView2 无边框窗口上不准（实测偏 ~80px）
//   · user32 FindWindow 因中文标题编码拿不到句柄
//   · OS 点击校准因窗口焦点不稳偶尔收不到事件
// CDP 的 Browser.getWindowForTarget 直接返回 windowId + bounds（left/top/width/height，
// 物理像素），是浏览器进程自己报的，最可信。
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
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
  return { send, evaluate, targetId: target.id, close: () => ws.close() };
}

const PS_HEAD = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class MS {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
}
"@
`;
const ps = (body) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_HEAD + body], { encoding: 'utf8', stdio: 'pipe' });

const tmp = mkdtempSync(join(tmpdir(), 'tw-cdpgeo-'));
const port = await freePort();
const app = spawn(resolve('src-tauri/target/release/TaleWeaver.exe'), [], {
  windowsHide: true,
  env: {
    ...process.env,
    TALEWEAVER_DATA_DIR: join(tmp, 'projects'),
    WEBVIEW2_USER_DATA_FOLDER: join(tmp, 'profile'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`,
  },
});

const lines = [];
try {
  await until(async () => {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); return r.ok; } catch { return false; }
  }, '端口未就绪', 30000);
  const conn = await cdp(port);
  await sleep(1500);
  const skip = () => conn.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(x=>/开始|跳过|进入/.test(x.textContent)); if(b)b.click(); return true; })()`);
  await skip(); await sleep(600);
  const invoke = (m, p, b) => conn.evaluate(`(async () => window.__TAURI__.core.invoke('project_request', ${JSON.stringify({ method: m, path: p, body: b ?? null })}))()`);
  await invoke('POST', '/projects', { type: 'novel', title: '框甲' });
  await invoke('POST', '/projects', { type: 'novel', title: '框乙' });
  await conn.send('Page.reload');
  await sleep(2000);
  await skip();
  await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 2`), '书架未列出', 15000);

  // CDP 窗口矩形（物理像素）
  const winInfo = await conn.send('Browser.getWindowForTarget', { targetId: conn.targetId });
  lines.push('CDP Browser.getWindowForTarget: ' + JSON.stringify(winInfo));
  const bounds = winInfo.bounds;
  const dpr = await conn.evaluate(`window.devicePixelRatio`);
  lines.push(`dpr=${dpr} bounds=${JSON.stringify(bounds)}`);

  for (const n of ['框甲', '框乙']) {
    await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(n)})).click()`);
    await sleep(800);
    await conn.evaluate(`document.querySelector('.tab-home').click()`);
    await sleep(400);
  }
  await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '标签未就位', 15000);

  // 再读一次（开标签后窗口可能变动）
  const winInfo2 = await conn.send('Browser.getWindowForTarget', { targetId: conn.targetId });
  const b2 = winInfo2.bounds;
  lines.push('开标签后 bounds: ' + JSON.stringify(b2));

  // CSS → 屏幕物理：phys = bounds.left + css*dpr（bounds 是物理像素，left/top 为窗口左上）
  const mapPhys = (cx, cy) => ({
    x: Math.round(b2.left + cx * dpr),
    y: Math.round(b2.top + cy * dpr),
  });

  const read = () => conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
  const before = await read();
  const rects = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })`);
  const a = mapPhys(rects[0].x + rects[0].w / 2, rects[0].y + rects[0].h / 2);
  const bPt = mapPhys(rects[1].x + rects[1].w * 0.35, rects[1].y + rects[1].h / 2);
  lines.push('拖前顺序: ' + JSON.stringify(before));
  lines.push(`标签 CSS: ${JSON.stringify(rects)}`);
  lines.push(`拖拽屏幕坐标: ${JSON.stringify(a)} → ${JSON.stringify(bPt)}`);

  // 记录拖拽事件流水
  await conn.evaluate(`(() => {
    window.__dnd = [];
    if (window.__dndBound) return;
    window.__dndBound = true;
    for (const t of ['dragstart','dragenter','dragover','drop','dragend','mousedown','mouseup']) {
      document.addEventListener(t, e => window.__dnd.push({ t, target: String(e.target?.className?.baseVal ?? e.target?.className ?? '') }), true);
    }
  })()`);

  await conn.evaluate(`window.__TAURI__.window.getCurrentWindow().setFocus()`).catch(() => {});
  await sleep(400);

  const STEPS = 37;
  let script = `[MS]::SetCursorPos(${a.x}, ${a.y}); Start-Sleep -Milliseconds 250; [MS]::mouse_event(0x0002,0,0,0,[IntPtr]::Zero); Start-Sleep -Milliseconds 150\n`;
  for (let i = 1; i <= STEPS; i++) {
    const p = i / STEPS;
    script += `[MS]::SetCursorPos(${Math.round(a.x + (bPt.x - a.x) * p)}, ${Math.round(a.y + (bPt.y - a.y) * p)}); Start-Sleep -Milliseconds 18\n`;
  }
  script += `Start-Sleep -Milliseconds 150; [MS]::mouse_event(0x0004,0,0,0,[IntPtr]::Zero)`;
  ps(script);
  await sleep(1200);

  const after = await read();
  const dnd = await conn.evaluate(`window.__dnd`);
  lines.push('拖后顺序: ' + JSON.stringify(after));
  lines.push('事件流水: ' + JSON.stringify(dnd));
  lines.push(after[0] === before[1] ? '✅ OS 级真实拖拽生效' : '❌ OS 级真实拖拽未生效');
  conn.close();
} catch (e) {
  lines.push('运行失败: ' + e.message);
} finally {
  try { app.kill(); } catch {}
  await sleep(400);
}

writeFileSync(resolve('tests/logs/diag-tab-drag-os-cdpgeo.log'), lines.join('\n'), 'utf8');
console.log(lines.join('\n'));