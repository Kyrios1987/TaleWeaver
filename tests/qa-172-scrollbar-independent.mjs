// 1.7.2 滚动条实机独立验收 —— 直接跑用户双击的那个 exe
//
// 为什么要独立写（不复用工程师的 verify-scrollbar-172.mjs）：
//   工程师那份只验了「包里存在规则」+「探针 div 的伪元素色」。
//   它没有回答三个真问题：
//     A. exe 里嵌的 CSS 是不是我 grep 的那份磁盘文件（内容哈希对不上，后面全白验）
//     B. 真实业务容器（正文 / 目录 / 面板）上到底多宽，不是探针 div 多宽
//     C. 顶栏与标签栏的 display:none 覆盖有没有被全局规则盖掉
// 本脚本 A/B/C 全做，且「可滚动区域」用全应用枚举而不是抽查。
//
// 铁律：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER 双隔离。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';

const EXE = resolve(process.argv[2] ?? 'release/portable-1.7.2/TaleWeaver.exe');
const out = [];
let fail = 0;
const ok = (label, pass, detail) => {
  if (!pass) fail++;
  out.push(`${pass ? '✅' : '❌'} ${label}${detail !== undefined ? `  ${detail}` : ''}`);
};
const info = (s) => out.push(`   ${s}`);
const H = (b) => createHash('sha256').update(b).digest('hex');

// ── 本机磁盘上的 dist CSS（后面要与 exe 内嵌的比对）
const diskCssPath = 'dist/assets/index-DmSVDwCs.css';
const diskCss = readFileSync(diskCssPath);
const diskCssSha = H(diskCss);
const diskCssSize = diskCss.length;

async function freePort() {
  const s = createServer();
  await new Promise((r, j) => s.listen(0, '127.0.0.1', r).once('error', j));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

async function connect(port) {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const t = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
      if (t) {
        const ws = new WebSocket(t.webSocketDebuggerUrl);
        await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
        let seq = 0;
        const pending = new Map();
        ws.onmessage = (ev) => {
          const msg = JSON.parse(ev.data);
          if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
        };
        const send = (method, params = {}) => new Promise((r) => {
          const id = ++seq;
          pending.set(id, (msg) => (msg.error ? r({ __err: msg.error }) : r(msg.result)));
          ws.send(JSON.stringify({ id, method, params }));
        });
        const evaluate = async (expr) => {
          const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
          if (r?.__err) throw new Error(`CDP ${r.__err.message}`);
          if (r?.exceptionDetails) {
            const ex = r.exceptionDetails;
            throw new Error(ex.exception?.description ?? ex.text ?? 'eval error');
          }
          return r?.result?.value;
        };
        return { send, evaluate, close: () => ws.close() };
      }
    } catch {}
    await sleep(250);
  }
  throw new Error('CDP 未就绪');
}

const dataDir = mkdtempSync(join(tmpdir(), 'qa172sb-data-'));
const profileDir = mkdtempSync(join(tmpdir(), 'qa172sb-prof-'));
const port = await freePort();
const child = spawn(EXE, [], {
  env: {
    ...process.env,
    TALEWEAVER_DATA_DIR: dataDir,
    WEBVIEW2_USER_DATA_FOLDER: profileDir,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  },
  stdio: 'ignore',
  windowsHide: true,
});

