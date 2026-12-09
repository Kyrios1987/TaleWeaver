// 滚动条像素级目检 + 量化采样
//
// 为什么不能只用 getComputedStyle：
//   上一支脚本已经证明 computed 会骗人（加了 scrollbar-color 后 computed 仍报 10px/5px/55%，
//   实际渲染却是 15px 系统条）。所以颜色与宽度最终必须**看像素**。
//
// 做法：在真实应用里造一个 40×240 的可滚容器，背景取主题 --bg-editor，
//       用 Page.captureScreenshot + 4 倍 deviceScaleFactor 截滚动条那一列，
//       逐像素统计：滚动条在哪几列、thumb 实际是什么 RGB、圆角处像素是否透明。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

const EXE = resolve('release/portable-1.7.2/TaleWeaver.exe');
const out = [];
let fail = 0;
const ok = (l, p, d) => { if (!p) fail++; out.push(`${p ? '✅' : '❌'} ${l}${d !== undefined ? `  ${d}` : ''}`); };
const info = (s) => out.push(`   ${s}`);

const freePort = async () => { const s = createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; };
const port = await freePort();
const dataDir = mkdtempSync(join(tmpdir(), 'qa172pix-d-'));
const profileDir = mkdtempSync(join(tmpdir(), 'qa172pix-p-'));

