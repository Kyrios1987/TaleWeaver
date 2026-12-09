// 归因矩阵：1.7.0 #13 标签新样式中，哪一处让 HTML5 拖拽变脆（drop 不触发）。
//
// 已知：同一段 CDP 鼠标序列（8 步 × 50ms）
//   1.6.0 正式包 → 顺序翻转、收到 drop（PASS）
//   1.7.0 构建   → 顺序不变、无 drop（FAIL）
//   1.7.0 用 10 步 × 60ms → 通过（时序敏感）
//
// 本脚本只跑 1.7.0，在页面里注入不同 CSS 覆盖，各试 2 次，看哪个变体把成功率拉回来：
//   V0 基线（不覆盖）
//   V1 关掉 .drag-over 的内阴影（排除每帧重绘）
//   V2 margin-left 归零（排除 -7px 叠压导致命中元素频繁切换）
//   V3 关掉 ::after / ::before 两个伪元素（排除 mask-box-image / border-image）
//   V4 tab-strip overflow 可见（排除滚动容器裁剪）
//   V5 V2 + V3 同时
//
// 用法：node tests/diag-tab-drag-variants-170.mjs > 见 stdout（写文件更稳）
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const LOG = [];
const say = (s) => { LOG.push(s); };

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

const VARIANTS = [
  ['V0 基线', ''],
  ['V1 关 drag-over 内阴影', '.tab-item.drag-over .tab-inner{box-shadow:none !important}'],
  ['V2 去掉 -7px 叠压', '.tab-item{margin-left:0 !important} .tab-item:first-child{margin-left:0 !important}'],
  ['V3 关伪元素形状', '.tab-item::after,.tab-item::before{display:none !important}'],
  ['V4 strip overflow 可见', '.tab-strip{overflow:visible !important} .tab-bar{overflow:visible !important}'],
  ['V5 V2+V3', '.tab-item{margin-left:0 !important} .tab-item::after,.tab-item::before{display:none !important}'],
];

const exe = resolve('src-tauri/target/release/TaleWeaver.exe');
const tmp = mkdtempSync(join(tmpdir(), 'tw-diag-var-'));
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
  await invoke('POST', '/projects', { type: 'novel', title: '矩阵甲' });
  await invoke('POST', '/projects', { type: 'novel', title: '矩阵乙' });
  await conn.send('Page.reload');
  await sleep(1800);
  await skipOnboard();
  await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 2`), '书架未列出', 15000);
  for (const name of ['矩阵甲', '矩阵乙']) {
    await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(name)})).click()`);
    await sleep(700);
    await conn.evaluate(`document.querySelector('.tab-home').click()`);
    await sleep(350);
  }
  await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '标签未就位', 15000);

  const mouse = (type, x, y, extra = {}) => conn.send('Input.dispatchMouseEvent', {
    type, x: Math.round(x), y: Math.round(y), button: 'left',
    buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra,
  });

  // 统一拖拽例程：QA 口径 8 步 × 50ms
  const dragOnce = async (steps, gap) => {
    const rects = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2) }; })`);
    await conn.evaluate(`window.__dropSeen = 0; if (!window.__dropHooked) { window.__dropHooked = 1; document.addEventListener('drop', () => { window.__dropSeen++; }, true); }`);
    await mouse('mouseMoved', rects[0].x, rects[0].y, { buttons: 0 });
    await mouse('mousePressed', rects[0].x, rects[0].y);
    for (let i = 1; i <= steps; i++) {
      const x = rects[0].x + (rects[1].x - rects[0].x) * (i / steps);
      await mouse('mouseMoved', x, rects[0].y);
      await sleep(gap);
    }
    await mouse('mouseReleased', rects[1].x, rects[1].y);
    await sleep(600);
    const order = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
    const drops = await conn.evaluate(`window.__dropSeen`);
    return { order, drops };
  };

  for (const [label, css] of VARIANTS) {
    // 应用/清除 CSS 覆盖
    await conn.evaluate(`(() => {
      const old = document.getElementById('__varCss');
      if (old) old.remove();
      const s = document.createElement('style');
      s.id = '__varCss';
      s.textContent = ${JSON.stringify(css)};
      document.head.appendChild(s);
      return true;
    })()`);
    await sleep(200);
    // 保证顺序复位为 [甲, 乙]
    const cur = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
    if (cur[0] !== '矩阵甲') {
      await dragOnce(10, 60); // 复位拖动慢一点，确保成功
      await sleep(300);
    }
    const results = [];
    for (let k = 0; k < 2; k++) {
      const before = await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
      const r = await dragOnce(8, 50);
      const flipped = JSON.stringify(r.order) !== JSON.stringify(before);
      results.push({ flipped, drops: r.drops, order: r.order });
      if (!flipped) {
        // 没翻，再慢速拖一次复位（若已翻则下次循环前复位）
        await dragOnce(10, 60);
      } else {
        await dragOnce(10, 60);
      }
      await sleep(300);
    }
    say(`${label}: ${results.map(r => (r.flipped ? '翻转' : '未翻') + `(drop=${r.drops})`).join(' / ')}`);
  }
} catch (e) {
  say(`运行失败: ${e.message}`);
} finally {
  try { app.kill(); } catch {}
  await sleep(400);
}

writeFileSync(resolve('.tmp/diag-variants.txt'), LOG.join('\n'), 'utf8');
console.log(LOG.join('\n'));