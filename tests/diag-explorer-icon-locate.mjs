// 诊断：在资源管理器截图里找出品牌图标的真实像素位置与配色（只读）。
// 用法：node tests/diag-explorer-icon-locate.mjs [png]
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { decodePng, pixelAt } from './diag-seam-scan.mjs';
import { artifactsDir } from './qa-160-lib.mjs';

const png = resolve(process.argv[2] ?? join(artifactsDir, 'app-icon-170-explorer.png'));
const img = decodePng(readFileSync(png));
console.log(`图 ${img.w}x${img.h} ch=${img.ch}`);

// 品牌藏青底实测 ~ (24,40,56) / (32,37,58)：暗、偏蓝、饱和度低
const navyish = ([r, g, b]) => r < 70 && g < 80 && b < 110 && b > r + 6;
const rows = [];
for (let y = 0; y < img.h; y++) {
  let n = 0, minX = img.w, maxX = 0;
  for (let x = Math.floor(img.w * 0.16); x < img.w; x++) {
    const p = pixelAt(img, x, y);
    if (p[3] < 32) continue;
    if (navyish(p)) { n++; if (x < minX) minX = x; if (x > maxX) maxX = x; }
  }
  if (n >= 3) rows.push({ y, n, minX, maxX });
}
// 聚成带
const bands = [];
for (const r of rows) {
  const last = bands[bands.length - 1];
  if (last && r.y - last.end <= 2 && Math.abs(r.minX - last.minX) < 30) {
    last.end = r.y; last.n += r.n;
    last.minX = Math.min(last.minX, r.minX); last.maxX = Math.max(last.maxX, r.maxX);
  } else {
    bands.push({ start: r.y, end: r.y, n: r.n, minX: r.minX, maxX: r.maxX });
  }
}
for (const b of bands) {
  const h = b.end - b.start + 1, w = b.maxX - b.minX + 1;
  const mid = pixelAt(img, Math.floor((b.minX + b.maxX) / 2), Math.floor((b.start + b.end) / 2));
  console.log(`band y=${b.start}..${b.end} h=${h} x=${b.minX}..${b.maxX} w=${w} navy=${b.n} 中心像素=${JSON.stringify(mid)}`);
}