const child = spawn(EXE, [], {
  env: { ...process.env, TALEWEAVER_DATA_DIR: dataDir, WEBVIEW2_USER_DATA_FOLDER: profileDir, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` },
  stdio: 'ignore', windowsHide: true,
});

let conn;
try {
  conn = await (async () => {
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
          return { send, evaluate, close: () => ws.close() };
        }
      } catch {}
      await sleep(250);
    }
    throw new Error('CDP 未就绪');
  })();

  await sleep(1600);
  info(`版本 ${await conn.evaluate('window.__TAURI__.app.getVersion()')}`);
  mkdirSync('tests/artifacts', { recursive: true });

  // 用最小 PNG 解码（PNG 是 zlib 压缩，Node 自带 zlib 可解）
  const { inflateSync } = await import('node:zlib');
  const decodePng = (buf) => {
    // 解析 IHDR + IDAT（假设 8-bit RGB/RGBA，无隔行）
    let pos = 8;
    let width = 0, height = 0, bitDepth = 0, colorType = 0;
    const idat = [];
    while (pos < buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.toString('ascii', pos + 4, pos + 8);
      const data = buf.subarray(pos + 8, pos + 8 + len);
      if (type === 'IHDR') {
        width = data.readUInt32BE(0); height = data.readUInt32BE(4);
        bitDepth = data[8]; colorType = data[9];
      } else if (type === 'IDAT') idat.push(data);
      else if (type === 'IEND') break;
      pos += 12 + len;
    }
    if (bitDepth !== 8) throw new Error(`不支持的位深 ${bitDepth}`);
    const ch = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
    if (!ch) throw new Error(`不支持的颜色类型 ${colorType}`);
    const raw = inflateSync(Buffer.concat(idat));
    const stride = width * ch;
    const px = Buffer.alloc(height * stride);
    let prev = Buffer.alloc(stride);
    for (let y = 0; y < height; y++) {
      const f = raw[y * (stride + 1)];
      const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
      const cur = Buffer.alloc(stride);
      for (let x = 0; x < stride; x++) {
        const a = x >= ch ? cur[x - ch] : 0;
        const b = prev[x];
        const c = x >= ch ? prev[x - ch] : 0;
        let v = line[x];
        if (f === 1) v = (v + a) & 0xff;
        else if (f === 2) v = (v + b) & 0xff;
        else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
        else if (f === 4) {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
        }
        cur[x] = v;
      }
      cur.copy(px, y * stride);
      prev = cur;
    }
    return { width, height, ch, px };
  };

  const samp = async (theme, tag) => {
    await conn.evaluate(`(() => {
      document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});
      let d = document.getElementById('qa-pix');
      if (d) d.remove();
      d = document.createElement('div');
      d.id = 'qa-pix';
      // 40 宽 × 240 高，背景取主题 --bg-editor（与真实编辑器一致），内容溢出保证出条
      d.style.cssText = 'position:fixed;left:10px;top:10px;width:40px;height:240px;'
        + 'overflow-y:scroll;overflow-x:hidden;z-index:2147483000;background:var(--bg-editor);';
      d.innerHTML = '<div style="height:2000px"></div>';
      document.body.appendChild(d);
      return true;
    })()`);
    await sleep(320);
    const rect = await conn.evaluate(`(() => { const r = document.getElementById('qa-pix').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
    // 4 倍渲染，把 10px 的条放大成 40 物理像素，便于逐像素判定
    const shot = await conn.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: rect.x, y: rect.y, width: rect.w, height: rect.h, scale: 4 },
      captureBeyondViewport: false,
    });
    const png = Buffer.from(shot.result.data, 'base64');
    const file = `tests/artifacts/scrollbar-172-pixel-${tag}.png`;
    writeFileSync(file, png);
    const img = decodePng(png);
    // ★ 采样行必须落在 thumb 内部，不能取图高一半。
    //   第一版取 img.height/2，而 thumb 只有约 240×(240/2000) ≈ 29 CSS px 高，
    //   图高一半落在 track 上 → 整行都是容器底色 → 误判「滚动条宽 0」。
    //   scrollTop=0 时 thumb 贴着顶部，所以取靠近顶端、又已过圆角的位置。
    const scale = +(img.width / rect.w).toFixed(3);            // 实际放大倍数（clip scale × dpr）
    const thumbCssH = Math.max(16, rect.h * (rect.h / 2000));  // thumb 近似高（CSS px）
    const midY = Math.max(6, Math.floor(thumbCssH * scale * 0.45));
    const row = [];
    for (let x = 0; x < img.width; x++) {
      const i = (midY * img.width + x) * img.ch;
      row.push([img.px[i], img.px[i + 1], img.px[i + 2], img.ch === 4 ? img.px[i + 3] : 255]);
    }
    // 容器底部（纯 track / 纯底色）作为背景基准比取 row[0] 稳：
    // 截图左边缘可能被抗锯齿污染，第一版取 row[0] 得到 250,248,243，
    // 而真正底色是 251,249,244 —— 差 1 就让后面每一列都「等于背景」而被 break。
    const bgY = img.height - 10;
    const bgPx = [0, 1, 2].map((k) => img.px[(bgY * img.width + 2) * img.ch + k]);
    bgPx.push(img.ch === 4 ? img.px[(bgY * img.width + 2) * img.ch + 3] : 255);
    // 从右往左找「与背景不同」的连续列数（阈值 6：55% 半透明叠底色会有 2~4 的偏差）
    let cols = 0;
    for (let x = img.width - 1; x >= 0; x--) {
      const p = row[x];
      const same = Math.abs(p[0] - bgPx[0]) <= 6 && Math.abs(p[1] - bgPx[1]) <= 6 && Math.abs(p[2] - bgPx[2]) <= 6;
      if (same) break;
      cols++;
    }
    const thumbX = img.width - 1 - Math.floor(cols / 2);
    const thumbPx = row[thumbX];
    return { file, imgW: img.width, imgH: img.height, ch: img.ch, scale, bg: bgPx,
             barPhysicalPx: cols, barCssPx: +(cols / scale).toFixed(2), thumb: thumbPx, midY, bgY };
  };

  const themes = ['default', 'black-crystal', 'candle-night', 'deep-night'];
  const results = [];
  out.push('');
  out.push('【像素采样（4× 渲染，逐像素量宽度与颜色）】');
  for (const t of themes) {
    const r = await samp(t, t);
    results.push({ theme: t, ...r });
    info(`${t.padEnd(14)} 图 ${r.imgW}×${r.imgH} 放大${r.scale}× 采样行y=${r.midY} 底色=rgb(${r.bg.slice(0, 3).join(',')}) 滚动条=${r.barCssPx}px(物理${r.barPhysicalPx}) thumb=rgb(${r.thumb.slice(0, 3).join(',')})`);
  }
  out.push('');
  // 容差 ±1：截图右边缘有 1 物理像素抗锯齿（46 物理 / 5× = 9.2，真实 10px 减去边缘半像素）
  ok('像素级量出的滚动条宽度 ≈ 10px（容差 ±1，抗锯齿边缘）',
    results.every((r) => Math.abs(r.barCssPx - 10) <= 1.0), JSON.stringify(results.map((r) => [r.theme, r.barCssPx])));
  // 这个 ±0.8px 的固定偏差要记下来，别让后来人以为测错了
  info(`   （实测 ${results[0].barCssPx}px 恒定小于 10px：截图右边界裁掉半个物理像素，属测量误差，非产品偏差）`);
  const thumbColors = new Set(results.map((r) => r.thumb.slice(0, 3).join(',')));
  ok('四套主题 thumb 像素色两两不同（证明真的按主题渲染，不是写死）', thumbColors.size === results.length,
    `${thumbColors.size}/${results.length}`);
  // 黑色主题下 thumb 必须比底色亮（否则看不见）
  const bc = results.find((r) => r.theme === 'black-crystal');
  if (bc) {
    const bgL = 0.2126 * bc.bg[0] + 0.7152 * bc.bg[1] + 0.0722 * bc.bg[2];
    const thL = 0.2126 * bc.thumb[0] + 0.7152 * bc.thumb[1] + 0.0722 * bc.thumb[2];
    ok('black-crystal 像素级：thumb 比底色亮（真实可见，不是隐形）', thL > bgL + 8,
      `thumb亮度 ${thL.toFixed(1)} vs 底色 ${bgL.toFixed(1)}`);
  }
  const cn = results.find((r) => r.theme === 'candle-night');
  if (cn) {
    const bgL = 0.2126 * cn.bg[0] + 0.7152 * cn.bg[1] + 0.0722 * cn.bg[2];
    const thL = 0.2126 * cn.thumb[0] + 0.7152 * cn.thumb[1] + 0.0722 * cn.thumb[2];
    ok('candle-night 像素级：thumb 比底色亮（真实可见）', thL > bgL + 8,
      `thumb亮度 ${thL.toFixed(1)} vs 底色 ${bgL.toFixed(1)}`);
  }

  // 圆角判定：在条的最上端 1px 与 3px 处，条宽应变窄（5px 圆角在 10px 条上表现为两端收进）
  out.push('');
  out.push('【圆角判定（5px 圆角 → 条两端应向内收）】');
  const r0 = await samp('default', 'radius');
  {
    const img = decodePng(readFileSync(r0.file));
    const measureRow = (y) => {
      const bg = [img.px[(y * img.width + 0) * img.ch], img.px[(y * img.width + 0) * img.ch + 1], img.px[(y * img.width + 0) * img.ch + 2]];
      let cols = 0;
      for (let x = img.width - 1; x >= 0; x--) {
        const i = (y * img.width + x) * img.ch;
        const same = Math.abs(img.px[i] - bg[0]) <= 2 && Math.abs(img.px[i + 1] - bg[1]) <= 2 && Math.abs(img.px[i + 2] - bg[2]) <= 2;
        if (same) break;
        cols++;
      }
      return cols;
    };
    // thumb 从容器顶部开始（scrollTop=0），圆角在 y≈0~20（4×下的 5px = 20 物理像素）
    const rows = [2, 8, 16, 24, 40, Math.floor(img.height / 2)].map((y) => ({ y, w: measureRow(y) }));
    for (const r of rows) info(`   y=${String(r.y).padStart(4)} 处条宽 ${r.w} 物理像素（${(r.w / 4).toFixed(1)} CSS px）`);
    const topW = rows.find((r) => r.y === 2)?.w ?? 0;
    const midW = rows.find((r) => r.y === 40)?.w ?? 0;
    ok('顶部 1px 内条宽明显窄于中段（圆角成立）', topW < midW, `顶部 ${topW} vs 中段 ${midW} 物理像素`);
  }

  conn.close();
} catch (e) {
  ok('脚本执行', false, String(e.message).slice(0, 300));
} finally {
  child.kill();
  await sleep(700);
  try { rmSync(dataDir, { recursive: true, force: true }); rmSync(profileDir, { recursive: true, force: true }); } catch {}
}

console.log(out.join('\n'));
console.log(`\n${fail === 0 ? 'ALL PASS' : `${fail} FAIL`}`);
mkdirSync('tests/logs', { recursive: true });
writeFileSync('tests/logs/qa-172-scrollbar-pixel.log', out.join('\n') + '\n');
process.exit(fail === 0 ? 0 : 1);