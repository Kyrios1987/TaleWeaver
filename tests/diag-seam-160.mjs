// D160-3 取证脚本（诊断用，非断言型）：主窗 / 面板独立窗 / 脑图独立窗
// 「描边缺下边与右边」根因定位。
//
// 取证维度（每窗都做）：
//   1. 视口链：window.innerWidth/innerHeight、devicePixelRatio、
//      html/body/#root/根盒 的 getBoundingClientRect + offsetWidth/Height +
//      scrollWidth/Height + clientWidth/Height（找出「根盒比视口大」的那一层）
//   2. 四边中点 elementFromPoint 命中链（看最外圈是谁在画）
//   3. 全窗 PNG 截图 + 手工解码：四边中点各向内 0..5 像素的颜色序列
//      （能直接看出下 / 右边那 1px 粉线在不在、在第几个像素）
//   4. 全屏截图（captureBeyondViewport + clip 到屏幕）与 WebView 截图对照，
//      区分「WebView 里就没画」与「画了但被窗口客户区裁掉」
//
// 用法：node tests/diag-seam-160.mjs [exe路径]
//   默认 release/portable-1.6.0/TaleWeaver.exe（复现用户实机那一版）
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import zlib from 'node:zlib';
import {
  launchApp, mainConn, windowConn, readyBookshelf, seedProject, openProject,
  clickRail, clickTb, projectRoot, artifactsDir, until, sleep, defaultExe,
} from './qa-160-lib.mjs';

const exe = resolve(process.argv[2] ?? defaultExe);
const TAG = process.argv[3] ?? '160';

/** 最小 PNG 解码（IHDR + IDAT zlib + 5 种 filter） */
function decodePng(buf) {
  let pos = 8, w = 0, h = 0, colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    if (type === 'IHDR') { w = buf.readUInt32BE(pos + 8); h = buf.readUInt32BE(pos + 12); colorType = buf[pos + 17]; }
    if (type === 'IDAT') idat.push(buf.subarray(pos + 8, pos + 8 + len));
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const ch = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = w * ch;
  const out = Buffer.alloc(h * stride);
  let rp = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[rp++];
    const row = raw.subarray(rp, rp + stride); rp += stride;
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    const cur = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0, b = prev[x], c = x >= ch ? prev[x - ch] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      cur[x] = v;
    }
  }
  return { w, h, ch, data: out };
}

const geomScript = rootSel => `(() => {
  const box = el => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return {
      tag: el.tagName + (el.id ? '#' + el.id : '') + '.' + (el.className || '').toString().split(' ')[0],
      rect: { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2), right: +r.right.toFixed(2), bottom: +r.bottom.toFixed(2) },
      offset: { w: el.offsetWidth, h: el.offsetHeight },
      scroll: { w: el.scrollWidth, h: el.scrollHeight },
      client: { w: el.clientWidth, h: el.clientHeight },
      css: { height: s.height, width: s.width, overflow: s.overflow, position: s.position, display: s.display, boxSizing: s.boxSizing, margin: s.margin, padding: s.padding, border: s.borderWidth },
    };
  };
  const root = document.querySelector(${JSON.stringify(rootSel)});
  const r = root ? root.getBoundingClientRect() : null;
  const hit = (x, y) => {
    const el = document.elementFromPoint(x, y);
    if (!el) return null;
    return el.tagName + '.' + (el.className || '').toString().slice(0, 50);
  };
  const after = root ? getComputedStyle(root, '::after') : null;
  return {
    dpr: window.devicePixelRatio,
    inner: { w: window.innerWidth, h: window.innerHeight },
    outer: { w: window.outerWidth, h: window.outerHeight },
    docEl: { clientW: document.documentElement.clientWidth, clientH: document.documentElement.clientHeight, scrollW: document.documentElement.scrollWidth, scrollH: document.documentElement.scrollHeight },
    chain: [box(document.documentElement), box(document.body), box(document.getElementById('root')), box(root)],
    rootRect: r ? { w: +r.width.toFixed(2), h: +r.height.toFixed(2) } : null,
    after: after ? { content: after.content, border: after.borderTopWidth + ' ' + after.borderTopColor, inset: after.inset, radius: after.borderTopLeftRadius, zIndex: after.zIndex } : null,
    accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
    theme: document.documentElement.dataset.theme ?? '(none)',
    hits: r ? {
      top: hit(r.left + r.width / 2, r.top + 0.5),
      bottom: hit(r.left + r.width / 2, r.bottom - 0.5),
      left: hit(r.left + 0.5, r.top + r.height / 2),
      right: hit(r.right - 0.5, r.top + r.height / 2),
      bottomOut: hit(r.left + r.width / 2, r.bottom + 0.5),
      rightOut: hit(r.right + 0.5, r.top + r.height / 2),
    } : null,
  };
})()`;

