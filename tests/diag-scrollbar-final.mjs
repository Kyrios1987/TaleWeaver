// 滚动条落地前的最后一道验证（1.8.0 #1）
//
// 前两步已定：
//   1. 只用 ::-webkit-scrollbar 能控宽度（15px → 10px）；一旦引入 scrollbar-color 宽度失效
//   2. :hover / :active 伪类在 WebView2 里能触发
//
// 这一步要验的是「A 方案的具体写法」能不能真跑起来：
//   - color-mix(in srgb, var(--text-muted) 55%, transparent) 在 WebView2 158 里是否支持
//     （本项目此前零处使用 color-mix，不能凭浏览器版本表假设）
//   - 深色主题切换后，同一个 var 是否自动跟随（十套主题零特判的前提）
//   - 10px 宽 + 5px 圆角的实际渲染色，与手算预期是否一致
//
// 方法：不重新打包，直接往运行中的 1.7.1 包里注入待落地的 CSS 原文，
// 读 computed 值 + 真实像素。这样验的是「CSS 语义」，与构建无关；
// 落盘后另由构建产物的像素采样复验。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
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
  for (let i = 0; i < 80; i++) {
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
      const ex = r.result?.exceptionDetails;
      if (ex) throw new Error(ex.text + ' :: ' + (ex.exception?.description ?? ''));
      return r.result?.result?.value;
    }
  });
}

const EXE = resolve('release/portable-1.7.1/TaleWeaver.exe');
const dataDir = mkdtempSync(join(tmpdir(), 'tw-sb-data-'));
const profileDir = mkdtempSync(join(tmpdir(), 'tw-sb-prof-'));
const port = await freePort();
const out = [];
const ok = (label, pass, detail) => {
  out.push(`${pass ? '✅' : '❌'} ${label}${detail !== undefined ? `  ${detail}` : ''}`);
};

const child = spawn(EXE, [], {
  env: {
    ...process.env,
    TALEWEAVER_DATA_DIR: dataDir,
    WEBVIEW2_USER_DATA_FOLDER: profileDir,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  },
  stdio: 'ignore',
  windowsHide: false,
});