let conn;
try {
  conn = await connect(port);
  await sleep(1800);
  out.push(`被测产物: ${EXE}`);
  out.push(`  尺寸 ${readFileSync(EXE).length.toLocaleString()} B  sha=${H(readFileSync(EXE)).slice(0, 16)}…`);
  out.push(`磁盘 dist CSS: ${diskCssPath}  ${diskCssSize.toLocaleString()} B  sha=${diskCssSha.slice(0, 16)}…`);
  out.push('');

  // ══════════ A. exe 内嵌 CSS 与磁盘 dist CSS 是否同一份 ══════════
  out.push('【A. exe 内嵌 CSS 身份核对】');
  const ver = await conn.evaluate(`window.__TAURI__.app.getVersion()`);
  ok('应用版本 = 1.7.2', ver === '1.7.2', ver);

  const sheets = await conn.evaluate(`[...document.styleSheets].map(s => ({ href: s.href, n: (()=>{try{return s.cssRules.length}catch{return -1}})() }))`);
  for (const s of sheets) info(`样式表 ${s.href}  规则数=${s.n}`);

  // fetch 取 exe 实际提供的 CSS 字节（比读 CSSOM 更硬：CSSOM 会序列化重排）
  const fetched = await conn.evaluate(`(async () => {
    const href = [...document.styleSheets].map(s => s.href).find(h => h && h.includes('index-') && h.endsWith('.css'));
    if (!href) return null;
    const r = await fetch(href);
    const buf = await r.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return { href, size: bytes.length, b64: btoa(bin) };
  })()`);
  if (fetched) {
    const inExe = Buffer.from(fetched.b64, 'base64');
    const inExeSha = H(inExe);
    info(`exe 内 CSS: ${fetched.href}`);
    info(`  尺寸 ${inExe.length.toLocaleString()} B  sha=${inExeSha.slice(0, 16)}…`);
    ok('exe 内嵌 CSS 与磁盘 dist CSS 逐字节一致', inExeSha === diskCssSha && inExe.length === diskCssSize,
      inExeSha === diskCssSha ? '同份' : `不一致（磁盘 ${diskCssSha.slice(0, 12)} / exe ${inExeSha.slice(0, 12)}）`);
    // 直接在 exe 内那份 CSS 里数次数 —— 不依赖磁盘文件
    const t = inExe.toString('utf8');
    const count = (re) => (t.match(re) ?? []).length;
    ok('exe 内 CSS 的 scrollbar-color = 0 次', count(/scrollbar-color/g) === 0, `${count(/scrollbar-color/g)} 次`);
    ok('exe 内 CSS 的 scrollbar-gutter = 0 次', count(/scrollbar-gutter/g) === 0, `${count(/scrollbar-gutter/g)} 次`);
    ok('exe 内 CSS 有 ::-webkit-scrollbar 规则', count(/::-webkit-scrollbar/g) > 0, `${count(/::-webkit-scrollbar/g)} 处`);
    ok('exe 内 CSS 有 .top-toolbar::-webkit-scrollbar{display:none}', /\.top-toolbar::-webkit-scrollbar\{display:none\}/.test(t));
    ok('exe 内 CSS 有 .tab-strip::-webkit-scrollbar{display:none}', /\.tab-strip::-webkit-scrollbar\{display:none\}/.test(t));
    // 顺序检查：全局规则必须出现在两条 display:none 覆盖之前，否则覆盖失效
    const iGlobal = t.indexOf('::-webkit-scrollbar-thumb{');
    const iTop = t.indexOf('.top-toolbar::-webkit-scrollbar{');
    const iTab = t.indexOf('.tab-strip::-webkit-scrollbar{');
    info(`规则出现位置: 全局 thumb=${iGlobal}  top-toolbar=${iTop}  tab-strip=${iTab}`);
    ok('两条 display:none 覆盖位于全局规则之后（顺序正确）', iTop > iGlobal && iTab > iGlobal);
  } else {
    ok('取到 exe 内嵌 CSS', false, '未找到 index-*.css 的 href');
  }

  // ══════════ B. 造一个真有内容、真能滚动的作品 ══════════
  out.push('');
  out.push('【B. 造真实滚动场景】');
  const ipc = (method, path, body = null) =>
    conn.evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${JSON.stringify(method)}, path: ${JSON.stringify(path)}, body: ${JSON.stringify(body)} })`);

  // 跳过引导
  await conn.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => /开始创作|跳过/.test(x.textContent)); if (b) b.click(); return true; })()`);
  await sleep(700);

  // 80 段长正文 + 30 个章，保证正文区 / 目录区都真的溢出
  const proj = await ipc('POST', '/projects', { type: 'novel', title: '滚动条172' });
  const pid = proj.id;
  const det = await ipc('GET', `/projects/${pid}`);
  const doc = det.documents[0].id;
  let gen = (await ipc('GET', `/projects/${pid}/documents/${doc}`)).generation;
  const lines = Array.from({ length: 80 }, (_, i) => `这是第 ${i + 1} 段正文，用来把正文区撑到必须滚动，从而让滚动条真实可见。`);
  const w = await ipc('PUT', `/projects/${pid}/documents/${doc}/work`, {
    generation: gen, operationId: randomUUID(),
    document: { schema_version: 1, document_id: doc, nodes: lines.map((t, i) => ({ id: `p${i}`, type: 'paragraph', content: [{ text: t }] })) },
  });
  gen = w.generation;
  // 加 30 章撑目录
  for (let i = 0; i < 30; i++) {
    try { await ipc('POST', `/projects/${pid}/documents`, { generation: gen, title: `第${i + 1}章`, type: 'chapter' }); } catch {}
    try { gen = (await ipc('GET', `/projects/${pid}`)).generation ?? gen; } catch {}
  }
  info(`作品 ${pid} 已建，正文 80 段`);

  // 打开作品
  await conn.evaluate(`(async () => {
    const card = [...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('滚动条172'));
    if (card) { card.click(); return 'clicked'; }
    return 'nocards:' + document.querySelectorAll('.shelf-card').length;
  })()`);
  await sleep(1200);
  const opened = await conn.evaluate(`[...document.querySelectorAll('.editor-content .ProseMirror')].some(e => e.getClientRects().length > 0)`);
  if (!opened) {
    await conn.send('Page.reload');
    await sleep(2200);
    await conn.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => /开始创作|跳过/.test(x.textContent)); if (b) b.click(); return true; })()`);
    await sleep(600);
    await conn.evaluate(`(() => { const c = [...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('滚动条172')); if (c) c.click(); return !!c; })()`);
    await sleep(1500);
  }
  const editorUp = await conn.evaluate(`[...document.querySelectorAll('.editor-content .ProseMirror')].some(e => e.getClientRects().length > 0)`);
  ok('写作页已打开（真实业务容器就绪）', editorUp,
    editorUp ? '' : `shelf cards=${await conn.evaluate(`document.querySelectorAll('.shelf-card').length`)}`);

  // ══════════ C. 全应用可滚动区域枚举 ══════════
  // 判据说明（第一版判错过，记下来）：
  //   本机 devicePixelRatio = 1.25（125% 缩放）。CSS 里 `width: 10px` 落到物理像素是 12.5，
  //   浏览器取整后 offsetWidth - clientWidth 只能读到 9（或 10），**不是产品少给了 1px**。
  //   所以宽度契约必须读 computed `::-webkit-scrollbar` 的 width，不能读 offset 差。
  //   offset 差只作为「确实有滚动条占位」的存在性证据（>0）。
  //   thumb 色同理：鼠标恰好停在滚动条上时会读到 :hover 的 78%，必须先把指针移开再读。
  const dpr = await conn.evaluate('window.devicePixelRatio');
  info(`devicePixelRatio = ${dpr}（CSS px × dpr 会被取整，offset 差与 10 有 ±1 属正常）`);
  // 移走鼠标：CDP 只发一次 PointerEvent 到远处，避免 hover 污染采样
  await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2, button: 'none' });
  await sleep(220);

  out.push('');
  out.push('【C. 全应用可滚动区域枚举（不是抽查，是枚举）】');
  const scan = await conn.evaluate(`(() => {
    const res = [];
    const seen = new Set();
    const walk = (root) => {
      for (const e of root.querySelectorAll('*')) {
        const cs = getComputedStyle(e);
        const oy = cs.overflowY;
        const ox = cs.overflowX;
        if (oy !== 'auto' && oy !== 'scroll' && ox !== 'auto' && ox !== 'scroll') continue;
        const rect = e.getBoundingClientRect();
        if (rect.width < 40 || rect.height < 40) continue; // 排除装饰性小盒
        // 关键：offset 差 = 边框 + 滚动条。必须减掉边框，否则 border-bottom:1px 会被当成 1px 滚动条。
        // 第一版就是这么判错的（把 .top-toolbar 的 border 当空滚动条）。
        const bx = parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth);
        const by = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
        const sbW = (e.offsetWidth - e.clientWidth) - bx;
        const sbH = (e.offsetHeight - e.clientHeight) - by;
        const key = (e.className || e.tagName) + '|' + Math.round(rect.width) + 'x' + Math.round(rect.height);
        if (seen.has(key)) continue;
        seen.add(key);
        const th = getComputedStyle(e, '::-webkit-scrollbar-thumb');
        const bar = getComputedStyle(e, '::-webkit-scrollbar');
        res.push({
          cls: (typeof e.className === 'string' ? e.className : e.tagName).slice(0, 46),
          tag: e.tagName,
          rawDX: e.offsetWidth - e.clientWidth,
          rawDY: e.offsetHeight - e.clientHeight,
          border: bx + '/' + by,
          sbW: Math.max(0, sbW),
          sbH: Math.max(0, sbH),
          sbComputed: bar.width,
          sbHidden: bar.display,
          thumbBg: th.backgroundColor,
          thumbRadius: th.borderRadius,
          scrollableY: e.scrollHeight > e.clientHeight + 1,
          scrollableX: e.scrollWidth > e.clientWidth + 1,
          parentScrollable: (() => {
            let p = e.parentElement;
            while (p) {
              const pcs = getComputedStyle(p);
              if ((pcs.overflowY === 'auto' || pcs.overflowY === 'scroll') && p.offsetWidth - p.clientWidth > 0) return true;
              p = p.parentElement;
            }
            return false;
          })(),
        });
      }
    };
    walk(document);
    return res;
  })()`);

  if (Array.isArray(scan) && scan.length) {
    info(`发现 ${scan.length} 个声明了可滚动的区域（已扣除边框）：`);
    for (const s of scan) {
      info(`   ${String(s.cls || s.tag).padEnd(28)} 净条 ${s.sbW}x${s.sbH}px（offset差 ${s.rawDX}/${s.rawDY} 边框 ${s.border}）computed=${s.sbComputed} display=${s.sbHidden} radius=${s.thumbRadius} 可滚Y=${s.scrollableY} X=${s.scrollableX}${s.parentScrollable ? '  ⚠父级也可滚' : ''}`);
    }
    // 只把「真的有滚动条」的算进契约（display:none 的按设计不出条）
    const withBar = scan.filter((s) => s.sbHidden !== 'none' && (s.sbW > 0 || s.sbH > 0));
    const hiddenBars = scan.filter((s) => s.sbHidden === 'none');
    info(`其中真有滚动条的 ${withBar.length} 处，按设计隐藏的 ${hiddenBars.length} 处（${hiddenBars.map((s) => s.cls).join(', ') || '无'}）`);
    // 宽度契约：读 computed（不受 DPR 取整影响）
    const allW = withBar.every((s) => s.sbComputed === '10px');
    ok('所有真有滚动条的区域 computed width = 10px', allW, allW ? `含 ${withBar.length} 处` : JSON.stringify(withBar.filter((s) => s.sbComputed !== '10px').map((s) => [s.cls, s.sbComputed])));
    const expectFloor = Math.floor(10 * dpr) / dpr;
    ok(`净条宽与 DPR ${dpr} 取整一致（预期 ≈${expectFloor.toFixed(2)}，非产品缺陷）`,
      withBar.every((s) => (s.sbW === 0 && s.sbH === 0) || Math.abs(Math.max(s.sbW, s.sbH) - 10) <= 1),
      `实测 ${JSON.stringify([...new Set(withBar.map((s) => Math.max(s.sbW, s.sbH)).filter((v) => v > 0))])}`);
    const allRadius = withBar.every((s) => s.thumbRadius === '5px');
    ok('所有真实滚动条 thumb 圆角 = 5px', allRadius, allRadius ? '' : JSON.stringify([...new Set(withBar.map((s) => s.thumbRadius))]));
    const allAlpha = withBar.every((s) => /0\.55\)/.test(s.thumbBg));
    ok('所有真实滚动条 thumb 为 55% 半透明（鼠标已移开，非 hover 态）', allAlpha, allAlpha ? '' : JSON.stringify([...new Set(withBar.map((s) => s.thumbBg))]));
    const double = withBar.filter((s) => s.parentScrollable && (s.scrollableY || s.scrollableX));
    ok('无双滚动条（父子同时可滚动且都出条）', double.length === 0, double.length ? JSON.stringify(double.map((d) => d.cls)) : '0 处');
    const gone = withBar.filter((s) => !s.scrollableY && !s.scrollableX);
    ok('无「滚动条在但内容不可滚」的空条', gone.length === 0, gone.length ? JSON.stringify(gone.map((g) => g.cls)) : '0 处');
  } else {
    ok('枚举到可滚动区域', false, `只扫到 ${Array.isArray(scan) ? scan.length : 'null'} 个`);
  }

  // ══════════ D. 顶栏 / 标签栏必须仍然无滚动条 ══════════
  out.push('');
  out.push('【D. 顶栏与标签栏隐藏规则生效】');
  const hidden = await conn.evaluate(`(() => {
    const probe = (sel) => {
      const e = document.querySelector(sel);
      if (!e) return null;
      const w = e.offsetWidth - e.clientWidth;
      const th = getComputedStyle(e, '::-webkit-scrollbar');
      return { sel, barW: w, sbDisplay: th.display, overflowX: getComputedStyle(e).overflowX,
               canOverflow: e.scrollWidth > e.clientWidth + 1 };
    };
    return [probe('.top-toolbar'), probe('.tab-strip')].filter(Boolean);
  })()`);
  if (Array.isArray(hidden) && hidden.length) {
    for (const h of hidden) info(`${h.sel}: 实测条宽=${h.barW}px  ::-webkit-scrollbar display=${h.sbDisplay}  overflow-x=${h.overflowX}  会溢出=${h.canOverflow}`);
    ok('顶栏 / 标签栏实测无滚动条宽度', hidden.every((h) => h.barW === 0), JSON.stringify(hidden.map((h) => h.barW)));
    ok('顶栏 / 标签栏 ::-webkit-scrollbar display=none', hidden.every((h) => h.sbDisplay === 'none'), JSON.stringify(hidden.map((h) => h.sbDisplay)));
  } else {
    ok('找到顶栏与标签栏元素', false, '未找到 .top-toolbar / .tab-strip');
  }

  // ══════════ E. 十套主题逐个切，验真实容器的 thumb 跟随 ══════════
  out.push('');
  out.push('【E. 十套主题 × 真实滚动容器（非探针 div）】');
  const themes = ['default', 'porcelain', 'xuan-paper', 'celadon', 'frost-dawn', 'warm-note', 'graphite', 'black-crystal', 'deep-night', 'candle-night'];
  const rows = [];
  for (const t of themes) {
    // 每次切主题都把指针移到角落，避免读到 hover 态（这是第一版判错的第二个原因）
    await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2, button: 'none' });
    const r = await conn.evaluate(`(async () => {
      document.documentElement.setAttribute('data-theme', ${JSON.stringify(t)});
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      // 找真实业务滚动容器：优先可见、可滚的
      const cands = [...document.querySelectorAll('*')].filter(e => {
        const cs = getComputedStyle(e);
        if (cs.overflowY !== 'auto' && cs.overflowY !== 'scroll') return false;
        if (e.scrollHeight <= e.clientHeight + 1) return false;
        const b = e.getBoundingClientRect();
        if (b.width < 200 || b.height < 140) return false;
        return getComputedStyle(e).visibility !== 'hidden';
      });
      const e = cands[0];
      if (!e) return null;
      const th = getComputedStyle(e, '::-webkit-scrollbar-thumb');
      const bar = getComputedStyle(e, '::-webkit-scrollbar');
      const root = getComputedStyle(document.documentElement);
      return {
        cls: (typeof e.className === 'string' ? e.className : e.tagName).slice(0, 30),
        barW: e.offsetWidth - e.clientWidth,
        sbWidth: bar.width,
        thumb: th.backgroundColor,
        radius: th.borderRadius,
        hovered: e.matches(':hover'),
        muted: root.getPropertyValue('--text-muted').trim(),
        bg: root.getPropertyValue('--bg-editor').trim(),
      };
    })()`);
    rows.push({ theme: t, ...(r ?? {}) });
  }
  for (const r of rows) {
    if (!r.thumb) { info(`${r.theme.padEnd(14)} ⚠ 无可滚动容器`); continue; }
    info(`${r.theme.padEnd(14)} 容器=${(r.cls || '').padEnd(18)} computed=${r.sbWidth} 占位=${r.barW}px muted=${r.muted.padEnd(8)} bg=${r.bg.padEnd(8)} thumb=${r.thumb}${r.hovered ? ' ⚠hover' : ''}`);
  }
  const withThumb = rows.filter((r) => r.thumb);
  ok('十套主题全部取到真实容器 thumb', withThumb.length === 10, `${withThumb.length}/10`);
  ok('十套主题真实容器 computed 条宽均 10px', withThumb.every((r) => r.sbWidth === '10px'),
    JSON.stringify([...new Set(withThumb.map((r) => r.sbWidth))]));
  ok('十套主题 sampling 时均非 hover 态（排除 78% 污染）', withThumb.every((r) => !r.hovered),
    JSON.stringify(withThumb.filter((r) => r.hovered).map((r) => r.theme)));
  const uniq = new Set(withThumb.map((r) => r.thumb));
  ok('十套主题 thumb 色两两不同（确实读变量而非写死）', uniq.size === 10, `${uniq.size}/10 种`);
  ok('十套主题 thumb 均为 55% 半透明', withThumb.every((r) => /0\.55\)/.test(r.thumb)),
    JSON.stringify([...new Set(withThumb.map((r) => r.thumb))].slice(0, 3)));

  // 重点两套：算 thumb 合成色与底色的对比度（判断会不会糊成一片）
  out.push('');
  out.push('【E-2. 重点两套的 thumb 可辨性（合成到容器底色后算对比度）】');
  const contrast = await conn.evaluate(`(() => {
    const hex = (h) => {
      h = (h || '').trim().replace('#','');
      if (h.length === 3) h = h.split('').map(c => c + c).join('');
      if (h.length !== 6) return null;
      return [parseInt(h.slice(0,2),16), parseInt(h.slice(2,4),16), parseInt(h.slice(4,6),16)];
    };
    const lum = (a) => {
      const f = a.map(v => { v /= 255; return v <= 0.03928 ? v/12.92 : Math.pow((v + 0.055)/1.055, 2.4); });
      return 0.2126*f[0] + 0.7152*f[1] + 0.0722*f[2];
    };
    const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05); };
    const res = [];
    for (const t of ['black-crystal','candle-night','graphite','deep-night','default']) {
      document.documentElement.setAttribute('data-theme', t);
      const cs = getComputedStyle(document.documentElement);
      const mu = hex(cs.getPropertyValue('--text-muted'));
      const bg = hex(cs.getPropertyValue('--bg-editor'));
      if (!mu || !bg) { res.push({ theme: t, err: 'hex 解析失败' }); continue; }
      // 55% muted over bg（与 color-mix in srgb 的线性插值一致）
      const mix = mu.map((c, i) => c*0.55 + bg[i]*0.45);
      res.push({ theme: t, muted: cs.getPropertyValue('--text-muted').trim(), bgc: cs.getPropertyValue('--bg-editor').trim(),
                 mixed: mix.map(v => Math.round(v)), ratioVsBg: +ratio(mix, bg).toFixed(2) });
    }
    return res;
  })()`);
  for (const c of contrast) {
    if (c.err) { info(`${c.theme.padEnd(14)} ${c.err}`); continue; }
    info(`${c.theme.padEnd(14)} muted=${c.muted.padEnd(8)} bg=${c.bgc.padEnd(8)} 合成=rgb(${c.mixed.join(',')})  对比度=${c.ratioVsBg}:1`);
  }
  const bc = contrast.find((c) => c.theme === 'black-crystal');
  const cn = contrast.find((c) => c.theme === 'candle-night');
  ok('black-crystal（#858585 灰 / 纯黑底）thumb 可见', bc && !bc.err && bc.ratioVsBg > 1.5, bc ? `${bc.ratioVsBg}:1` : '缺失');
  ok('candle-night（#978a76 暖褐 / 褐底）thumb 可见', cn && !cn.err && cn.ratioVsBg > 1.2, cn ? `${cn.ratioVsBg}:1` : '缺失');

  // ══════════ F. 用户红字：拖动不加粗 ══════════
  out.push('');
  out.push('【F. 拖动不加粗（用户 2026-12-10 明确要求）】');
  const activeTest = await conn.evaluate(`(() => {
    document.documentElement.setAttribute('data-theme','default');
    // 造一个真实可滚容器，实测 :active 前后占用宽度
    let d = document.getElementById('qa172-active');
    if (d) d.remove();
    d = document.createElement('div');
    d.id = 'qa172-active';
    d.style.cssText = 'position:fixed;left:2px;top:2px;width:240px;height:160px;overflow-y:scroll;z-index:2147483000';
    d.innerHTML = '<div style="height:1400px"></div>';
    document.body.appendChild(d);
    const barNormal = d.offsetWidth - d.clientWidth;
    const barComputed = getComputedStyle(d, '::-webkit-scrollbar').width;
    d.classList.add('qa-dragging-probe');
    // 模拟拖动：加一个 :active 状态无法直接造，改为读 CSS 规则本身声明
    // —— 真实判据是「规则里 active 只改 background-color，不改 width」
    const rules = [];
    const walk = (list) => { for (const r of list) {
      const sel = (r.selectorText || '').replace(/\\s+/g,'');
      if (sel.includes('-webkit-scrollbar')) rules.push([sel, r.style.cssText]);
      if (r.cssRules && r.cssRules.length) walk(r.cssRules);
    }};
    for (const ss of document.styleSheets) { try { walk(ss.cssRules); } catch {} }
    d.remove();
    return { barNormal, barComputed, rules: rules.filter(([s]) => s.includes('thumb:active') || s === '::-webkit-scrollbar' || s === '::-webkit-scrollbar-thumb') };
  })()`);
  info(`常态占位宽 ${activeTest.barNormal}px（DPR=${dpr}，10px CSS → 取整后 ${Math.round(10 * dpr)} 物理像素，offset 差读到 ${activeTest.barNormal} 属正常）`);
  for (const [sel, css] of activeTest.rules) info(`  ${sel}  →  ${css}`);
  const activeRule = activeTest.rules.find(([s]) => s.includes('thumb:active'))?.[1] ?? '';
  ok('thumb:active 规则存在', activeRule.length > 0);
  ok('thumb:active 只改颜色、不改宽度（拖动不加粗）',
    activeRule.length > 0 && !/width/.test(activeRule) && /background-color/.test(activeRule), activeRule);
  ok('常态滚动条 computed 占位 10px（与规则 width 一致）', activeTest.barComputed === '10px', `${activeTest.barComputed} / offset 差 ${activeTest.barNormal}px`);

  // ══════════ G. 全应用可滚动区域（三重证法）══════════
  // 第一版判据太松（抓到外层包裹 div），第二版判据太死（要求空面板溢出，本来就是空的）。
  // 真正要回答的是 lead 的两个风险：「滚动条不见了」和「双滚动条」。
  // 这两个都有比抽样更彻底的证法：
  //   G-1 静态穷举 —— 全应用「让滚动条消失」只有 display:none 与 scrollbar-width:none 两种写法，
  //       在 dist CSS 里数次数并逐个核对是不是设计要的。数得清就是彻底证明，抽样反而弱。
  //   G-2 动态实测 —— 真实业务容器里，真有滚动条的到底多宽。
  //   G-3 覆盖全量 —— 逐个业务容器的伪元素 computed（不需要真的溢出，规则是全局的）。
  out.push('');
  out.push('【G. 全应用可滚动区域（三重证法）】');

  // ── G-1 静态穷举
  const cssText = diskCss.toString('utf8');
  const countRe = (re) => (cssText.match(re) ?? []).length;
  const nDisplayNone = countRe(/::-webkit-scrollbar\{display:none\}/g);
  const nSbWidthNone = countRe(/scrollbar-width:none/g);
  const nSbColor = countRe(/scrollbar-color/g);
  info(`dist CSS: ::-webkit-scrollbar{display:none} × ${nDisplayNone}，scrollbar-width:none × ${nSbWidthNone}，scrollbar-color × ${nSbColor}`);
  // 逐条列出 display:none 的选择器
  const noneSelectors = [...cssText.matchAll(/([^{}]*?)::-webkit-scrollbar\{display:none\}/g)].map((m) => m[1].trim());
  for (const sel of noneSelectors) info(`   display:none 作用于: ${sel}`);
  ok('「滚动条消失」只有 2 处，且都是设计要隐藏的顶栏/标签栏',
    noneSelectors.length === 2 && noneSelectors.every((s) => /\.top-toolbar|\.tab-strip/.test(s)),
    JSON.stringify(noneSelectors));
  ok('scrollbar-width:none 也只有这 2 处（无第三处偷偷隐藏）', nSbWidthNone === 2, `${nSbWidthNone} 次`);
  ok('scrollbar-color 全文 0 次（不会把 ::-webkit-scrollbar 顶掉退回 15px）', nSbColor === 0, `${nSbColor} 次`);

  // ── G-2 动态：真实业务容器真有滚动条的宽度
  out.push('   —— G-2 真实出条的容器实测 ——');
  const live = await conn.evaluate(`(() => {
    const res = [];
    for (const e of document.querySelectorAll('*')) {
      const cs = getComputedStyle(e);
      if (cs.overflowY !== 'auto' && cs.overflowY !== 'scroll') continue;
      if (e.scrollHeight <= e.clientHeight + 1) continue;
      const b = e.getBoundingClientRect();
      if (b.width < 80 || b.height < 60 || !e.getClientRects().length) continue;
      const bx = parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth);
      const th = getComputedStyle(e, '::-webkit-scrollbar-thumb');
      const bar = getComputedStyle(e, '::-webkit-scrollbar');
      res.push({
        cls: (typeof e.className === 'string' ? e.className : e.tagName).slice(0, 32),
        sbComputed: bar.width, display: bar.display,
        net: +Math.max(0, (e.offsetWidth - e.clientWidth) - bx).toFixed(2),
        radius: th.borderRadius, thumb: th.backgroundColor,
        parentScrolled: (() => { let p = e.parentElement; while (p) { const c = getComputedStyle(p); if ((c.overflowY === 'auto' || c.overflowY === 'scroll') && p.offsetWidth - p.clientWidth > 0) return true; p = p.parentElement; } return false; })(),
      });
    }
    return res;
  })()`);
  const liveReal = (live ?? []).filter((e) => e.display !== 'none');
  for (const e of liveReal) info(`   ${e.cls.padEnd(26)} computed=${e.sbComputed} 净占位=${e.net}px radius=${e.radius}${e.parentScrolled ? '  ⚠父级也可滚' : ''}`);
  ok('真实出条容器 computed 全为 10px', liveReal.every((e) => e.sbComputed === '10px'), JSON.stringify([...new Set(liveReal.map((e) => e.sbComputed))]));
  ok('真实出条容器 thumb 圆角全为 5px', liveReal.every((e) => e.radius === '5px'), JSON.stringify([...new Set(liveReal.map((e) => e.radius))]));
  ok('真实出条容器 thumb 全为 55% 半透明', liveReal.every((e) => /0\.55\)/.test(e.thumb)), JSON.stringify([...new Set(liveReal.map((e) => e.thumb))].slice(0, 2)));
  ok('无双滚动条（父子同时可滚且都出条）', liveReal.filter((e) => e.parentScrolled).length === 0,
    JSON.stringify(liveReal.filter((e) => e.parentScrolled).map((e) => e.cls)));

  // ── G-3 覆盖全量：把每个业务面板真的打开，逐个读伪元素 computed
  // 说明：::-webkit-scrollbar 是选择器无关的全局规则，与内容是否溢出无关，
  // 所以「打开面板 → 读 computed」就能判定，不需要凑出溢出内容。
  out.push('   —— G-3 逐个打开业务面板后读伪元素 ——');
  const clearAll = async () => {
    for (let i = 0; i < 5; i++) {
      await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await sleep(120);
    }
    await conn.evaluate(`(() => { document.querySelectorAll('.tw-icon-btn[title="关闭"]').forEach(b => b.click()); return true; })()`);
    await sleep(280);
  };
  const clickTbBtn = async (prefix) => {
    const r = await conn.evaluate(`(() => {
      const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
      const b = [...(w ?? document).querySelectorAll('button.tb')].find(x => (x.title || '').startsWith(${JSON.stringify(prefix)}));
      if (b) { b.click(); return true; } return false;
    })()`);
    await sleep(650);
    return r;
  };
  const business = [
    ['正文', '.editor-content', null],
    ['左栏目录', '.tree-list', null],
    ['查找替换', '.find-replace', '查找替换'],
    ['一致性检查', '.cons-body', '一致性检查'],
    ['设置内容区', '.tw-settings-content', '设置'],
    ['设置导航', '.tw-settings-nav', '设置'],
    ['双栏对照', '.cp-body', '分屏对照'],
    ['导出弹窗', '.ex-chapters', '导出'],
    ['成稿预览画布', '.os-canvas', '成稿预览'],
    ['成稿预览文本', '.os-text', '成稿预览'],
  ];
  const perPanel = [];
  for (const [label, sel, opener] of business) {
    await clearAll();
    if (opener) await clickTbBtn(opener);
    const r = await conn.evaluate(`(() => {
      const e = document.querySelector(${JSON.stringify(sel)});
      if (!e || !e.getClientRects().length) return { absent: true };
      const bar = getComputedStyle(e, '::-webkit-scrollbar');
      const th = getComputedStyle(e, '::-webkit-scrollbar-thumb');
      return { sb: bar.width, display: bar.display, radius: th.borderRadius, thumb: th.backgroundColor };
    })()`);
    perPanel.push({ label, sel, ...r });
  }
  await clearAll();
  const present = perPanel.filter((p) => !p.absent);
  const absent = perPanel.filter((p) => p.absent);
  for (const p of present) info(`   ${p.label.padEnd(14)} ${p.sel.padEnd(22)} computed=${p.sb} display=${p.display} radius=${p.radius}`);
  for (const p of absent) info(`   ${p.label.padEnd(14)} ${p.sel.padEnd(22)} ⚠ 未打开（该面板当次未渲染）`);
  ok('打开后读到的业务容器 ≥5 个', present.length >= 5, `${present.length}/${business.length}`);
  ok('所有已打开业务容器的 computed 条宽均为 10px', present.every((p) => p.sb === '10px'),
    JSON.stringify(present.filter((p) => p.sb !== '10px').map((p) => [p.label, p.sb])));
  ok('所有已打开业务容器均未被 display:none 关掉', present.every((p) => p.display !== 'none'),
    JSON.stringify(present.filter((p) => p.display === 'none').map((p) => p.label)));
  ok('所有已打开业务容器 thumb 圆角均为 5px', present.every((p) => p.radius === '5px'),
    JSON.stringify([...new Set(present.map((p) => p.radius))]));
  ok('所有已打开业务容器 thumb 均为 55% 半透明', present.every((p) => /0\.55\)/.test(p.thumb ?? '')),
    JSON.stringify([...new Set(present.map((p) => p.thumb))].slice(0, 2)));

// ══════════ H. 独立窗（面板 / 脑图）也吃到全局规则 ══════════
  // 独立窗是另一份 WebView2 page target，共用同一份 CSS 但**独立加载**，
  // 必须单独取证 —— 主窗对了不代表独立窗对（历史上就出过独立窗样式漏掉的问题）。
  out.push('');
  out.push('【H. 独立窗（面板 / 脑图）】');
  const openIndep = async (which) => {
    const okClick = await conn.evaluate(`(() => {
      const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
      const b = [...(w ?? document).querySelectorAll('button.tb')].find(x => (x.title || '').startsWith(${JSON.stringify(which)}));
      if (b) { b.click(); return true; } return false;
    })()`);
    await sleep(2600);
    return okClick;
  };
  const listTargets = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter((x) => x.type === 'page');
  const probeWindow = async (urlPart, label) => {
    const t = (await listTargets()).find((x) => x.url.includes(urlPart));
    if (!t) { info(`   ${label}: ⚠ 未出现 page target`); return null; }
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
    await sleep(1400);
    const r = await evaluate(`(async () => {
      // 独立窗可能还没加载完样式，等一下
      for (let i = 0; i < 20 && !document.styleSheets.length; i++) await new Promise(r => setTimeout(r, 120));
      const sheets = [...document.styleSheets].map(s => s.href ? s.href.split('/').pop() : 'inline');
      // 找任意可滚容器；找不到就退化为读 body 上的伪元素
      const cands = [...document.querySelectorAll('*')].filter(e => {
        const cs = getComputedStyle(e);
        return (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && e.scrollHeight > e.clientHeight + 1 && e.getBoundingClientRect().width > 80;
      });
      const e = cands.sort((a, b) => b.clientHeight - a.clientHeight)[0] || document.body;
      const bar = getComputedStyle(e, '::-webkit-scrollbar');
      const th = getComputedStyle(e, '::-webkit-scrollbar-thumb');
      const rootTh = getComputedStyle(document.documentElement, '::-webkit-scrollbar-thumb');
      return {
        sheets,
        cls: (typeof e.className === 'string' ? e.className : e.tagName).slice(0, 30),
        found: cands.length,
        sb: bar.width,
        display: bar.display,
        radius: th.borderRadius,
        thumb: th.backgroundColor || rootTh.backgroundColor,
        scColor: (() => { let n = 0; for (const ss of document.styleSheets) { try { for (const r of ss.cssRules) if ((r.cssText||'').includes('scrollbar-color')) n++; } catch {} } return n; })(),
      };
    })()`);
    ws.close();
    info(`   ${label}: 样式表=${JSON.stringify(r.sheets)} 可滚容器=${r.found} 取样=${r.cls}`);
    info(`      computed=${r.sb} display=${r.display} radius=${r.radius} thumb=${r.thumb} scrollbar-color=${r.scColor}`);
    return r;
  };

  const wins = [];
  // 脑图窗（T01 相关的那扇）
  await openIndep('脑图');
  wins.push(['脑图窗', await probeWindow('view=mindmap', '脑图窗')]);
  // 面板窗（角色 / 设定 / 大纲 / AI）
  await openIndep('');
  const openPanel = await conn.evaluate(`(() => {
    const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
    const b = [...(w ?? document).querySelectorAll('button')].find(x => /独立窗口|新窗口/.test(x.title || ''));
    if (b) { b.click(); return true; } return false;
  })()`);
  await sleep(2400);
  wins.push(['面板窗', await probeWindow('view=panel', '面板窗')]);

  const got = wins.filter(([, r]) => r);
  ok('至少取到 1 个独立窗的样式表', got.length >= 1, `${got.length} 个`);
  for (const [name, r] of got) {
    ok(`${name} computed 条宽 10px`, r.sb === '10px', `${r.sb}`);
    ok(`${name} 未被 display:none 关掉`, r.display !== 'none', `${r.display}`);
    ok(`${name} 无 scrollbar-color（不会退回 15px）`, r.scColor === 0, `${r.scColor} 条`);
  }

  conn.close();
} catch (e) {
  ok('脚本执行', false, String(e.message).slice(0, 300));
} finally {
  child.kill();
  await sleep(800);
  try { rmSync(dataDir, { recursive: true, force: true }); rmSync(profileDir, { recursive: true, force: true }); } catch {}
}

console.log(out.join('\n'));
console.log(`\n${fail === 0 ? 'ALL PASS' : `${fail} FAIL`}`);
mkdirSync('tests/logs', { recursive: true });
writeFileSync('tests/logs/qa-172-scrollbar-independent.log', out.join('\n') + '\n');
process.exit(fail === 0 ? 0 : 1);