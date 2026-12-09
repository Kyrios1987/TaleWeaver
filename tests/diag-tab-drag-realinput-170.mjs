// 真人路径验证：用 Windows 原生 SendInput 发真实鼠标事件（非 CDP 合成），
// 确认标签拖拽在真实用户操作下可用。
//
// 为什么需要这一步：CDP Input.dispatchMouseEvent 是渲染层注入，与 OS 级输入走
// 不同的控制器路径。前面所有诊断都用 CDP，虽然修复效果已量化，但仍需证明
// 真实用户拖得动。本脚本用 PowerShell + System.Windows.Forms.Cursor + mouse_event
// 发 OS 级事件，然后读 DOM 判定顺序。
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

const tmp = mkdtempSync(join(tmpdir(), 'tw-real-'));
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
  await skip(); await sleep(500);
  const invoke = (m, p, b) => conn.evaluate(`(async () => window.__TAURI__.core.invoke('project_request', ${JSON.stringify({ method: m, path: p, body: b ?? null })}))()`);
  await invoke('POST', '/projects', { type: 'novel', title: '真甲' });
  await invoke('POST', '/projects', { type: 'novel', title: '真乙' });
  await conn.send('Page.reload');
  await sleep(2000);
  await skip();
  await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 2`), '书架未列出', 15000);
  for (const n of ['真甲', '真乙']) {
    await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(n)})).click()`);
    await sleep(800);
    await conn.evaluate(`document.querySelector('.tab-home').click()`);
    await sleep(400);
  }
  await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '标签未就位', 15000);

  // 把窗口挪到固定位置并置前，保证屏幕坐标可预测
  await conn.evaluate(`window.__TAURI__.window.getCurrentWindow().setPosition({ type: 'Physical', x: 100, y: 100 })`).catch(() => {});
  await conn.evaluate(`window.__TAURI__.window.getCurrentWindow().setFocus()`.replace('setFocus()', 'setFocus()')).catch(() => {});
  await sleep(600);

  // 取标签的屏幕坐标（CSS px → 物理 px 需乘 DPR；窗口位置已知）
  const geo = await conn.evaluate(`(() => {
    const tabs = [...document.querySelectorAll('.tab-item:not(.tab-home)')];
    const rs = tabs.map(t => t.getBoundingClientRect());
    return {
      rects: rs.map(r => ({ x: r.x, y: r.y, w: r.width, h: r.height })),
      dpr: window.devicePixelRatio,
      outer: { x: window.screenX, y: window.screenY },
    };
  })()`);
  lines.push(`几何: dpr=${geo.dpr} outer=(${geo.outer.x},${geo.outer.y}) rects=${JSON.stringify(geo.rects)}`);

  // CSS 坐标 → 屏幕物理坐标。outer.x/y 是 CSS px（screenX 是 CSS 像素）。
  // WebView 内容原点相对窗口客户区，无边框窗口客户区=整窗，故叠加即可。
  const toScreen = (cssX, cssY) => ({
    x: Math.round((geo.outer.x + cssX) * geo.dpr),
    y: Math.round((geo.outer.y + cssY) * geo.dpr),
  });
  const a = toScreen(geo.rects[0].x + geo.rects[0].w / 2, geo.rects[0].y + geo.rects[0].h / 2);
  const b = toScreen(geo.rects[1].x + geo.rects[1].w / 2, geo.rects[1].y + geo.rects[1].h / 2);
  lines.push(`拖拽起终点（屏幕物理坐标）: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);

  // 用 PowerShell + user32 mouse_event 发 OS 级事件（不是 CDP）
  const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class M {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  public const uint LEFTDOWN = 0x0002, LEFTUP = 0x0004;
  public static void Down() { mouse_event(LEFTDOWN, 0, 0, 0, IntPtr.Zero); }
  public static void Up() { mouse_event(LEFTUP, 0, 0, 0, IntPtr.Zero); }
}
"@
[M]::SetCursorPos(${a.x}, ${a.y})
Start-Sleep -Milliseconds 120
[M]::Down()
Start-Sleep -Milliseconds 120
`;
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'pipe' });

  // 逐点移动（OS 级），30 步 → 真人速度
  const STEPS = 30;
  for (let i = 1; i <= STEPS; i++) {
    const p = i / STEPS;
    const x = Math.round(a.x + (b.x - a.x) * p);
    const y = Math.round(a.y + (b.y - a.y) * p);
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class N{[DllImport("user32.dll")]public static extern bool SetCursorPos(int X,int Y);}'; [N]::SetCursorPos(${x}, ${y})`],
      { stdio: 'pipe' });
    await sleep(20);
  }
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class O{[DllImport("user32.dll")]public static extern void mouse_event(uint f,uint dx,uint dy,uint d,IntPtr e);}'; [O]::mouse_event(0x0004,0,0,0,[IntPtr]::Zero)`],
    { stdio: 'pipe' });
  await sleep(900);

  const order = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
  lines.push(`OS 级真实拖拽后顺序: ${JSON.stringify(order)}  → ${order[0] === '真乙' ? '✅ 拖拽生效' : '❌ 未生效'}`);
  conn.close();
} catch (e) {
  lines.push('运行失败: ' + e.message);
} finally {
  try { app.kill(); } catch {}
  await sleep(400);
}

writeFileSync(resolve('tests/logs/diag-tab-drag-realinput.log'), lines.join('\n'), 'utf8');
console.log(lines.join('\n'));