// 最小可达性测试：OS 级鼠标输入（SetCursorPos + mouse_event）能否真正打到应用窗口。
//
// 之前的真实输入实验失败可能有两个原因，必须先分清：
//   A. 拖拽真的不行（产品问题）
//   B. OS 级合成输入根本没落到应用窗口（测试环境/焦点/坐标问题）
//
// 做法：不测拖拽，改测一个最简单的、纯点击就能观测到 DOM 变化的目标 ——
// 书架作品卡片。OS 级点一下卡片，若进入写作页 → 输入可达，前面的失败属 A；
// 若无反应 → 输入不可达，前面的结论无效，改用 CDP 证据 + 请用户手验。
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

const tmp = mkdtempSync(join(tmpdir(), 'tw-reach-'));
const port = await freePort();
const exe = resolve('src-tauri/target/release/TaleWeaver.exe');
const app = spawn(exe, [], {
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
  await invoke('POST', '/projects', { type: 'novel', title: '可达性测试' });
  await conn.send('Page.reload');
  await sleep(2000);
  await skip();
  await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 1`), '书架无卡片', 15000);

  // 记录全局点击，用于判定 OS 事件是否到达渲染层
  await conn.evaluate(`(() => {
    window.__clicks = [];
    document.addEventListener('mousedown', e => window.__clicks.push({ t: 'down', x: e.clientX, y: e.clientY, target: String(e.target?.className ?? e.target?.tagName) }), true);
    document.addEventListener('click', e => window.__clicks.push({ t: 'click', x: e.clientX, y: e.clientY, target: String(e.target?.className ?? e.target?.tagName) }), true);
    return true;
  })()`);

  const env = await conn.evaluate(`(() => ({ screenX: window.screenX, screenY: window.screenY, dpr: window.devicePixelRatio }))()`);
  const card = await conn.evaluate(`(() => { const c = document.querySelector('.shelf-card'); const r = c.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2, tag: c.className }; })()`);
  lines.push('视点: ' + JSON.stringify(env) + ' 卡片CSS中心: ' + JSON.stringify(card));

  // 候选映射 A：物理 = (screenX + cssX) * dpr
  const mapA = { x: Math.round((env.screenX + card.x) * env.dpr), y: Math.round((env.screenY + card.y) * env.dpr) };
  lines.push('映射A (screenX+css)*dpr = ' + JSON.stringify(mapA));

  // 让窗口置前并聚焦
  await conn.evaluate(`window.__TAURI__.window.getCurrentWindow().setFocus()`).catch(() => {});
  await sleep(400);

  // OS 级点击
  const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class OS {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
}
"@
[OS]::SetCursorPos(${mapA.x}, ${mapA.y})
Start-Sleep -Milliseconds 200
"cursor=$([OS]::SetCursorPos(${mapA.x}, ${mapA.y}))"
[OS]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 60
[OS]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 200
`;
  const psOut = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8' }).trim();
  lines.push('PowerShell 输出: ' + psOut);
  await sleep(900);

  const clicks = await conn.evaluate(`window.__clicks`);
  lines.push('渲染层收到的点击: ' + JSON.stringify(clicks));
  const inProject = await conn.evaluate(`Boolean(document.querySelector('.editor') || document.querySelector('.writing-root'))`);
  const tabs = await conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length`);
  lines.push(`结果: 进入写作页=${inProject} 作品标签数=${tabs}`);

  if (clicks.length === 0) {
    lines.push('');
    lines.push('判定：OS 级合成输入**未到达应用渲染层**（渲染层 0 次点击）。');
    lines.push('→ 之前 diag-tab-drag-realinput 的「未生效」结论作废，不能作为产品缺陷证据。');
    lines.push('→ 需改为：CDP 证据（已量化）+ 请用户真人手验。');
  } else {
    lines.push('');
    lines.push('判定：OS 级输入可达渲染层。若此时仍未进入写作页，说明坐标落点不对。');
  }
  conn.close();
} catch (e) {
  lines.push('运行失败: ' + e.message);
} finally {
  try { app.kill(); } catch {}
  await sleep(400);
}

writeFileSync(resolve('tests/logs/diag-os-input-reachability.log'), lines.join('\n'), 'utf8');
console.log(lines.join('\n'));