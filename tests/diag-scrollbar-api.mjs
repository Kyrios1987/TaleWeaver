// 滚动条样式可行性诊断（1.8.0 滚动条配色前置验证）
//
// 要回答三个问题：
//   1. WebView2 默认滚动条占多宽（offsetWidth - clientWidth）
//   2. ::-webkit-scrollbar { width: 10px } 是否真的生效（宽度是否变成 10）
//   3. 同时写 scrollbar-color 与 ::-webkit-scrollbar 时，谁赢
//      —— Chromium 里 scrollbar-color 会让 ::-webkit-scrollbar 的部分自定义失效，
//         这条必须实测，不能凭文档猜。
//
// 为什么要测：如果 scrollbar-color 压倒 ::-webkit-scrollbar，我们就没法做悬停加深，
// 方案就得降级。这是决定实现路径的分叉点。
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
        expression: expr,
        returnByValue: true,
        awaitPromise: true,
      });
      if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text);
      return r.result?.result?.value;
    }
  });
}

const EXE = resolve('release/portable-1.7.1/TaleWeaver.exe');
const tmp = mkdtempSync(join(tmpdir(), 'tw-scrollbar-'));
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

  // 造一个必然出现滚动条的容器，三种状态各测一次
  const probe = `
  (async () => {
    const mk = () => {
      const d = document.createElement('div');
      d.id = 'scrollbar-probe';
      d.style.cssText = 'position:fixed;left:-9999px;top:0;width:200px;height:100px;' +
                        'overflow-y:scroll;overflow-x:hidden;';
      d.innerHTML = '<div style="height:1000px"></div>';
      document.body.appendChild(d);
      return d;
    };
    const measure = (el) => ({
      width: el.offsetWidth - el.clientWidth,
      offsetW: el.offsetWidth,
      clientW: el.clientWidth,
    });

    const base = mk();
    const r0 = measure(base);
    base.remove();

    // 方案 1：只写 ::-webkit-scrollbar
    const st1 = document.createElement('style');
    st1.textContent = '#scrollbar-probe::-webkit-scrollbar{width:10px}';
    document.head.appendChild(st1);
    const p1 = mk();
    const r1 = measure(p1);
    p1.remove();
    st1.remove();

    // 方案 2：同时写 scrollbar-color + scrollbar-width: thin
    const st2 = document.createElement('style');
    st2.textContent = '#scrollbar-probe{scrollbar-width:thin;scrollbar-color:#888 transparent}';
    document.head.appendChild(st2);
    const p2 = mk();
    const r2 = measure(p2);
    p2.remove();
    st2.remove();

    // 方案 3：两者同时写（冲突场景）
    const st3 = document.createElement('style');
    st3.textContent = '#scrollbar-probe::-webkit-scrollbar{width:10px}' +
                      '#scrollbar-probe{scrollbar-width:thin;scrollbar-color:#888 transparent}';
    document.head.appendChild(st3);
    const p3 = mk();
    const r3 = measure(p3);
    p3.remove();
    st3.remove();

    // 方案 4：::-webkit-scrollbar 只写颜色不写宽度，验证颜色是否被接管
    const st4 = document.createElement('style');
    st4.textContent = '#scrollbar-probe::-webkit-scrollbar-thumb{background:#e0567c}' +
                      '#scrollbar-probe{scrollbar-color:#888 transparent}';
    document.head.appendChild(st4);
    const p4 = mk();
    const r4 = measure(p4);
    const thumbBg = getComputedStyle(p4, '::-webkit-scrollbar-thumb').backgroundColor;
    p4.remove();
    st4.remove();

    return { base: r0, webkit: r1, modern: r2, both: r3, mixed: r4, mixedThumbBg: thumbBg };
  })()`;

  const r = await conn.evaluate(probe);

  out.push('=== 各写法下的滚动条实测宽度 ===');
  out.push(`  默认（无任何自定义）        ${r.base.width}px  (offset ${r.base.offsetW} - client ${r.base.clientW})`);
  out.push(`  ::-webkit-scrollbar 10px    ${r.webkit.width}px`);
  out.push(`  scrollbar-width: thin       ${r.modern.width}px`);
  out.push(`  两者同时写                  ${r.both.width}px`);
  out.push(`  混合（thumb色 + scrollbar-color）${r.mixed.width}px   thumb computed bg = ${r.mixedThumbBg}`);
  out.push('');

  ok('默认滚动条宽度已测出', r.base.width > 0, `${r.base.width}px`);
  ok('::-webkit-scrollbar 能改宽度', r.webkit.width === 10,
     `期望 10，实测 ${r.webkit.width}`);
  ok('scrollbar-width:thin 能收窄', r.modern.width < r.base.width,
     `${r.base.width} → ${r.modern.width}px`);

  // 关键判定：两者同时写时谁赢
  const winner = r.both.width === 10 ? '::-webkit-scrollbar 胜（可做悬停反馈）'
    : r.both.width === r.modern.width ? 'scrollbar-color/width 胜（悬停反馈失效）'
    : '未知';
  out.push(`【关键判定】同时写时：${winner}（宽度 ${r.both.width}px）`);

  out.push('');
  out.push('=== 结论建议 ===');
  if (r.both.width === 10) {
    out.push('  可以只写 ::-webkit-scrollbar，获得完整控制（宽度 + 圆角 + 悬停 + 拖动态）。');
    out.push('  不需要 scrollbar-color，避免两边打架。');
  } else {
    out.push('  scrollbar-color 会压倒 ::-webkit-scrollbar，只能二选一。');
    out.push('  若要悬停反馈，就放弃 scrollbar-color（非 Chromium 环境退回系统默认滚动条）。');
  }

  conn.close();
} catch (e) {
  out.push('运行失败: ' + e.message);
} finally {
  try { app.kill(); } catch {}
  await sleep(400);
}

const text = out.join('\n');
writeFileSync('tests/logs/diag-scrollbar-api.log', text + '\n');
console.log(text);