/** 四边中点向内 0..5 px 的像素序列 */
function edgeScan(img) {
  const px = (x, y) => {
    if (x < 0 || y < 0 || x >= img.w || y >= img.h) return null;
    const i = (y * img.w + x) * img.ch;
    return [img.data[i], img.data[i + 1], img.data[i + 2], img.ch === 4 ? img.data[i + 3] : 255].join(',');
  };
  const mx = img.w >> 1, my = img.h >> 1;
  const seq = (fn) => Array.from({ length: 6 }, (_, k) => fn(k)).join(' | ');
  return {
    size: `${img.w}x${img.h} ch=${img.ch}`,
    top: seq(k => px(mx, k)),
    bottom: seq(k => px(mx, img.h - 1 - k)),
    left: seq(k => px(k, my)),
    right: seq(k => px(img.w - 1 - k, my)),
  };
}

async function probe(conn, rootSel, label) {
  const g = await conn.evaluate(geomScript(rootSel));
  console.log(`\n===== ${label} 几何取证 =====`);
  console.log(JSON.stringify(g, null, 1));
  const { data } = await conn.send('Page.captureScreenshot', { format: 'png' });
  const file = join(artifactsDir, `diag-seam-${TAG}-${label}.png`);
  writeFileSync(file, Buffer.from(data, 'base64'));
  const img = decodePng(Buffer.from(data, 'base64'));
  console.log(`----- ${label} WebView 截图四边中点向内 0..5px（r,g,b,a；外→内）-----`);
  console.log(JSON.stringify(edgeScan(img), null, 1));
  console.log(`截图：${file}`);
  return g;
}

let inst = null;
const sockets = [];
try {
  inst = await launchApp({ exe, tag: `diag-seam-${TAG}` });
  const main = await mainConn(inst);
  sockets.push(main);
  await readyBookshelf(main);
  await probe(main, '.app-shell', 'main-shelf');

  await seedProject(main, '缺边取证甲', ['第一段正文。', '第二段正文。']);
  await seedProject(main, '缺边取证乙', ['另一部作品的正文。']);
  await openProject(main, '缺边取证甲');
  await openProject(main, '缺边取证乙');
  await sleep(600);
  await probe(main, '.app-shell', 'main-writer');

  // 面板独立窗（设定）
  if (await clickRail(main, '设定')) {
    await until(() => main.evaluate(`[...document.querySelectorAll('.tw-list-control button')].some(b => b.title === '在独立窗口中打开此面板')`), '设定面板控制行未出现');
    await main.evaluate(`[...document.querySelectorAll('.tw-list-control button')].find(b => b.title === '在独立窗口中打开此面板').click()`);
    const pwin = await windowConn(inst, 'view=panel', '面板独立窗未打开');
    sockets.push(pwin);
    await until(() => pwin.visible('.desk-window'), '面板窗根未渲染');
    await sleep(700);
    await probe(pwin, '.desk-window', 'panel');
  }

  // 脑图独立窗
  await main.send('Page.bringToFront');
  if (await clickTb(main, '脑图')) {
    const mwin = await windowConn(inst, 'view=mindmap', '脑图独立窗未打开');
    sockets.push(mwin);
    await until(() => mwin.visible('.mm-window'), '脑图窗根未渲染');
    await sleep(900);
    await probe(mwin, '.mm-window', 'mindmap');
  }
  console.log('\nDONE diag-seam');
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  inst?.app.kill();
}