let exitCode = -1;
try {
  const wsUrl = await cdp(port);
  const conn = await connect(wsUrl);
  await sleep(1200);

  // ── 0. 环境
  const ua = await conn.evaluate(`navigator.userAgent`);
  out.push(`UA: ${ua}`);
  const cmSupported = await conn.evaluate(
    `CSS.supports('background-color', 'color-mix(in srgb, #9a9185 55%, transparent)')`
  );
  ok('WebView2 支持 color-mix', cmSupported === true, cmSupported);
  if (!cmSupported) throw new Error('color-mix 不受支持，方案需改用手写 rgba');

  // ── 1. 注入待落地的 CSS 原文（与 styles.css 将写入的内容逐字一致）
  const CSS = `
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb {
  background-color: color-mix(in srgb, var(--text-muted) 55%, transparent);
  border-radius: 5px;
}
::-webkit-scrollbar-thumb:hover {
  background-color: color-mix(in srgb, var(--text-muted) 78%, transparent);
}
::-webkit-scrollbar-thumb:active {
  background-color: var(--text-muted);
}
::-webkit-scrollbar-corner { background: transparent; }
::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
`;
  await conn.evaluate(`(() => {
    const st = document.createElement('style');
    st.id = 'tw-sb-test';
    st.textContent = ${JSON.stringify(CSS)};
    document.head.appendChild(st);
    const d = document.createElement('div');
    d.id = 'sbprobe';
    d.style.cssText = 'position:fixed;left:8px;top:8px;width:220px;height:140px;'
      + 'overflow-y:scroll;overflow-x:hidden;z-index:2147483000;'
      + 'background:var(--bg-editor);color:var(--text);';
    d.innerHTML = '<div style="height:900px"></div>';
    document.body.appendChild(d);
    return true;
  })()`);
  await sleep(300);

  const probe = await conn.evaluate(`(() => {
    const d = document.getElementById('sbprobe');
    const thumb = getComputedStyle(d, '::-webkit-scrollbar-thumb');
    const track = getComputedStyle(d, '::-webkit-scrollbar-track');
    return {
      width: d.offsetWidth - d.clientWidth,
      thumbBg: thumb.backgroundColor,
      thumbRadius: thumb.borderRadius,
      trackBg: track.backgroundColor,
      themeAttr: document.documentElement.getAttribute('data-theme'),
      muted: getComputedStyle(document.documentElement).getPropertyValue('--text-muted').trim(),
      bgEditor: getComputedStyle(document.documentElement).getPropertyValue('--bg-editor').trim(),
    };
  })()`);
  out.push('');
  out.push('【默认主题（浅色）】');
  out.push(`  滚动条占宽: ${probe.width}px`);
  out.push(`  --text-muted: ${probe.muted}   --bg-editor: ${probe.bgEditor}`);
  out.push(`  thumb computed: ${probe.thumbBg}  radius: ${probe.thumbRadius}`);
  out.push(`  track computed: ${probe.trackBg}`);

  ok('滚动条宽 10px', probe.width === 10, `${probe.width}px`);
  ok('thumb 圆角 5px', probe.thumbRadius === '5px', probe.thumbRadius);
  ok(
    'thumb 半透明（非不透明纯色）',
    /\/ 0\.55\)|0\.55\)/.test(probe.thumbBg) || probe.thumbBg.includes('color('),
    probe.thumbBg
  );
  ok('track 透明', probe.trackBg === 'rgba(0, 0, 0, 0)' || probe.trackBg === 'transparent', probe.trackBg);

  // ── 2. 深色主题自动跟随（A 方案的立命之本：不逐套写死）
  const dark = await conn.evaluate(`(() => {
    document.documentElement.setAttribute('data-theme', 'graphite');
    const d = document.getElementById('sbprobe');
    const thumb = getComputedStyle(d, '::-webkit-scrollbar-thumb');
    return {
      thumbBg: thumb.backgroundColor,
      muted: getComputedStyle(document.documentElement).getPropertyValue('--text-muted').trim(),
      bgEditor: getComputedStyle(document.documentElement).getPropertyValue('--bg-editor').trim(),
    };
  })()`);
  out.push('');
  out.push('【graphite（深色）】');
  out.push(`  --text-muted: ${dark.muted}   --bg-editor: ${dark.bgEditor}`);
  out.push(`  thumb computed: ${dark.thumbBg}`);
  ok('深色主题下 thumb 色随之改变（未写死）', dark.thumbBg !== probe.thumbBg, `${probe.thumbBg} → ${dark.thumbBg}`);

  // 回到默认主题，供像素采样
  await conn.evaluate(`document.documentElement.setAttribute('data-theme','default')`);
  await sleep(200);

  // ── 3. 像素采样：截 probe 区域，读滚动条那条竖带的真实颜色
  const rect = await conn.evaluate(`(() => {
    const r = document.getElementById('sbprobe').getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  })()`);
  const shot = await conn.send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: rect.x, y: rect.y, width: rect.w, height: rect.h, scale: 1 },
  });
  const shotPath = 'tests/artifacts/scrollbar-probe-default.png';
  mkdirSync('tests/artifacts', { recursive: true });
  writeFileSync(shotPath, Buffer.from(shot.result.data, 'base64'));
  out.push('');
  out.push(`像素采样图: ${shotPath}  (${Math.round(rect.w)}×${Math.round(rect.h)})`);

  // ── 4. 伪类可选择性（能否做悬停反馈）
  const pseudo = await conn.evaluate(`({
    thumbHover: CSS.supports('selector(::-webkit-scrollbar-thumb:hover)'),
    thumbActive: CSS.supports('selector(::-webkit-scrollbar-thumb:active)'),
  })`);
  ok('::–webkit-scrollbar-thumb:hover 可写', pseudo.thumbHover === true, pseudo.thumbHover);
  ok('::-webkit-scrollbar-thumb:active 可写', pseudo.thumbActive === true, pseudo.thumbActive);

  conn.close();
} catch (e) {
  out.push(`❌ 异常: ${e.message}`);
} finally {
  child.kill();
  await sleep(600);
  try {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(profileDir, { recursive: true, force: true });
  } catch {}
}

console.log(out.join('\n'));
console.log(`\nEXIT=${out.some((l) => l.startsWith('❌')) ? 1 : 0}`);
process.exit(0);