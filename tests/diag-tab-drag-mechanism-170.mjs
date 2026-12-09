// 机制验证：1.7.0 标签拖拽阈值减半，是否因为 .tab-inner 内多个子元素造成命中目标抖动。
//
// 证据链：
//   · diag-tab-drag-matrix-170：gap 16/30/50 结果完全相同 → 不是时序
//   · diag-tab-drag-threshold-170：1.6.0 阈值 ≈20px/步，1.7.0 ≈11px/步（差近一倍）
//   · diag-tab-drag-trace-170：失败态只有 2 个 dragover、无 dragenter、无 drop；
//     成功态指针依次命中 tab-title → tab-close → tab-inner → svg → tab-dot → tab-title
//
// 假设：1.7.0 每个标签内部有 svg/圆点/标题/关闭钮多个可命中元素，CDP 大步进跳跃时
// 指针在子元素间频繁进出，dragenter/dragleave 风暴打断了拖拽会话。1.6.0 的标签
// 子元素更少、且鼠标走过的子元素序列更短，所以容忍大步进。
//
// 验证：在 1.7.0 页面上注入 `.tab-inner * { pointer-events: none }`（让命中目标
// 永远是 .tab-item 根），重跑 8 步。若通过 → 机制确认，且这是产品侧的可修项
// （装饰性图标/圆点本不该吃掉鼠标命中）。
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

const tmp = mkdtempSync(join(tmpdir(), 'tw-mech-'));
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
  await invoke('POST', '/projects', { type: 'novel', title: '机甲' });
  await invoke('POST', '/projects', { type: 'novel', title: '机乙' });
  await conn.send('Page.reload');
  await sleep(1800);
  await skip();
  await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 2`), '书架未列出', 15000);
  for (const n of ['机甲', '机乙']) {
    await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(n)})).click()`);
    await sleep(700);
    await conn.evaluate(`document.querySelector('.tab-home').click()`);
    await sleep(350);
  }
  await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '标签未就位', 15000);

  const read = () => conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
  const resetOrder = async () => {
    if ((await read())[0] === '机甲') return;
    await conn.evaluate(`(() => {
      const tabs = [...document.querySelectorAll('.tab-item:not(.tab-home)')];
      const [a, b] = tabs; const dt = new DataTransfer();
      a.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      b.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      b.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      a.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
    })()`);
    await sleep(250);
  };
  const mouse = (type, x, y, extra = {}) => conn.send('Input.dispatchMouseEvent', {
    type, x: Math.round(x), y: Math.round(y), button: 'left',
    buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra,
  });

  const applyCss = (css) => conn.evaluate(`(() => {
    const old = document.getElementById('__mechCss'); if (old) old.remove();
    if (!${JSON.stringify(css)}) return true;
    const s = document.createElement('style'); s.id = '__mechCss';
    s.textContent = ${JSON.stringify(css)}; document.head.appendChild(s); return true;
  })()`);

  // 记录一次拖拽中指针命中过的元素序列（用于对比子元素抖动程度）
  const dragAndTrace = async (steps) => {
    await resetOrder();
    const rects = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }; })`);
    const hits = [];
    await mouse('mouseMoved', rects[0].x, rects[0].y, { buttons: 0 });
    await mouse('mousePressed', rects[0].x, rects[0].y);
    for (let i = 1; i <= steps; i++) {
      const p = i / steps;
      const x = rects[0].x + (rects[1].x - rects[0].x) * p;
      const y = rects[0].y + (rects[1].y - rects[0].y) * p;
      await mouse('mouseMoved', x, y);
      await sleep(20);
      const hit = await conn.evaluate(`(() => {
        const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
        return el ? String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || el.tagName) : 'none';
      })()`);
      hits.push(hit);
    }
    await mouse('mouseReleased', rects[1].x, rects[1].y);
    await sleep(450);
    const order = await read();
    return { flipped: order[0] === '机乙', hits };
  };

  const cases = [
    ['基线（无覆盖）', ''],
    ['子元素不接鼠标 .tab-inner * {pointer-events:none}', '.tab-inner *{pointer-events:none !important}'],
  ];

  for (const [label, css] of cases) {
    await applyCss(css);
    await sleep(200);
    const out = [];
    for (let k = 0; k < 3; k++) {
      const r = await dragAndTrace(8);
      out.push(r.flipped ? '翻转' : '未翻');
      if (k === 0) lines.push(`${label} 指针命中序列(8步): ${r.hits.join(' → ')}`);
      await sleep(300);
    }
    lines.push(`${label}: 8 步 3 次 → ${out.join(' / ')}`);
  }

  // 再验一次 6 步（更粗步进）确认改善幅度
  await applyCss('.tab-inner *{pointer-events:none !important}');
  await sleep(200);
  const out6 = [];
  for (let k = 0; k < 3; k++) { const r = await dragAndTrace(6); out6.push(r.flipped ? '翻转' : '未翻'); await sleep(300); }
  lines.push(`子元素不接鼠标: 6 步 3 次 → ${out6.join(' / ')}`);

  conn.close();
} catch (e) {
  lines.push('运行失败: ' + e.message);
} finally {
  try { app.kill(); } catch {}
  await sleep(400);
}

writeFileSync(resolve('tests/logs/diag-tab-drag-mechanism.log'), lines.join('\n'), 'utf8');
console.log(lines.join('\n'));