// 坐标系校准：先算出「CSS 坐标 → 屏幕物理坐标」的正确映射，再谈拖拽成败。
//
// 上一轮 diag-tab-drag-realinput-170 报「未生效」，但很可能是坐标算错：
//   setPosition 用 Physical(100,100)，而 window.screenX 读到 256（CSS px）。
//   我按 (screenX + cssX) * dpr 换算 → 偏差可能 ~350px，鼠标落到了标签外。
//
// 本脚本先做三件事：
//   1. 读 window.screenX/screenY、outerWidth/Height、devicePixelRatio
//   2. 用 CDP 读物理窗口矩形（Win32 GetWindowRect 口径经 Rust 命令或 screencap 对照）
//   3. 用「CDP 发一次真实 hovered 元素探测」反推：在推测坐标上 elementFromPoint 是谁
// 校准出正确 offset 后，再用 OS 级输入重试。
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

const tmp = mkdtempSync(join(tmpdir(), 'tw-cal-'));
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
  await invoke('POST', '/projects', { type: 'novel', title: '校甲' });
  await invoke('POST', '/projects', { type: 'novel', title: '校乙' });
  await conn.send('Page.reload');
  await sleep(2000);
  await skip();
  await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 2`), '书架未列出', 15000);
  for (const n of ['校甲', '校乙']) {
    await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(n)})).click()`);
    await sleep(800);
    await conn.evaluate(`document.querySelector('.tab-home').click()`);
    await sleep(400);
  }
  await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '标签未就位', 15000);

  // 把窗口放到一个干净位置
  await conn.evaluate(`window.__TAURI__.window.getCurrentWindow().setPosition({ type: 'Physical', x: 200, y: 150 })`).catch(async () => {
    await conn.evaluate(`window.__TAURI__.window.getCurrentWindow().setPosition(new window.__TAURI__.dpi.PhysicalPosition(200,150))`).catch(() => {});
  });
  await sleep(800);

  const env = await conn.evaluate(`(() => ({
    screenX: window.screenX, screenY: window.screenY,
    outerW: window.outerWidth, outerH: window.outerHeight,
    innerW: window.innerWidth, innerH: window.innerHeight,
    dpr: window.devicePixelRatio,
    scrollX: window.scrollX, scrollY: window.scrollY,
  }))()`);
  lines.push('浏览器视点: ' + JSON.stringify(env));

  // 用 Win32 读该进程真实窗口矩形（物理像素）
  const pid = app.pid;
  const psWin = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class W {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L,T,R,B; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr FindWindow(string c, string n);
}
"@
$h = [W]::FindWindow($null, "TaleWeaver · 故事编织者")
if ($h -eq [IntPtr]::Zero) { "NOTFOUND" } else {
  $r = New-Object W+RECT
  [void][W]::GetWindowRect($h, [ref]$r)
  "$($r.L),$($r.T),$($r.R),$($r.B)"
}
`;
  let winRect = 'unknown';
  try {
    winRect = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psWin], { encoding: 'utf8' }).trim();
  } catch (e) { winRect = 'ERR ' + e.message.slice(0, 80); }
  lines.push(`Win32 GetWindowRect(物理): ${winRect}`);

  // 反推：假设窗口客户区原点在物理 (L, T)，CSS 原点 = L/dpr 吗？
  // Chrome/WebView2 的 window.screenX 是 CSS px = 物理 X / dpr（多屏混合 DPI 时不同）。
  const [L, T] = winRect.includes(',') ? winRect.split(',').map(Number) : [0, 0];
  const dpr = env.dpr;
  lines.push(`推算: CSS screenX=${env.screenX} × dpr=${dpr} = ${env.screenX * dpr} 物理，Win32 L=${L}`);
  lines.push(`      CSS screenY=${env.screenY} × dpr=${dpr} = ${env.screenY * dpr} 物理，Win32 T=${T}`);

  const rects = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })`);
  lines.push('标签 CSS 矩形: ' + JSON.stringify(rects));

  // 正确映射：物理 = (L + cssX * dpr, T + cssY * dpr)
  const mapPhys = (cx, cy) => ({ x: Math.round(L + cx * dpr), y: Math.round(T + cy * dpr) });
  const a = mapPhys(rects[0].x + rects[0].w / 2, rects[0].y + rects[0].h / 2);
  const b = mapPhys(rects[1].x + rects[1].w / 2, rects[1].y + rects[1].h / 2);
  lines.push(`校准后拖拽起终点: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);

  // 先用 CDP 在该屏幕坐标上做命中验证（把物理→CSS 反算，看 elementFromPoint 是不是标签）
  const back = (px, py) => ({ x: (px - L) / dpr, y: (py - T) / dpr });
  const ca = back(a.x, a.y);
  const hit = await conn.evaluate(`(() => {
    const el = document.elementFromPoint(${ca.x.toFixed(1)}, ${ca.y.toFixed(1)});
    return el ? String(el.className?.baseVal ?? el.className ?? el.tagName) : 'none';
  })()`);
  lines.push(`命中校验: 物理(${a.x},${a.y}) → CSS(${ca.x.toFixed(1)},${ca.y.toFixed(1)}) → ${hit}`);

  // OS 级真实拖拽
  const psDown = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class MD {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
}
"@
[MD]::SetCursorPos(${a.x}, ${a.y})
Start-Sleep -Milliseconds 150
[MD]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 150
`;
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psDown], { stdio: 'pipe' });

  const psMove = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class MM { [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); }
"@
`;
  const STEPS = 30;
  const pts = [];
  for (let i = 1; i <= STEPS; i++) {
    const p = i / STEPS;
    pts.push(`${Math.round(a.x + (b.x - a.x) * p)},${Math.round(a.y + (b.y - a.y) * p)}`);
  }
  const psMoves = psMove + pts.map(pt => { const [x, y] = pt.split(','); return `[MM]::SetCursorPos(${x}, ${y}); Start-Sleep -Milliseconds 18`; }).join('\n');
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psMoves], { stdio: 'pipe' });

  const psUp = `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class MU{[DllImport("user32.dll")]public static extern void mouse_event(uint f,uint dx,uint dy,uint d,IntPtr e);}'; [MU]::mouse_event(0x0004,0,0,0,[IntPtr]::Zero)`;
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psUp], { stdio: 'pipe' });
  await sleep(1000);

  const order = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
  lines.push(`OS 级真实拖拽结果: ${JSON.stringify(order)} → ${order[0] === '校乙' ? '✅ 拖拽生效' : '❌ 未生效'}`);
  conn.close();
} catch (e) {
  lines.push('运行失败: ' + e.message + '\n' + (e.stack || '').split('\n').slice(0, 4).join('\n'));
} finally {
  try { app.kill(); } catch {}
  await sleep(400);
}

writeFileSync(resolve('tests/logs/diag-tab-drag-realinput2.log'), lines.join('\n'), 'utf8');
console.log(lines.join('\n'));