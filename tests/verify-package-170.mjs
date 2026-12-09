// 最终交付包内容真实性核验：启动 release/portable-1.7.1/TaleWeaver.exe，
// 直接读它加载出来的 CSSOM，确认 1.7.1（含 1.7.0 全部特性）与本次修复都在包里。
//
// 为什么必须做：静态扫 exe 找不到明文（资源被压缩），只能靠运行时读取实际加载的样式表。
// 这是「产物一致性」最硬的证据 —— 验的就是用户双击运行的那个 exe。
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

const EXE = resolve('release/portable-1.7.1/TaleWeaver.exe');
const tmp = mkdtempSync(join(tmpdir(), 'tw-pkgverify-'));
const port = await freePort();
const app = spawn(EXE, [], {
  windowsHide: true,
  env: {
    ...process.env,
    TALEWEAVER_DATA_DIR: join(tmp, 'projects'),
    WEBVIEW2_USER_DATA_FOLDER: join(tmp, 'profile'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`,
  },
});

const out = [];
const ok = (label, cond, extra = '') => out.push(`${cond ? '✅' : '❌'} ${label}${extra ? '  ' + extra : ''}`);
try {
  await until(async () => {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); return r.ok; } catch { return false; }
  }, '端口未就绪', 30000);
  const conn = await cdp(port);
  await sleep(1800);
  await conn.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(x=>/开始|跳过|进入/.test(x.textContent)); if(b)b.click(); return true; })()`);
  await sleep(600);

  // 1. 加载的样式表文件名
  const sheets = await conn.evaluate(`[...document.styleSheets].map(s => s.href ? s.href.split('/').pop() : 'inline').filter(Boolean)`);
  out.push('已加载样式表: ' + JSON.stringify(sheets));
  ok('样式表为本次构建产物 index-ELww2Opi.css', sheets.some(s => s.includes('index-ELww2Opi.css')), '');
  const scripts = await conn.evaluate(`[...document.scripts].map(s => s.src ? s.src.split('/').pop() : 'inline')`);
  out.push('已加载脚本: ' + JSON.stringify(scripts));
  ok('脚本为本次构建产物 index-Cb2YE8sO.js', scripts.some(s => s.includes('index-Cb2YE8sO.js')), '');

  // 2. 本次修复：装饰元素 pointer-events 必须为 none
  //
  // hasRule 的组合规则正则有个转义坑：本文件是 Node 模板字符串 → 浏览器执行的源码
  // → 正则字面量，共三层。要在浏览器里得到 `\.`（匹配字面点），文件里必须写 `\\.`。
  // 首版误写四层反斜杠，浏览器里变成「反斜杠 + 任意字符」，恒不命中 → 假阴性（曾报 false）。
  // 逗号后允许空白：CSSOM 的 cssText 会规范化为 ".a, .b, .c"。
  const pe = await conn.evaluate(`(() => {
    const css = [...document.styleSheets].flatMap(s => { try { return [...s.cssRules]; } catch { return []; } }).map(r => r.cssText).join('\\n');
    const grab = (sel) => {
      const re = new RegExp(sel.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + '[^{]*\\\\{[^}]*pointer-events\\\\s*:\\\\s*none', 'i');
      return re.test(css);
    };
    return {
      icon: grab('.tab-icon'),
      title: grab('.tab-title'),
      dot: grab('.tab-dot'),
      hasRule: /\\.tab-icon\\s*,\\s*\\.tab-title\\s*,\\s*\\.tab-dot\\s*\\{\\s*pointer-events\\s*:\\s*none/.test(css),
    };
  })()`);
  out.push('pointer-events 规则取证: ' + JSON.stringify(pe));
  ok('修复已入包（图标/标题/圆点让出鼠标命中）', pe.hasRule || (pe.icon && pe.title && pe.dot));

  // 3. 运行时实测：元素的 computed pointer-events
  await conn.evaluate(`(async () => {
    const r = await window.__TAURI__.core.invoke('project_request', { method: 'POST', path: '/projects', body: { type: 'novel', title: '包验甲' } });
    return r;
  })()`);
  await conn.send('Page.reload');
  await sleep(2000);
  await conn.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(x=>/开始|跳过|进入/.test(x.textContent)); if(b)b.click(); return true; })()`);
  await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 1`), '书架无卡片', 15000);
  await conn.evaluate(`document.querySelector('.shelf-card').click()`);
  await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length >= 1`), '标签未出现', 15000);

  const computed = await conn.evaluate(`(() => {
    const q = (s) => { const el = document.querySelector(s); return el ? getComputedStyle(el).pointerEvents : 'missing'; };
    return {
      icon: q('.tab-item .tab-icon'),
      title: q('.tab-item .tab-title'),
      dot: q('.tab-item .tab-dot'),
      close: q('.tab-item .tab-close'),
      inner: q('.tab-item .tab-inner'),
    };
  })()`);
  out.push('computed pointer-events: ' + JSON.stringify(computed));
  ok('图标 pointer-events=none', computed.icon === 'none');
  ok('标题 pointer-events=none', computed.title === 'none');
  ok('圆点 pointer-events=none', computed.dot === 'none');
  ok('关闭钮仍可点（auto）', computed.close === 'auto' || computed.close === 'visiblePainted');

  // 4. 1.7.0 其它特性抽查
  const feat = await conn.evaluate(`(() => {
    const root = document.documentElement;
    const tab = document.querySelector('.tab-item:not(.tab-home)');
    return {
      themeId: root.dataset.theme || null,
      radius: getComputedStyle(document.querySelector('.app-shell')).borderTopLeftRadius,
      chromeTab: Boolean(tab && tab.querySelector('.tab-inner')),
      homeIcon: Boolean(document.querySelector('.tab-home .tab-icon')),
      homeBg: document.querySelector('.tab-home') ? getComputedStyle(document.querySelector('.tab-home')).backgroundColor : null,
    };
  })()`);
  out.push('1.7.0 特性抽查: ' + JSON.stringify(feat));
  ok('主题 themeId 生效', Boolean(feat.themeId), feat.themeId);
  ok('窗口 8px 圆角', feat.radius === '8px', feat.radius);
  ok('Chrome 式标签（.tab-inner 存在）', feat.chromeTab);
  ok('主页标签有地球图标', feat.homeIcon);

  // 5. 版本号
  const ver = await conn.evaluate(`window.__TAURI__.app.getVersion()`);
  ok('应用版本 1.7.1', ver === '1.7.1', ver);

  conn.close();
} catch (e) {
  out.push('运行失败: ' + e.message);
} finally {
  try { app.kill(); } catch {}
  await sleep(400);
}

writeFileSync(resolve('tests/logs/pkg-verify-170.log'), out.join('\n'), 'utf8');
console.log(out.join('\n'));