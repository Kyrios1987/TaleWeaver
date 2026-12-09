// 判别性诊断：qa-window-chrome-140 第 8 段「标签拖拽排序」FAIL 的归因。
//
// 两种可能：
//   A. 产品缺陷 —— 1.7.0 #13 把标签改成 div + 伪元素形状底后，HTML5 拖拽真的坏了
//   B. 脚本构造问题 —— CDP Input.dispatchMouseEvent 合成鼠标事件在 Chromium 里
//      本来就不一定能启动原生 HTML5 drag（需要 OS 级 drag controller）
//
// 判别方法（交叉 2×2）：
//   1. 同一段 CDP 鼠标拖拽序列 → 1.6.0 正式包 vs 1.7.0 构建
//      两者都失败 = B（构造问题）；只有 1.7.0 失败 = A（产品缺陷）
//   2. 页内直接派发 dragstart/dragover/drop（DataTransfer 真实构造）→ 两个 exe 都跑
//      验 React 处理器本身是否完好（这条不依赖浏览器原生拖拽启动）
//
// 用法：node tests/diag-tab-drag-attribution.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const EXES = [
  { label: '1.6.0 正式包', path: resolve('release/portable-1.6.0/TaleWeaver.exe') },
  { label: '1.7.0 构建', path: resolve('src-tauri/target/release/TaleWeaver.exe') },
];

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

function connect(port) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/x`);
    rej(new Error('placeholder'));
  });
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

async function run(exe) {
  const tmp = mkdtempSync(join(tmpdir(), 'tw-diag-drag-'));
  const port = await freePort();
  const app = spawn(exe.path, [], {
    windowsHide: true,
    env: {
      ...process.env,
      TALEWEAVER_DATA_DIR: join(tmp, 'projects'),
      WEBVIEW2_USER_DATA_FOLDER: join(tmp, 'profile'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`,
    },
  });
  const out = { exe: exe.label };
  try {
    await until(async () => {
      try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); return r.ok; } catch { return false; }
    }, '调试端口未就绪', 30000);
    const conn = await cdp(port);
    await sleep(1200);

    // 跳过引导（若出现）
    await conn.evaluate(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => /开始|跳过|进入/.test(x.textContent));
      if (b) b.click();
      return true;
    })()`);
    await sleep(500);

    const invoke = async (method, path, body) => conn.evaluate(`(async () => {
      const r = await window.__TAURI__.core.invoke('project_request', ${JSON.stringify({
        method, path, body: body ?? null,
      })});
      return r;
    })()`);

    await invoke('POST', '/projects', { type: 'novel', title: '诊断甲' });
    await invoke('POST', '/projects', { type: 'novel', title: '诊断乙' });
    await conn.send('Page.reload');
    await sleep(1800);
    await conn.evaluate(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => /开始|跳过|进入/.test(x.textContent));
      if (b) b.click();
      return true;
    })()`);
    await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 2`), '书架未列出项目', 15000);

    for (const name of ['诊断甲', '诊断乙']) {
      await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(name)})).click()`);
      await sleep(700);
      await conn.evaluate(`document.querySelector('.tab-home').click()`);
      await sleep(350);
    }
    await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '两标签未就位', 15000);

    const read = () => conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
    out.orderBefore = await read();

    // —— 实验一：CDP 合成鼠标拖拽 ——
    const rects = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })`);
    const mouse = (type, x, y, extra = {}) => conn.send('Input.dispatchMouseEvent', {
      type, x: Math.round(x), y: Math.round(y), button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra,
    });
    // 记录页内是否收到 dragstart
    await conn.evaluate(`(() => {
      window.__dragLog = [];
      for (const ev of ['dragstart','dragover','drop','dragend']) {
        document.addEventListener(ev, (e) => {
          window.__dragLog.push({ ev, target: e.target?.className || e.target?.tagName });
        }, true);
      }
      return true;
    })()`);
    await mouse('mouseMoved', rects[0].x, rects[0].y, { buttons: 0 });
    await mouse('mousePressed', rects[0].x, rects[0].y);
    for (let i = 1; i <= 8; i++) {
      const x = rects[0].x + (rects[1].x - rects[0].x) * (i / 8);
      await mouse('mouseMoved', x, rects[0].y);
      await sleep(50);
    }
    await mouse('mouseReleased', rects[1].x, rects[1].y);
    await sleep(600);
    out.orderAfterCdpDrag = await read();
    out.dragEvents = await conn.evaluate(`window.__dragLog`);

    // —— 实验二：页内直接派发 HTML5 拖拽（DataTransfer 真造） ——
    out.orderAfterSyntheticDrag = await conn.evaluate(`(() => {
      const tabs = [...document.querySelectorAll('.tab-item:not(.tab-home)')];
      if (tabs.length < 2) return 'insufficient';
      const [a, b] = tabs;
      const dt = new DataTransfer();
      a.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      b.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      b.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      a.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return [...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent);
    })()`);
    await sleep(300);
    out.orderAfterSyntheticSettled = await read();

    // 结构取证
    out.structure = await conn.evaluate(`(() => {
      const tabs = [...document.querySelectorAll('.tab-item:not(.tab-home)')];
      return tabs.map(t => ({
        tag: t.tagName,
        draggable: t.getAttribute('draggable'),
        dragRegion: t.getAttribute('data-tauri-drag-region'),
        childTag: t.firstElementChild?.tagName,
      }));
    })()`);
    conn.close();
  } finally {
    try { app.kill(); } catch {}
    await sleep(600);
  }
  return out;
}

for (const exe of EXES) {
  try {
    const r = await run(exe);
    console.log(`\n===== ${r.exe} =====`);
    console.log('拖前顺序      :', JSON.stringify(r.orderBefore));
    console.log('CDP 鼠标拖后  :', JSON.stringify(r.orderAfterCdpDrag));
    console.log('页内合成的拖后:', JSON.stringify(r.orderAfterSyntheticDrag), '→ 稳定后', JSON.stringify(r.orderAfterSyntheticSettled));
    console.log('捕获到的拖拽事件:', JSON.stringify(r.dragEvents));
    console.log('标签结构      :', JSON.stringify(r.structure));
  } catch (e) {
    console.log(`\n===== ${exe.label} ===== 运行失败: ${e.message}`);
  }
}