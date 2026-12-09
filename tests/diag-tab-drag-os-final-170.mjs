// 最终验证：OS 级真实鼠标（37 步 × 18ms，接近真人速度）拖动标签，确认顺序真的变。
//
// 前情：window.screenX 在 WebView2 无边框窗口上不可靠（实测偏差 ~80px），
// 不能用来换算屏幕坐标。本脚本改为**动态校准**：
//   1. 先用一次 OS 级点击打在一个已知 DOM 元素上，读渲染层收到的 clientX/clientY
//   2. 反解 offset：offset = phys/dpr - clientX
//   3. 用该 offset 计算标签的真实屏幕坐标，再发 OS 级拖拽
// 这样不依赖 screenX，坐标一定准。
//
// 判定：拖完读 DOM 顺序。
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
  return { send, evaluate, close: () => ws.close() };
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

const tmp = mkdtempSync(join(tmpdir(), 'tw-osfin-'));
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
  await invoke('POST', '/projects', { type: 'novel', title: '终甲' });
  await invoke('POST', '/projects', { type: 'novel', title: '终乙' });
  await conn.send('Page.reload');
  await sleep(2000);
  await skip();
  await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 2`), '书架未列出', 15000);

  const dpr = await conn.evaluate(`window.devicePixelRatio`);

  // —— 动态校准 ——
  await conn.evaluate(`(() => { window.__lastClick = null; document.addEventListener('click', e => { window.__lastClick = { x: e.clientX, y: e.clientY }; }, true); return true; })()`);
  // 校准点：书架区域一块空白（.shelf-scroll 内相对安全的位置）
  const calib = await conn.evaluate(`(() => {
    const el = document.querySelector('.shelf-scroll') || document.body;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width * 0.5), y: Math.round(r.y + r.height * 0.85), el: String(el.className) };
  })()`);
  // 先用一个粗估 offset 打一发（假设 phys = css * dpr + K，K 未知）
  // 用两次不同假设做二分太慢，这里直接用 screenX 初估 + 反解
  const sx = await conn.evaluate(`window.screenX`);
  const sy = await conn.evaluate(`window.screenY`);
  const guess = { x: Math.round((sx + calib.x) * dpr), y: Math.round((sy + calib.y) * dpr) };
  await conn.evaluate(`window.__TAURI__.window.getCurrentWindow().setFocus()`).catch(() => {});
  await sleep(300);
  ps(`[MS]::SetCursorPos(${guess.x}, ${guess.y}); Start-Sleep -Milliseconds 180; [MS]::mouse_event(0x0002,0,0,0,[IntPtr]::Zero); Start-Sleep -Milliseconds 60; [MS]::mouse_event(0x0004,0,0,0,[IntPtr]::Zero)`);
  await sleep(700);
  const got = await conn.evaluate(`window.__lastClick`);
  if (!got) throw new Error('校准点击未到达渲染层');
  const offX = guess.x / dpr - got.x;
  const offY = guess.y / dpr - got.y;
  lines.push(`校准: dpr=${dpr} 假设屏幕坐标=${JSON.stringify(guess)} → 渲染层收到 CSS=${JSON.stringify(got)}`);
  lines.push(`反解偏移: offsetX=${offX.toFixed(2)} offsetY=${offY.toFixed(2)}（phys = (css + offset) × dpr）`);
  const mapPhys = (cx, cy) => ({ x: Math.round((cx + offX) * dpr), y: Math.round((cy + offY) * dpr) });

  // 造两个作品标签
  for (const n of ['终甲', '终乙']) {
    await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(n)})).click()`);
    await sleep(800);
    await conn.evaluate(`document.querySelector('.tab-home').click()`);
    await sleep(400);
  }
  await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '标签未就位', 15000);

  const read = () => conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
  const before = await read();
  lines.push('拖前顺序: ' + JSON.stringify(before));

  const rects = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })`);
  const a = mapPhys(rects[0].x + rects[0].w / 2, rects[0].y + rects[0].h / 2);
  const b = mapPhys(rects[1].x + rects[1].w / 2, rects[1].y + rects[1].h / 2);
  lines.push(`拖拽屏幕坐标: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);

  // 命中校验（用反算的 CSS 坐标问 DOM）
  const ca = { x: (a.x / dpr) - offX, y: (a.y / dpr) - offY };
  const hit = await conn.evaluate(`(() => {
    const el = document.elementFromPoint(${ca.x.toFixed(1)}, ${ca.y.toFixed(1)});
    return el ? String(el.className?.baseVal ?? el.className ?? el.tagName) : 'none';
  })()`);
  lines.push(`起点命中校验: CSS(${ca.x.toFixed(1)},${ca.y.toFixed(1)}) → ${hit}`);

  await conn.evaluate(`window.__TAURI__.window.getCurrentWindow().setFocus()`).catch(() => {});
  await sleep(300);

  // OS 级拖拽：37 步 × 18ms ≈ 666ms，接近真人节奏
  const STEPS = 37;
  let script = `[MS]::SetCursorPos(${a.x}, ${a.y}); Start-Sleep -Milliseconds 200; [MS]::mouse_event(0x0002,0,0,0,[IntPtr]::Zero); Start-Sleep -Milliseconds 150\n`;
  for (let i = 1; i <= STEPS; i++) {
    const p = i / STEPS;
    script += `[MS]::SetCursorPos(${Math.round(a.x + (b.x - a.x) * p)}, ${Math.round(a.y + (b.y - a.y) * p)}); Start-Sleep -Milliseconds 18\n`;
  }
  script += `Start-Sleep -Milliseconds 120; [MS]::mouse_event(0x0004,0,0,0,[IntPtr]::Zero)`;
  ps(script);
  await sleep(1200);

  const after = await read();
  lines.push(`拖后顺序: ${JSON.stringify(after)}`);
  lines.push(after[0] === before[1] ? '✅ OS 级真实拖拽生效，标签成功换位' : '❌ OS 级真实拖拽未生效');

  const dndEvents = await conn.evaluate(`window.__dnd || null`);
  conn.close();
} catch (e) {
  lines.push('运行失败: ' + e.message);
} finally {
  try { app.kill(); } catch {}
  await sleep(400);
}

writeFileSync(resolve('tests/logs/diag-tab-drag-os-final.log'), lines.join('\n'), 'utf8');
console.log(lines.join('\n'));