// 深挖：1.7.0 标签拖拽为何在 dragover 后没有 drop（drag session 被取消）。
//
// 已确认（diag-tab-drag-attribution）：
//   1.6.0 同一序列 → 顺序翻转、收到 drop；1.7.0 → 顺序不变、无 drop。
// 本脚本只跑 1.7.0，逐帧取证：
//   - dragover 的 defaultPrevented（React onDragOver 是否生效）
//   - 每个 dragover 的命中元素与坐标
//   - dragleave / drop / dragend 的完整时序
//   - 拖拽源节点在过程中是否被替换（记录 nodeId = el.__probe）
//   - dataTransfer.effectAllowed / dropEffect 在 dragstart / dragover 时的值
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

const exe = resolve(process.argv[2] ?? 'src-tauri/target/release/TaleWeaver.exe');
const tmp = mkdtempSync(join(tmpdir(), 'tw-diag-drag2-'));
const port = await freePort();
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

try {
  await until(async () => {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); return r.ok; } catch { return false; }
  }, '调试端口未就绪', 30000);
  const conn = await cdp(port);
  await sleep(1200);
  const skipOnboard = () => conn.evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => /开始|跳过|进入/.test(x.textContent));
    if (b) b.click(); return true;
  })()`);
  await skipOnboard();
  await sleep(400);

  const invoke = (method, path, body) => conn.evaluate(`(async () => window.__TAURI__.core.invoke('project_request', ${JSON.stringify({ method, path, body: body ?? null })}))()`);
  await invoke('POST', '/projects', { type: 'novel', title: '探针甲' });
  await invoke('POST', '/projects', { type: 'novel', title: '探针乙' });
  await conn.send('Page.reload');
  await sleep(1800);
  await skipOnboard();
  await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 2`), '书架未列出', 15000);
  for (const name of ['探针甲', '探针乙']) {
    await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(name)})).click()`);
    await sleep(700);
    await conn.evaluate(`document.querySelector('.tab-home').click()`);
    await sleep(350);
  }
  await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '标签未就位', 15000);

  // 打标记：给每个 tab 盖 uid，便于判断节点是否被替换
  await conn.evaluate(`(() => {
    window.__log = [];
    window.__uids = new WeakMap();
    let n = 0;
    const uid = (el) => {
      if (!el || !el.nodeType || el.nodeType !== 1) return 'non-el';
      let v = window.__uids.get(el);
      if (!v) { v = 'el#' + (++n); window.__uids.set(el, v); }
      return v;
    };
    document.querySelectorAll('.tab-item').forEach(t => t.setAttribute('data-uid', uid(t)));
    const rec = (e) => {
      const t = e.target;
      window.__log.push({
        ev: e.type,
        prevented: e.defaultPrevented,
        target: (t && t.className ? String(t.className) : String(t && t.tagName)),
        uid: uid(t),
        srcUid: (() => { const s = document.querySelector('.tab-item[data-uid]'); return s ? s.getAttribute('data-uid') : null; })(),
        x: Math.round(e.clientX ?? -1), y: Math.round(e.clientY ?? -1),
        effectAllowed: e.dataTransfer ? e.dataTransfer.effectAllowed : null,
        dropEffect: e.dataTransfer ? e.dataTransfer.dropEffect : null,
        types: e.dataTransfer ? [...e.dataTransfer.types] : null,
        rigMiss: document.querySelector('.tab-item')?.isConnected,
        dpr: window.devicePixelRatio,
      });
    };
    // capture 阶段记录（defaultPrevented 在 capture 时还是 false，冒泡后才反映处理结果）
    for (const ev of ['dragstart','dragenter','dragover','dragleave','drop','dragend']) {
      document.addEventListener(ev, rec, true);
    }
    // 冒泡结束后再记一次 dragover 的最终 defaultPrevented
    document.addEventListener('dragover', (e) => {
      setTimeout(() => window.__log.push({ ev: 'dragover-settled', prevented: e.defaultPrevented, target: String(e.target?.className || '') }), 0);
    }, false);
    return true;
  })()`);

  const rects = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2), w: Math.round(r.width), h: Math.round(r.height) }; })`);
  const geo = await conn.evaluate(`(() => {
    const bar = document.querySelector('.tab-bar');
    const strip = document.querySelector('.tab-strip');
    const items = [...document.querySelectorAll('.tab-item')];
    return {
      bar: bar ? { h: bar.getBoundingClientRect().height, overflow: getComputedStyle(bar).overflow } : null,
      strip: strip ? { overflowX: getComputedStyle(strip).overflowX, scrollW: strip.scrollWidth, clientW: strip.clientWidth } : null,
      items: items.map(t => {
        const r = t.getBoundingClientRect();
        const cs = getComputedStyle(t);
        return { x: Math.round(r.x), w: Math.round(r.width), ml: cs.marginLeft, z: cs.zIndex, pos: cs.position, pe: cs.pointerEvents };
      }),
    };
  })()`);
  console.log('几何:', JSON.stringify(geo));
  console.log('中心点:', JSON.stringify(rects));

  const mouse = (type, x, y, extra = {}) => conn.send('Input.dispatchMouseEvent', {
    type, x: Math.round(x), y: Math.round(y), button: 'left',
    buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra,
  });
  await mouse('mouseMoved', rects[0].x, rects[0].y, { buttons: 0 });
  await mouse('mousePressed', rects[0].x, rects[0].y);
  for (let i = 1; i <= 10; i++) {
    const x = rects[0].x + (rects[1].x - rects[0].x) * (i / 10);
    await mouse('mouseMoved', x, rects[0].y);
    await sleep(60);
  }
  await mouse('mouseReleased', rects[1].x, rects[1].y);
  await sleep(700);

  const log = await conn.evaluate(`window.__log.filter(e => e.ev !== 'dragover' || true)`);
  console.log('\n=== 事件时序 ===');
  for (const e of log) {
    if (e.ev === 'dragover' || e.ev === 'dragenter' || e.ev === 'dragover-settled') {
      console.log(`${e.ev.padEnd(18)} prevented=${String(e.prevented).padEnd(5)} target=${(e.target||'').slice(0,28).padEnd(28)} @${e.x},${e.y} effect=${e.effectAllowed} drop=${e.dropEffect}`);
    } else {
      console.log(`${e.ev.padEnd(18)} prevented=${String(e.prevented).padEnd(5)} target=${(e.target||'').slice(0,28).padEnd(28)} @${e.x},${e.y} types=${JSON.stringify(e.types)}`);
    }
  }
  console.log('\n命中元素探测（拖拽终点）:');
  console.log(await conn.evaluate(`(() => {
    const { x, y } = ${JSON.stringify(rects[1])};
    const els = document.elementsFromPoint(x, y).slice(0, 6).map(el => String(el.className || el.tagName));
    return els;
  })()`));
  console.log('拖后顺序:', JSON.stringify(await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`)));
  conn.close();
} finally {
  try { app.kill(); } catch {}
  await sleep(500);
}