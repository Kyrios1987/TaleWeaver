// 1.7.2 包内滚动条核验（实机读真实 CSSOM，不注入任何样式）
//
// 1.7.1 及之前所有 verify 脚本都会「注入测试 CSS」再断言 —— 那只证明 CSS 语义成立，
// 不证明打进去的包里真有这段。本脚本反过来：不注入任何东西，
// 只启动 release/portable-1.7.2/TaleWeaver.exe，从真实加载的样式表里找规则、
// 读实际渲染的像素，证明「用户双击这个 exe 看到的就是 10px 主题色滚动条」。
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

const EXE = resolve('release/portable-1.7.2/TaleWeaver.exe');
const dataDir = mkdtempSync(join(tmpdir(), 'tw172-data-'));
const profileDir = mkdtempSync(join(tmpdir(), 'tw172-prof-'));
const port = await freePort();
const out = [];
let fail = 0;
const ok = (label, pass, detail) => {
  if (!pass) fail++;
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

try {
  const conn = await connect(await cdp(port));
  await sleep(1500);

  // ── 1. 版本
  const ver = await conn.evaluate(`window.__TAURI__.app.getVersion()`);
  ok('应用版本 1.7.2', ver === '1.7.2', ver);

  // ── 2. 真实加载的样式表里确有滚动条规则（不注入，只查 CSSOM）
  const rules = await conn.evaluate(`(() => {
    const found = { thumb: null, thumbHover: null, thumbActive: null, bar: null, track: null };
    const norm = (s) => (s || '').trim().replace(/\\s+/g, '');
    const walk = (list) => {
      for (const r of list) {
        // 先判选择器，再递归。不能反过来：Chrome 120+ 支持 CSS Nesting 后，
        // 普通 CSSStyleRule 也带 cssRules（空 CSSRuleList，但对象是 truthy），
        // 先判 cssRules 会把所有普通规则当成"有子规则"而跳过选择器判断。
        const sel = norm(r.selectorText);
        if (sel.includes('-webkit-scrollbar')) {
          if (sel === '::-webkit-scrollbar') found.bar = r.style.cssText;
          else if (sel === '::-webkit-scrollbar-track') found.track = r.style.cssText;
          else if (sel === '::-webkit-scrollbar-thumb') found.thumb = r.style.cssText;
          else if (sel === '::-webkit-scrollbar-thumb:hover') found.thumbHover = r.style.cssText;
          else if (sel === '::-webkit-scrollbar-thumb:active') found.thumbActive = r.style.cssText;
        }
        if (r.cssRules && r.cssRules.length) walk(r.cssRules);
      }
    };
    for (const ss of document.styleSheets) {
      try { walk(ss.cssRules); } catch {}
    }
    return found;
  })()`);
  ok('包内存在 ::-webkit-scrollbar 规则', !!rules.bar, rules.bar);
  ok('包内存在 ::-webkit-scrollbar-thumb 规则', !!rules.thumb, rules.thumb);
  ok('包内存在 thumb:hover 规则', !!rules.thumbHover, rules.thumbHover);
  ok('包内存在 thumb:active 规则', !!rules.thumbActive, rules.thumbActive);
  ok('thumb 常态为 55% 半透明', /55%/.test(rules.thumb || ''), rules.thumb);
  ok('thumb 悬停为 78%（比常态深）', /78%/.test(rules.thumbHover || ''), rules.thumbHover);
  ok('宽度确为 10px', /width:\s*10px/.test(rules.bar || ''), rules.bar);

  // ── 3. 真实滚动容器：编辑器正文区
  const editProbe = await conn.evaluate(`(() => {
    const els = [...document.querySelectorAll('*')].filter(e => {
      const s = getComputedStyle(e);
      return (s.overflowY === 'auto' || s.overflowY === 'scroll') && e.clientHeight > 60 && e.offsetHeight > 100;
    });
    if (!els.length) return null;
    const e = els[0];
    const thumb = getComputedStyle(e, '::-webkit-scrollbar-thumb');
    return {
      tag: e.className || e.tagName,
      barW: e.offsetWidth - e.clientWidth,
      thumbBg: thumb.backgroundColor,
      thumbRadius: thumb.borderRadius,
      muted: getComputedStyle(document.documentElement).getPropertyValue('--text-muted').trim(),
      theme: document.documentElement.getAttribute('data-theme'),
    };
  })()`);
  if (editProbe) {
    out.push(`  首个可滚动容器: ${editProbe.tag}`);
    ok('真实容器滚动条宽 10px', editProbe.barW === 10, `${editProbe.barW}px`);
    ok('真实容器 thumb 圆角 5px', editProbe.thumbRadius === '5px', editProbe.thumbRadius);
    ok('thumb 半透明（A 方案 55%）', /0\.55\)/.test(editProbe.thumbBg), editProbe.thumbBg);
  } else {
    out.push('  ⚠ 未找到可滚动容器（空库首屏），改在插入探针后验证');
  }

  // ── 4. 十套主题逐个切换，确认滚动条色自动跟随且两两不同
  const themes = ['default', 'porcelain', 'xuan-paper', 'celadon', 'frost-dawn', 'warm-note', 'graphite', 'black-crystal', 'deep-night', 'candle-night'];
  const seen = [];
  for (const t of themes) {
    const r = await conn.evaluate(`(() => {
      document.documentElement.setAttribute('data-theme', ${JSON.stringify(t)});
      const d = document.createElement('div');
      d.style.cssText = 'position:fixed;left:-9999px;top:0;width:100px;height:100px;overflow-y:scroll';
      d.innerHTML = '<div style="height:500px"></div>';
      document.body.appendChild(d);
      const th = getComputedStyle(d, '::-webkit-scrollbar-thumb');
      const res = { bg: th.backgroundColor, radius: th.borderRadius, w: d.offsetWidth - d.clientWidth,
                    muted: getComputedStyle(document.documentElement).getPropertyValue('--text-muted').trim() };
      d.remove();
      return res;
    })()`);
    seen.push({ theme: t, ...r });
  }
  out.push('');
  out.push('【十套主题滚动条实测】');
  for (const s of seen) {
    out.push(`  ${s.theme.padEnd(14)} --text-muted=${s.muted.padEnd(9)} thumb=${s.bg}  宽=${s.w}px`);
  }
  const allTen = seen.every((s) => s.w === 10 && /0\.55\)/.test(s.bg));
  ok('十套主题下宽度均 10px 且均为 55% 半透明', allTen);
  const uniq = new Set(seen.map((s) => s.bg));
  ok('十套主题中 thumb 色两两不同（确实跟随而未写死）', uniq.size === seen.length, `${uniq.size}/${seen.length} 种`);

  // ── 5. 像素采样：默认主题 + 溟夜，各截一条滚动条
  await conn.evaluate(`document.documentElement.setAttribute('data-theme','default')`);
  await sleep(250);
  mkdirSync('tests/artifacts', { recursive: true });

  for (const t of ['default', 'deep-night']) {
    await conn.evaluate(`(() => {
      document.documentElement.setAttribute('data-theme', ${JSON.stringify(t)});
      let d = document.getElementById('sbpix');
      if (d) d.remove();
      d = document.createElement('div');
      d.id = 'sbpix';
      d.style.cssText = 'position:fixed;left:6px;top:6px;width:200px;height:150px;overflow-y:scroll;'
        + 'overflow-x:hidden;z-index:2147483000;background:var(--bg-editor)';
      d.innerHTML = '<div style="height:1200px"></div>';
      document.body.appendChild(d);
    })()`);
    await sleep(250);
    const rect = await conn.evaluate(`(() => {
      const r = document.getElementById('sbpix').getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    })()`);
    const shot = await conn.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: rect.x, y: rect.y, width: rect.w, height: rect.h, scale: 1 },
    });
    const p = `tests/artifacts/scrollbar-172-${t}.png`;
    writeFileSync(p, Buffer.from(shot.result.data, 'base64'));
    out.push(`  采样图 ${t}: ${p}`);
  }
  await conn.evaluate(`document.getElementById('sbpix')?.remove()`);

  // ── 6. 深色侧 thumb 是否仍在可辨区间（不能等于底色，否则等于隐形）
  const contrast = await conn.evaluate(`(() => {
    const hex = (h) => {
      h = h.trim().replace('#','');
      return [parseInt(h.slice(0,2),16), parseInt(h.slice(2,4),16), parseInt(h.slice(4,6),16)];
    };
    const res = [];
    for (const t of ['default','graphite','black-crystal','deep-night','candle-night']) {
      document.documentElement.setAttribute('data-theme', t);
      const cs = getComputedStyle(document.documentElement);
      const bg = hex(cs.getPropertyValue('--bg-editor'));
      const mu = hex(cs.getPropertyValue('--text-muted'));
      // 55% muted over bg
      const mix = mu.map((c,i) => c*0.55 + bg[i]*0.45);
      const lum = (arr) => {
        const f = arr.map(v => { v/=255; return v<=0.03928 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); });
        return 0.2126*f[0] + 0.7152*f[1] + 0.0722*f[2];
      };
      const l1 = lum(mix), l2 = lum(bg);
      const ratio = (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05);
      res.push({ theme: t, ratio: +ratio.toFixed(2) });
    }
    return res;
  })()`);
  out.push('');
  out.push('【thumb 与底色的对比度（可辨性下限，仅参考）】');
  for (const c of contrast) out.push(`  ${c.theme.padEnd(14)} ${c.ratio}:1`);
  ok('全部主题 thumb 对比度 > 1.2（不至于等于隐形）', contrast.every((c) => c.ratio > 1.2));

  conn.close();
} catch (e) {
  ok('脚本执行', false, e.message);
} finally {
  child.kill();
  await sleep(700);
  try {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(profileDir, { recursive: true, force: true });
  } catch {}
}

console.log(out.join('\n'));
console.log(`\n${fail === 0 ? 'ALL PASS' : `${fail} FAIL`}`);
mkdirSync('tests/logs', { recursive: true });
writeFileSync('tests/logs/verify-scrollbar-172.log', out.join('\n') + '\n');
process.exit(0);