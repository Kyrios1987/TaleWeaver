// 确定修复范围：哪些子元素该让出鼠标命中，才既修好拖拽又不动关闭按钮。
//
// 已确认机制（diag-tab-drag-mechanism-170）：
//   基线指针命中在 tab-title / tab-close / tab-icon / tab-inner 之间跳动 → 8 步 3/3 失败
//   .tab-inner * { pointer-events:none } → 命中恒为 tab-inner → 8 步 3/3 通过、6 步 3/3 通过
//
// 但 .tab-close 必须可点（点它关标签）。本脚本比三个范围：
//   R0 基线
//   R1 只让图标 + 圆点让出（标题与关闭钮仍接鼠标）
//   R2 除关闭钮外全部让出（标题也不接）
// 每个范围测 6 步 / 8 步各 3 次，并验证关闭按钮点击仍生效。
import { spawn } from 'node:child_process';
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

const tmp = mkdtempSync(join(tmpdir(), 'tw-scope-'));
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
  await sleep(1200);
  const skip = () => conn.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(x=>/开始|跳过|进入/.test(x.textContent)); if(b)b.click(); return true; })()`);
  await skip(); await sleep(400);
  const invoke = (m, p, b) => conn.evaluate(`(async () => window.__TAURI__.core.invoke('project_request', ${JSON.stringify({ method: m, path: p, body: b ?? null })}))()`);
  await invoke('POST', '/projects', { type: 'novel', title: '范甲' });
  await invoke('POST', '/projects', { type: 'novel', title: '范乙' });
  await invoke('POST', '/projects', { type: 'novel', title: '范丙' });
  await conn.send('Page.reload');
  await sleep(1800);
  await skip();
  await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 3`), '书架未列出', 15000);
  for (const n of ['范甲', '范乙', '范丙']) {
    await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(n)})).click()`);
    await sleep(700);
    await conn.evaluate(`document.querySelector('.tab-home').click()`);
    await sleep(350);
  }
  await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 3`), '标签未就位', 15000);

  const read = () => conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
  const resetOrder = async (want) => {
    const cur = await read();
    if (JSON.stringify(cur) === JSON.stringify(want)) return true;
    // 用页内合成拖拽把顺序理成 want（重复冒泡直到一致，最多 6 次）
    for (let k = 0; k < 6; k++) {
      const now = await read();
      if (JSON.stringify(now) === JSON.stringify(want)) return true;
      const i = now.findIndex((v, idx) => v !== want[idx]);
      const j = want.indexOf(now[i]);
      if (i < 0 || j < 0) return false;
      await conn.evaluate(`(() => {
        const tabs = [...document.querySelectorAll('.tab-item:not(.tab-home)')];
        const a = tabs[${i}], b = tabs[${j}];
        if (!a || !b) return false;
        const dt = new DataTransfer();
        a.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
        b.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        b.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        a.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
        return true;
      })()`);
      await sleep(220);
    }
    return JSON.stringify(await read()) === JSON.stringify(want);
  };
  const mouse = (type, x, y, extra = {}) => conn.send('Input.dispatchMouseEvent', {
    type, x: Math.round(x), y: Math.round(y), button: 'left',
    buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra,
  });
  const applyCss = (css) => conn.evaluate(`(() => {
    const old = document.getElementById('__scopeCss'); if (old) old.remove();
    if (!${JSON.stringify(css)}) return true;
    const s = document.createElement('style'); s.id = '__scopeCss';
    s.textContent = ${JSON.stringify(css)}; document.head.appendChild(s); return true;
  })()`);

  // 拖第 0 个到第 1 个上，返回是否真的换位
  const dragFirst = async (steps) => {
    await resetOrder(['范甲', '范乙', '范丙']);
    const rects = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }; })`);
    await mouse('mouseMoved', rects[0].x, rects[0].y, { buttons: 0 });
    await mouse('mousePressed', rects[0].x, rects[0].y);
    for (let i = 1; i <= steps; i++) {
      const p = i / steps;
      await mouse('mouseMoved', rects[0].x + (rects[1].x - rects[0].x) * p, rects[0].y + (rects[1].y - rects[0].y) * p);
      await sleep(20);
    }
    await mouse('mouseReleased', rects[1].x, rects[1].y);
    await sleep(420);
    const order = await read();
    return order[0] === '范乙';
  };

  const CASES = [
    ['R0 基线', ''],
    ['R1 图标+圆点让出', '.tab-icon,.tab-dot{pointer-events:none !important}'],
    ['R2 除关闭钮外全部让出', '.tab-inner > *:not(.tab-close){pointer-events:none !important}'],
  ];

  for (const [label, css] of CASES) {
    await applyCss(css);
    await sleep(220);
    const r6 = [], r8 = [];
    for (let k = 0; k < 3; k++) r6.push(await dragFirst(6) ? '翻转' : '未翻');
    for (let k = 0; k < 3; k++) r8.push(await dragFirst(8) ? '翻转' : '未翻');
    lines.push(`${label}: 6步 [${r6.join('/')}]  8步 [${r8.join('/')}]`);
  }

  // 关闭按钮可点性验证（在 R2 下）
  await applyCss('.tab-inner > *:not(.tab-close){pointer-events:none !important}');
  await sleep(200);
  const closeOk = await conn.evaluate(`(() => {
    const tab = [...document.querySelectorAll('.tab-item:not(.tab-home)')][0];
    const btn = tab?.querySelector('.tab-close');
    if (!btn) return { ok: false, why: 'no button' };
    const r = btn.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width/2, r.y + r.height/2);
    return {
      ok: hit === btn || btn.contains(hit),
      hitTag: hit ? String(hit.className?.baseVal ?? hit.className ?? hit.tagName) : 'none',
      before: document.querySelectorAll('.tab-item:not(.tab-home)').length,
    };
  })()`);
  lines.push(`关闭钮命中测试(R2): ${JSON.stringify(closeOk)}`);

  // 真实点击关闭钮，确认真能关
  const btnPos = await conn.evaluate(`(() => {
    const btn = [...document.querySelectorAll('.tab-item:not(.tab-home)')][0]?.querySelector('.tab-close');
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.x + r.width/2, y: r.y + r.height/2 };
  })()`);
  if (btnPos) {
    await mouse('mouseMoved', btnPos.x, btnPos.y, { buttons: 0 });
    await mouse('mousePressed', btnPos.x, btnPos.y);
    await mouse('mouseReleased', btnPos.x, btnPos.y);
    await sleep(1200);
    const left = await conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length`);
    lines.push(`真实点击关闭钮(R2): 关闭后剩余标签 = ${left}（期望 2）`);
  }

  conn.close();
} catch (e) {
  lines.push('运行失败: ' + e.message);
} finally {
  try { app.kill(); } catch {}
  await sleep(400);
}

writeFileSync(resolve('tests/logs/diag-tab-drag-scope.log'), lines.join('\n'), 'utf8');
console.log(lines.join('\n'));