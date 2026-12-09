// D160-3 取证辅助：对已存截图做四边中点像素扫描（纯离线读文件，不启动应用）。
// 用法：node tests/diag-seam-scan.mjs <png> [png...]
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';

export function decodePng(buf) {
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

/** 取某点的 RGBA 数组（供 QA 断言用） */
export function pixelAt(img, x, y) {
  const i = (y * img.w + x) * img.ch;
  return [img.data[i], img.data[i + 1], img.data[i + 2], img.ch === 4 ? img.data[i + 3] : 255];
}

/** 四边中点向内第 k 像素（k=0 即最外那一行/列） */
export function edgePixel(img, edge, k = 0) {
  const mx = img.w >> 1, my = img.h >> 1;
  if (edge === 'top') return pixelAt(img, mx, k);
  if (edge === 'bottom') return pixelAt(img, mx, img.h - 1 - k);
  if (edge === 'left') return pixelAt(img, k, my);
  return pixelAt(img, img.w - 1 - k, my);
}

// 直接运行时才做扫描输出（被 import 时不执行）
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop()))
for (const file of process.argv.slice(2)) {
  const img = decodePng(readFileSync(file));
  const px = (x, y) => {
    const i = (y * img.w + x) * img.ch;
    return [img.data[i], img.data[i + 1], img.data[i + 2], img.ch === 4 ? img.data[i + 3] : 255].join(',');
  };
  const mx = img.w >> 1, my = img.h >> 1;
  const seq = fn => Array.from({ length: 4 }, (_, k) => fn(k)).join(' | ');
  console.log(`${file}  ${img.w}x${img.h} ch=${img.ch}`);
  console.log(`  top   : ${seq(k => px(mx, k))}`);
  console.log(`  bottom: ${seq(k => px(mx, img.h - 1 - k))}`);
  console.log(`  left  : ${seq(k => px(k, my))}`);
  console.log(`  right : ${seq(k => px(img.w - 1 - k, my))}`);
}