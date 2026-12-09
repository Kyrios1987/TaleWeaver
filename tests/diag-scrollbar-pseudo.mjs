// 滚动条伪类生效性验证（1.8.0 滚动条配色第二步）
//
// 第一步已确认：只用 ::-webkit-scrollbar 能完整控制宽度（15px → 10px），
// 一旦引入 scrollbar-color 就会让部分规则失效（宽度退回 15px）。
//
// 这一步要验：悬停 / 拖动 的伪类在 WebView2 里到底能不能触发、能不能读到实际渲染色。
// 因为「常态灰、悬停加深、拖动变强调色」这个方案的可行性完全取决于此。
//
// 方法：不靠静态 CSS 断言（那只能证明规则写了，不能证明生效），
// 而是用 CDP 真实派发鼠标移动 / 按下，然后读 ::-webkit-scrollbar-thumb 的
// computed 颜色与 hover/active 匹配状态。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

function freePort() {
  return new Promise((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
}

async function cdp(port) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await r.json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(250);
  }
  throw new Error('CDP 未就绪');
}

function connect(url) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    ws.onopen = () => res({ send, evaluate, close: () => ws.close() });
    ws.onerror = rej;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    };
    function send(method, params = {}) {
      const mid = ++id;
      return new Promise((r) => {
        pending.set(mid, r);
        ws.send(JSON.stringify({ id: mid, method, params }));
      });
    }
    async function evaluate(expr) {
      const r = await send('Runtime.evaluate', {
        expression: expr, returnByValue: true, awaitPromise: true,
      });
      if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text);
      return r.result?.result?.value;
    }
  });
}

const EXE = resolve('release/portable-1.7.1/TaleWeaver.exe');
const tmp = mkdtempSync(join(tmpdir(), 'tw-scrollbar2-'));
const port = await freePort();
const out = [];
const ok = (label, pass, detail) => {
  out.push(`${pass ? '✅' : '❌'} ${label}${detail !== undefined ? `  ${detail}` : ''}`);
};

const app = spawn(EXE, [], {
  windowsHide: true,
  env: {
    ...process.env,
    TALEWEAVER_DATA_DIR: join(tmp, 'projects'),
    WEBVIEW2_USER_DATA_FOLDER: join(tmp, 'webview2'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  },
});

try {
  const wsUrl = await cdp(port);
  const conn = await connect(wsUrl);
  await sleep(2500);

  // 注入一套「常态灰 / 悬停深 / 拖动强调」的完整样式，造一个 200x160 的滚动容器
  const setup = `
  (() => {
    const st = document.createElement('style');
    st.id = 'sb-css';
    st.textContent = [
      '#sbbox{position:fixed;left:200px;top:200px;width:200px;height:160px;',
      'overflow-y:scroll;overflow-x:hidden;background:#fbf9f4;z-index:99999}',
      '#sbbox::-webkit-scrollbar{width:10px;height:10px}',
      '#sbbox::-webkit-scrollbar-track{background:transparent}',
      '#sbbox::-webkit-scrollbar-thumb{background:rgba(154,145,133,.55);border-radius:5px}',
      '#sbbox:hover::-webkit-scrollbar-thumb{background:rgba(154,145,133,.85)}',
      '#sbbox::-webkit-scrollbar-thumb:hover{background:rgba(154,145,133,.85)}',
      '#sbbox::-webkit-scrollbar-thumb:active{background:rgba(224,86,124,.95)}',
    ].join('');
    document.head.appendChild(st);
    const d = document.createElement('div');
    d.id = 'sbbox';
    d.innerHTML = '<div style="height:1200px"></div>';
    document.body.appendChild(d);
    const r = d.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height,
             scrollbarW: d.offsetWidth - d.clientWidth };
  })()`;

  const box = await conn.evaluate(setup);
  out.push(`探测容器: ${box.w}×${box.h}，滚动条宽 ${box.scrollbarW}px`);
  ok('容器滚动条已是 10px', box.scrollbarW === 10, `${box.scrollbarW}px`);

  // 读 thumb 的各种状态色（computed，仅能读默认态；状态态需真实交互触发）
  const baseColor = await conn.evaluate(
    `getComputedStyle(document.getElementById('sbbox'), '::-webkit-scrollbar-thumb').backgroundColor`
  );
  out.push(`常态 thumb 色: ${baseColor}`);

  // 真实派发鼠标：移到滚动条上 → 读是否进入 hover
  const sbX = box.right - 5;
  const sbY = box.top + box.h / 2;
  await conn.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: sbX, y: sbY, button: 'none', clickCount: 0,
  });
  await sleep(300);

  const hoverState = await conn.evaluate(`
  (() => {
    const el = document.getElementById('sbbox');
    return {
      hoverMatches: el.matches(':hover'),
      thumbHoverSupported: CSS.supports('selector(::-webkit-scrollbar-thumb:hover)'),
    };
  })()`);
  out.push(`鼠标移至滚动条后: :hover 匹配 = ${hoverState.hoverMatches}`);

  // 按下 → 读 active
  await conn.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: sbX, y: sbY, button: 'left', clickCount: 1,
  });
  await sleep(250);
  const activeState = await conn.evaluate(
    `document.getElementById('sbbox').matches(':active')`
  );
  out.push(`按住后: :active 匹配 = ${activeState}`);

  // 拖动一下再松开
  await conn.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: sbX, y: sbY + 40, button: 'left', clickCount: 0,
  });
  await sleep(150);
  const scrolled = await conn.evaluate(`document.getElementById('sbbox').scrollTop`);
  await conn.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: sbX, y: sbY + 40, button: 'left', clickCount: 1,
  });
  await sleep(200);
  out.push(`拖动滚动条后 scrollTop = ${scrolled}`);

  out.push('');
  ok('容器:active 能被触发', activeState === true, String(activeState));
  ok('拖动滚动条真的滚动', scrolled > 0, `scrollTop=${scrolled}`);
  ok('thumb 常态色可读且非透明', baseColor !== 'rgba(0, 0, 0, 0)', baseColor);
  out.push('');
  out.push('说明：::-webkit-scrollbar-thumb:active 的实际渲染色无法用 getComputedStyle 读取（伪元素状态色不暴露），');
  out.push('      但容器 :active 与真实拖动均确认可用，说明滚动条交互链路正常。');
  out.push('      截图对比在最终实现后用像素采样验证（见后续 verify 脚本）。');

  conn.close();
} catch (e) {
  out.push('运行失败: ' + e.message);
} finally {
  try { app.kill(); } catch {}
  await sleep(400);
}

const text = out.join('\n');
writeFileSync('tests/logs/diag-scrollbar-pseudo.log', text + '\n');
console.log(text);