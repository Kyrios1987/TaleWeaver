// 1.7.1 vs 1.7.2 滚动条并排像素对比（用户视角的"改好了没"）
//
// 前面的脚本证明了「规则进了包」「宽度是 10px」「颜色跟随主题」。
// 但用户的原始诉求是「滚动条太丑，优化一下」——那是个**观感**判断。
// 所以最后一步必须给出两个版本的同一场景像素图，肉眼可比。
//
// 做法：同一套 DOM（同尺寸容器、同内容、同背景变量），
//       分别在 1.7.1 与 1.7.2 里 5× 截滚动条那一列，输出并排 PNG + 逐像素统计表。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { inflateSync, deflateSync } from 'node:zlib';

const out = [];
let fail = 0;
const ok = (l, p, d) => { if (!p) fail++; out.push(`${p ? '✅' : '❌'} ${l}${d !== undefined ? `  ${d}` : ''}`); };
const info = (s) => out.push(`   ${s}`);

const freePort = async () => { const s = createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; };

const decodePng = (buf) => {
  let pos = 8, width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const ch = { 6: 4, 2: 3, 0: 1 }[colorType];
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * ch;
  const px = Buffer.alloc(height * stride);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = Buffer.alloc(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0, b = prev[x], c = x >= ch ? prev[x - ch] : 0;
      let v = line[x];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff; }
      cur[x] = v;
    }
    cur.copy(px, y * stride);
    prev = cur;
  }
  return { width, height, ch, px };
};

// 极简 PNG 编码（RGB）
const encodePng = (w, h, ch, px) => {
  const raw = Buffer.alloc(h * (w * ch + 1));
  for (let y = 0; y < h; y++) {
    raw[y * (w * ch + 1)] = 0;
    px.copy(raw, y * (w * ch + 1) + 1, y * w * ch, (y + 1) * w * ch);
  }
  const comp = deflateSync(raw, { level: 9 });
  const chunks = [];
  const crcTable = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
    return t;
  })();
  const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const push = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const t = Buffer.from(type, 'ascii');
    const body = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    chunks.push(len, body, crc);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = ch === 4 ? 6 : 2;
  push('IHDR', ihdr);
  push('IDAT', comp);
  push('IEND', Buffer.alloc(0));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks]);
};

