// 生成「青瓷冰裂纹」无缝 SVG data URI（一次性生成器，不是门禁脚本）
// 用途：改瓦片尺寸 / 浓淡 / 裂纹密度时跑一次，把输出粘进 styles.css 的
// `:root[data-theme="celadon"]` 那一行 `--deco-paper-image`，然后提交样式即可。
// 思路：裂纹画在 W×H 的环面坐标里，超出边界的部分按 ±W / ±H 复制一份，
// 这样平铺时边界两侧的线能接上（无缝），而不是每格断一刀。
const W = 140, H = 140, TILE = 140;
const S = TILE / 200; // 线段长度按瓦片比例缩放，换瓦片大小不用重调参数

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261211);

const lines = [];
// 主裂：3~5 段折线，方向缓慢漂移，长度中等 —— 冰裂的主干是长而弯的
for (let i = 0; i < 9; i++) {
  let x = rnd() * W, y = rnd() * H;
  let a = rnd() * Math.PI * 2;
  const pts = [[x, y]];
  const segs = 2 + Math.floor(rnd() * 3);
  for (let s = 0; s < segs; s++) {
    a += (rnd() - 0.5) * 1.5;
    const len = (45 + rnd() * 60) * S;
    x += Math.cos(a) * len;
    y += Math.sin(a) * len;
    pts.push([x, y]);
  }
  lines.push(pts);
}
// 碎裂：短线，只 2 点，补出「冰裂里那些细枝」
for (let i = 0; i < 14; i++) {
  const x = rnd() * W, y = rnd() * H, a = rnd() * Math.PI * 2, len = (18 + rnd() * 34) * S;
  lines.push([[x, y], [x + Math.cos(a) * len, y + Math.sin(a) * len]]);
}

const round = (v) => Math.round(v * 10) / 10;
const parts = [];
for (const pts of lines) {
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  // 只补真正会越界的平移量，避免路径数据膨胀
  const dxs = [0];
  if (minX < 0) dxs.push(W);
  if (maxX > W) dxs.push(-W);
  const dys = [0];
  if (minY < 0) dys.push(H);
  if (maxY > H) dys.push(-H);
  for (const dx of dxs) {
    for (const dy of dys) {
      const d = pts.map((p, i) => `${i ? 'L' : 'M'}${round(p[0] + dx)} ${round(p[1] + dy)}`).join('');
      parts.push(d);
    }
  }
}

const svg =
  `<svg xmlns='http://www.w3.org/2000/svg' width='${TILE}' height='${TILE}' viewBox='0 0 ${W} ${H}'>` +
  `<path d='${parts.join('')}' fill='none' stroke='rgba(47,107,87,0.045)' stroke-width='1'/></svg>`;

const enc = svg
  .replace(/</g, '%3C')
  .replace(/>/g, '%3E')
  .replace(/#/g, '%23')
  .replace(/"/g, "'");
console.log(`原长 ${svg.length} / 编码后 ${enc.length}`);
console.log('');
console.log(`  --deco-paper-image: url("data:image/svg+xml,${enc}");`);
