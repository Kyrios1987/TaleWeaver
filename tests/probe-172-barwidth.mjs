// 定性探针：①真实容器条宽 9px vs 10px ②thumb 出现 0.78（hover 态）的原因
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

const EXE = resolve('release/portable-1.7.2/TaleWeaver.exe');
const freePort = async () => { const s = createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; };
const port = await freePort();
const dataDir = mkdtempSync(join(tmpdir(), 'probe-d-'));
const profileDir = mkdtempSync(join(tmpdir(), 'probe-p-'));

// 先拉起进程，再连 CDP —— 顺序不能反（反了永远连不上，报 cdp 超时）
const child = spawn(EXE, [], { env: { ...process.env, TALEWEAVER_DATA_DIR: dataDir, WEBVIEW2_USER_DATA_FOLDER: profileDir, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` }, stdio: 'ignore', windowsHide: true });

const conn = await (async () => {
  for (let i = 0; i < 100; i++) {
    try {
      const l = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const t = l.find((x) => x.type === 'page');
      if (t) {
        const ws = new WebSocket(t.webSocketDebuggerUrl);
        await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
        let seq = 0; const pend = new Map();
        ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
        const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pend.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
        const evaluate = async (e) => {
          const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
          if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? 'eval err');
          return r.result?.result?.value;
        };
        return { send, evaluate };
      }
    } catch {}
    await sleep(250);
  }
  throw new Error('cdp');
})();

const child2 = child; // 避免后面的 spawn 重复启动
await sleep(1800);

const ipc = (m, p, b = null) => conn.evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${JSON.stringify(m)}, path: ${JSON.stringify(p)}, body: ${JSON.stringify(b)} })`);
await conn.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(x=>/开始创作|跳过/.test(x.textContent)); if(b)b.click(); return true; })()`);
await sleep(600);
const proj = await ipc('POST', '/projects', { type: 'novel', title: '探针条宽' });
const pid = proj.id;
const det = await ipc('GET', `/projects/${pid}`);
const doc = det.documents[0].id;
let gen = (await ipc('GET', `/projects/${pid}/documents/${doc}`)).generation;
const lines = Array.from({ length: 80 }, (_, i) => `第 ${i} 段，用来撑高正文区。`);
await ipc('PUT', `/projects/${pid}/documents/${doc}/work`, { generation: gen, operationId: randomUUID(), document: { schema_version: 1, document_id: doc, nodes: lines.map((t, i) => ({ id: `p${i}`, type: 'paragraph', content: [{ text: t }] })) } });
await conn.send('Page.reload');
await sleep(2200);
await conn.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(x=>/开始创作|跳过/.test(x.textContent)); if(b)b.click(); return true; })()`);
await sleep(500);
await conn.evaluate(`(() => { const c=[...document.querySelectorAll('.shelf-card')].find(el=>el.textContent.includes('探针条宽')); if(c)c.click(); return !!c; })()`);
await sleep(1500);

const r = await conn.evaluate(`(() => {
  const res = { dpr: window.devicePixelRatio, innerW: window.innerWidth, outerW: window.outerWidth };
  // ① 条宽精度：对每个真实可滚容器同时给「整数差」与「小数矩形差」
  res.containers = [...document.querySelectorAll('*')].filter(e => {
    const cs = getComputedStyle(e);
    return (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && e.scrollHeight > e.clientHeight + 1
      && e.getBoundingClientRect().width > 200 && e.getBoundingClientRect().height > 140;
  }).map(e => {
    const rect = e.getBoundingClientRect();
    const cs = getComputedStyle(e);
    const pL = parseFloat(cs.paddingLeft), pR = parseFloat(cs.paddingRight);
    const bL = parseFloat(cs.borderLeftWidth), bR = parseFloat(cs.borderRightWidth);
    // 高精度条宽 = 边框盒宽 - 左右内边距/边框 - 内容盒宽
    // content 宽精确值可用一个 width:100% 的子元素量出来（child 在 content box 内）
    const probe = document.createElement('div');
    probe.style.cssText = 'width:100%;height:1px;display:block';
    e.appendChild(probe);
    const contentW = probe.getBoundingClientRect().width;
    probe.remove();
    return {
      cls: (typeof e.className === 'string' ? e.className : e.tagName).slice(0, 30),
      offsetDiff: e.offsetWidth - e.clientWidth,
      rectW: +rect.width.toFixed(3),
      clientW: e.clientWidth,
      offsetW: e.offsetWidth,
      contentW: +contentW.toFixed(3),
      computedBarW: getComputedStyle(e, '::-webkit-scrollbar').width,
      calcBarW: +(rect.width - bL - bR - pL - pR - contentW).toFixed(3),
    };
  });
  // ② thumb 0.78 的来源：逐元素读 thumb 色 + 是否 matches(':hover')
  res.thumbs = [...document.querySelectorAll('*')].filter(e => {
    const cs = getComputedStyle(e);
    return (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && e.offsetWidth - e.clientWidth > 0;
  }).map(e => ({
    cls: (typeof e.className === 'string' ? e.className : e.tagName).slice(0, 30),
    thumb: getComputedStyle(e, '::-webkit-scrollbar-thumb').backgroundColor,
    hover: e.matches(':hover'),
    active: e.matches(':active'),
    focus: e === document.activeElement,
  }));
  // ③ 鼠标位置（hover 有可能来自鼠标恰好停在那）
  res.mouse = { el: document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2)?.className };
  return res;
})()`);

console.log(JSON.stringify(r, null, 2));
child.kill();
await sleep(600);
try { rmSync(dataDir, { recursive: true, force: true }); rmSync(profileDir, { recursive: true, force: true }); } catch {}
process.exit(0);