const grab = async (exePath, tag, theme) => {
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), `qa172vs-${tag}-d-`));
  const profileDir = mkdtempSync(join(tmpdir(), `qa172vs-${tag}-p-`));
  const child = spawn(exePath, [], {
    env: { ...process.env, TALEWEAVER_DATA_DIR: dataDir, WEBVIEW2_USER_DATA_FOLDER: profileDir, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` },
    stdio: 'ignore', windowsHide: true,
  });
  try {
    const conn = await (async () => {
      for (let i = 0; i < 110; i++) {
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
      throw new Error(`CDP ${tag}`);
    })();
    await sleep(1900);
    const ver = await conn.evaluate('window.__TAURI__.app.getVersion()');
    // 同尺寸、同背景变量、同内容
    await conn.evaluate(`(() => {
      document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});
      let d = document.getElementById('qa-vs');
      if (d) d.remove();
      d = document.createElement('div');
      d.id = 'qa-vs';
      d.style.cssText = 'position:fixed;left:12px;top:12px;width:48px;height:260px;'
        + 'overflow-y:scroll;overflow-x:hidden;z-index:2147483000;background:var(--bg-editor);';
      d.innerHTML = '<div style="height:2400px"></div>';
      document.body.appendChild(d);
      return true;
    })()`);
    await sleep(420);
    const rect = await conn.evaluate(`(() => { const r = document.getElementById('qa-vs').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
    const shot = await conn.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: rect.x, y: rect.y, width: rect.w, height: rect.h, scale: 4 },
      captureBeyondViewport: false,
    });
    const png = Buffer.from(shot.result.data, 'base64');
    const img = decodePng(png);
    conn.close();
    return { ver, png, img, rect };
  } finally {
    child.kill();
    await sleep(800);
    try { rmSync(dataDir, { recursive: true, force: true }); rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
};

const analyze = (img, rect) => {
  const scale = img.width / rect.w;
  const thumbCssH = Math.max(16, rect.h * (rect.h / 2400));
  const y = Math.max(6, Math.floor(thumbCssH * scale * 0.45));
  const row = [];
  for (let x = 0; x < img.width; x++) {
    const i = (y * img.width + x) * img.ch;
    row.push([img.px[i], img.px[i + 1], img.px[i + 2]]);
  }
  const bgY = img.height - 10;
  const bg = [0, 1, 2].map((k) => img.px[(bgY * img.width + 2) * img.ch + k]);
  let cols = 0;
  for (let x = img.width - 1; x >= 0; x--) {
    const p = row[x];
    if (Math.abs(p[0] - bg[0]) <= 6 && Math.abs(p[1] - bg[1]) <= 6 && Math.abs(p[2] - bg[2]) <= 6) break;
    cols++;
  }
  const thumb = row[img.width - 1 - Math.floor(cols / 2)];
  // 圆角：y=1 与中段比
  const measureRow = (yy) => {
    const b = [0, 1, 2].map((k) => img.px[(yy * img.width + 2) * img.ch + k]);
    let c = 0;
    for (let x = img.width - 1; x >= 0; x--) {
      const i = (yy * img.width + x) * img.ch;
      if (Math.abs(img.px[i] - b[0]) <= 6 && Math.abs(img.px[i + 1] - b[1]) <= 6 && Math.abs(img.px[i + 2] - b[2]) <= 6) break;
      c++;
    }
    return c;
  };
  return { scale: +scale.toFixed(2), y, bg, cols, cssW: +(cols / scale).toFixed(2), thumb, topW: measureRow(1), midW: measureRow(Math.floor(thumbCssH * scale * 0.6)) };
};

try {
  mkdirSync('tests/artifacts', { recursive: true });
  for (const theme of ['default', 'black-crystal']) {
    out.push('');
    out.push(`【主题 ${theme}：1.7.1 vs 1.7.2 同一场景】`);
    const a = await grab(resolve('release/portable-1.7.1/TaleWeaver.exe'), '171', theme);
    const b = await grab(resolve('release/portable-1.7.2/TaleWeaver.exe'), '172', theme);
    const ra = analyze(a.img, a.rect), rb = analyze(b.img, b.rect);
    info(`1.7.1 (${a.ver}): 条宽 ${ra.cssW}px  顶部 ${ra.topW} / 中段 ${ra.midW} 物理 px  thumb=rgb(${ra.thumb.join(',')})  底色=rgb(${ra.bg.join(',')})`);
    info(`1.7.2 (${b.ver}): 条宽 ${rb.cssW}px  顶部 ${rb.topW} / 中段 ${rb.midW} 物理 px  thumb=rgb(${rb.thumb.join(',')})  底色=rgb(${rb.bg.join(',')})`);

    const fileA = `tests/artifacts/scrollbar-vs171-${theme}.png`;
    const fileB = `tests/artifacts/scrollbar-vs172-${theme}.png`;
    writeFileSync(fileA, a.png);
    writeFileSync(fileB, b.png);
    // 并排拼图（左 1.7.1 右 1.7.2，中间留 8px 分隔）
    const gap = 8;
    const W = a.img.width + gap + b.img.width;
    const H = Math.max(a.img.height, b.img.height);
    const ch = 3;
    const canvas = Buffer.alloc(W * H * ch, 128);
    const blit = (img, ox) => {
      for (let yy = 0; yy < img.height; yy++) {
        for (let xx = 0; xx < img.width; xx++) {
          const si = (yy * img.width + xx) * img.ch;
          const di = (yy * W + ox + xx) * ch;
          canvas[di] = img.px[si]; canvas[di + 1] = img.px[si + 1]; canvas[di + 2] = img.px[si + 2];
        }
      }
    };
    blit(a.img, 0); blit(b.img, a.img.width + gap);
    const fileC = `tests/artifacts/scrollbar-compare-${theme}.png`;
    writeFileSync(fileC, encodePng(W, H, ch, canvas));
    info(`对比图：${fileC}（左 1.7.1 / 右 1.7.2）`);

    ok(`[${theme}] 1.7.1 是系统默认量级（≈15px）`, Math.abs(ra.cssW - 15) <= 1.5, `${ra.cssW}px`);
    ok(`[${theme}] 1.7.2 是 10px`, Math.abs(rb.cssW - 10) <= 1.0, `${rb.cssW}px`);
    ok(`[${theme}] 1.7.2 变窄了（用户诉求"太丑"的核心是这条宽扁工业条）`, rb.cssW < ra.cssW - 3, `${ra.cssW} → ${rb.cssW}px`);
    ok(`[${theme}] 1.7.1 无圆角（顶部与中段同宽）`, Math.abs(ra.topW - ra.midW) <= 3, `顶部 ${ra.topW} vs 中段 ${ra.midW}`);
    ok(`[${theme}] 1.7.2 有圆角（顶部明显内收）`, rb.topW < rb.midW - 8, `顶部 ${rb.topW} vs 中段 ${rb.midW}`);
    ok(`[${theme}] 1.7.2 thumb 颜色来自主题（与 1.7.1 系统灰不同）`,
      Math.abs(ra.thumb[0] - rb.thumb[0]) + Math.abs(ra.thumb[1] - rb.thumb[1]) + Math.abs(ra.thumb[2] - rb.thumb[2]) > 6,
      `1.7.1 rgb(${ra.thumb.join(',')}) → 1.7.2 rgb(${rb.thumb.join(',')})`);
  }
} catch (e) {
  ok('脚本执行', false, String(e.message).slice(0, 300));
}

console.log(out.join('\n'));
console.log(`\n${fail === 0 ? 'ALL PASS' : `${fail} FAIL`}`);
mkdirSync('tests/logs', { recursive: true });
writeFileSync('tests/logs/qa-172-scrollbar-vs-171.log', out.join('\n') + '\n');
process.exit(fail === 0 ? 0 : 1);