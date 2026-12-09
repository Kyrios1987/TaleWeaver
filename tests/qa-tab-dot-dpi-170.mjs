// 审计补测（lead 2026-12-10 指定）：.tab-dot 红/绿两态的真实渲染像素 × 不同 DPI 不被压成 0。
//
// 背景：qa-tab-dot-170 已验了「class 切换 + 计算色 + 7×7 布局尺寸」，
//   但布局尺寸不等于**真实画出来的像素**——CSS 7px 在 dpr=1.25 应是 8.75 物理像素，
//   在 dpr=1.5 应是 10.5；若某处写死整数或用了亚像素吸附，可能被压成 1px 甚至 0。
//   而 7px 本身已接近临界（16px 图标里红点退化到 1px 的教训），必须实拍确认。
//
// 三段：
//   A. 原生 DPI（本机 125%）：截图 → 在圆点包围盒内数「红色像素」「绿色像素」实际个数，
//      并量出实心区的包围盒宽高（物理像素），与「7×dpr」对照。
//   B. CDP 模拟 dpr=1.5（Emulation.setDeviceMetricsOverride）：同一套采样，
//      确认不是只在本机 125% 侥幸成立。
//   C. 回落原生 dpr 复验一次，确保模拟态没污染后续。
//
// 判据（全部硬断言）：
//   1. 布局尺寸 7×7 CSS px 不变（不随 dpr 变）
//   2. 实心像素个数 > 0（不被压成 0 尺寸）
//   3. 实心包围盒宽/高 ∈ [6×dpr, 9×dpr]（允许圆角抗锯齿吃掉边缘 1~2px）
//   4. 红态 R 显著高于 G/B；绿态 G 显著高于 R/B
//   5. 红态与绿态像素数量级相同（不出现一态被压扁）
//
// 用法：node tests/qa-tab-dot-dpi-170.mjs [exe路径]
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject,
  artifactsDir, until, sleep, buildExe,
} from './qa-160-lib.mjs';
import { decodePng, pixelAt } from './diag-seam-scan.mjs';

const exe = resolve(process.argv[2] ?? buildExe);
const inst = await launchApp({ exe, tag: 'qa-tab-dot-dpi-170' });
let conn;

/** 带超时的截图（qa 惯例：Page.captureScreenshot 偶发不返回）
 *  返回 { img, png }：img 是解码后的像素矩阵（供断言），png 是原始 PNG 字节（供落盘）。 */
const shoot = async (c, timeout = 8000) => {
  const task = c.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const guard = sleep(timeout).then(() => { throw new Error(`Page.captureScreenshot 超过 ${timeout}ms 未返回`); });
  const r = await Promise.race([task, guard]);
  const png = Buffer.from(r.data, 'base64');
  return { img: decodePng(png), png };
};

/** 判定像素是否属于红色系 / 绿色系（抗锯齿边缘会与底混色，用宽松阈值） */
const isReddish = ([r, g, b, a]) => a > 128 && r > 120 && r > g + 40 && r > b + 40;
const isGreenish = ([r, g, b, a]) => a > 128 && g > 100 && g > r + 30 && g > b + 20;

/**
 * 在截图里统计某矩形区域内符合 pred 的像素：个数 + 包围盒 + 平均色。
 * 截图是物理像素，rect 是 CSS 像素，需要乘 dpr。
 */
const countPixels = (img, rect, dpr, pred) => {
  const x0 = Math.max(0, Math.floor(rect.x * dpr) - 3);
  const y0 = Math.max(0, Math.floor(rect.y * dpr) - 3);
  const x1 = Math.min(img.w - 1, Math.ceil((rect.x + rect.w) * dpr) + 3);
  const y1 = Math.min(img.h - 1, Math.ceil((rect.y + rect.h) * dpr) + 3);
  let n = 0, minX = 1e9, minY = 1e9, maxX = -1, maxY = -1;
  const sum = [0, 0, 0];
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const px = pixelAt(img, x, y);
      if (!pred(px)) continue;
      n++;
      sum[0] += px[0]; sum[1] += px[1]; sum[2] += px[2];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return {
    count: n,
    box: n ? { w: maxX - minX + 1, h: maxY - minY + 1, minX, minY, maxX, maxY } : null,
    mean: n ? sum.map(v => Math.round(v / n)) : null,
  };
};

/** 读圆点布局盒（CSS px）与当前状态 */
const readDot = c => c.evaluate(`(() => {
  const tab = [...document.querySelectorAll('.tab-item:not(.tab-home)')].find(t => t.classList.contains('active'));
  if (!tab) return { found: false };
  const dot = tab.querySelector('.tab-dot');
  if (!dot) return { found: false, reason: '无 .tab-dot' };
  const r = dot.getBoundingClientRect();
  const cs = getComputedStyle(dot);
  return {
    found: true,
    dirty: dot.classList.contains('dirty'),
    saved: dot.classList.contains('saved'),
    bg: cs.backgroundColor,
    rect: { x: r.x, y: r.y, w: r.width, h: r.height },
    dpr: window.devicePixelRatio,
    iw: innerWidth,
    ih: innerHeight,
  };
})()`);

const typeMore = async (c, text) => {
  await c.evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus();
    const sel = window.getSelection(); const r = document.createRange();
    r.selectNodeContents(ed); r.collapse(false); sel.removeAllRanges(); sel.addRange(r);
    return true;
  })()`);
  await c.send('Input.insertText', { text });
};

/** 一轮完整采样：等在指定状态 → 截图 → 数像素 → 断言 */
const sample = async (label, wantDirty, tag) => {
  // 等到目标状态
  if (wantDirty) {
    await typeMore(conn, `第${label}段触发红点。`);
    await until(async () => (await readDot(conn)).dirty, `${label}：打字后未变 dirty`, 8000);
  } else {
    await until(async () => !(await readDot(conn)).dirty, `${label}：落盘后未熄灭`, 20000);
  }
  const d = await readDot(conn);
  const { img, png } = await shoot(conn);
  const file = join(artifactsDir, `tab-dot-dpi-${tag}-${wantDirty ? 'dirty' : 'saved'}.png`);
  writeFileSync(file, png);
  const pred = wantDirty ? isReddish : isGreenish;
  const got = countPixels(img, d.rect, d.dpr, pred);
  const want = 7 * d.dpr;
  console.log(`  [${label}] 布局=${d.rect.w}x${d.rect.h}css dpr=${d.dpr} → 期望 ${want.toFixed(2)} 物理；`
    + `实心像素 ${got.count} 个，包围盒 ${got.box ? `${got.box.w}x${got.box.h}` : '无'}；色=${d.bg}；图=${file.split('\\').pop()}`);

  // 1. 布局尺寸恒 7×7（不随 dpr 变）
  assert.ok(Math.abs(d.rect.w - 7) < 0.51 && Math.abs(d.rect.h - 7) < 0.51,
    `${label}：CSS 布局尺寸应恒为 7×7，实得 ${d.rect.w}x${d.rect.h}`);
  // 2. 不得被压成 0
  assert.ok(got.count > 0, `${label}：圆点一个实心像素都没有（被压成 0 尺寸）`);
  // 3. 包围盒应为 7×dpr 左右（圆角抗锯齿吃掉边缘，容差 ±2 物理像素）
  assert.ok(got.box, `${label}：无包围盒`);
  assert.ok(Math.abs(got.box.w - want) <= 2 && Math.abs(got.box.h - want) <= 2,
    `${label}：实心包围盒 ${got.box.w}x${got.box.h} 物理像素，期望 ${want.toFixed(1)}±2；圆点可能被压扁或尺寸走了整数吸附`);
  // 4. 颜色方向：实心像素的平均色必须落在对应色相（防止把相邻元素误算进来）
  if (wantDirty) {
    assert.ok(got.mean[0] > got.mean[1] + 40 && got.mean[0] > got.mean[2] + 40,
      `${label}：红色态实心像素平均色不够红：rgb(${got.mean.join(',')})`);
  } else {
    assert.ok(got.mean[1] > got.mean[0] + 25 && got.mean[1] > got.mean[2] + 15,
      `${label}：绿色态实心像素平均色不够绿：rgb(${got.mean.join(',')})`);
  }
  return { d, got, want, file };
};

try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  await seedProject(conn, '圆点DPI', ['起点正文。']);
  await openProject(conn, '圆点DPI');
  await until(() => conn.visible('.editor-content .ProseMirror'), '编辑器未就绪');
  await sleep(600);

  // 先确保一次干净落盘基线
  await until(async () => !(await readDot(conn)).dirty, '基线未处于已保存态', 15000);

  const native = await readDot(conn);
  console.log(`原生 dpr=${native.dpr}，视口 ${native.iw}x${native.ih}`);

  // ===== A. 原生 DPI：红 → 绿 各一次 =====
  console.log('A. 原生 DPI 采样');
  const aDirty = await sample('A-红', true, 'native');
  const aSaved = await sample('A-绿', false, 'native');

  // 红绿两态像素量级应相当（不出现某态被压扁）
  const ratio = aDirty.got.count / Math.max(1, aSaved.got.count);
  console.log(`  红/绿实心像素比 = ${ratio.toFixed(2)}（${aDirty.got.count} / ${aSaved.got.count}）`);
  assert.ok(ratio > 0.6 && ratio < 1.67,
    `红/绿两态像素量级差异过大（比 ${ratio.toFixed(2)}），可能有一态被压扁：红 ${aDirty.got.count} 绿 ${aSaved.got.count}`);

  // ===== B. CDP 模拟 dpr=1.5 =====
  // 注意：setDeviceMetricsOverride 会改 devicePixelRatio 与视口尺寸，页面需 relayout。
  console.log('B. 模拟 dpr=1.5 采样');
  await conn.send('Emulation.setDeviceMetricsOverride', {
    width: Math.round(native.iw * native.dpr / 1.5),
    height: Math.round(native.ih * native.dpr / 1.5),
    deviceScaleFactor: 1.5,
    mobile: false,
  });
  await sleep(700);
  const emu = await readDot(conn);
  console.log(`  模拟后 dpr=${emu.dpr}，视口 ${emu.iw}x${emu.ih}`);
  assert.ok(Math.abs(emu.dpr - 1.5) < 0.01, `CDP 模拟 dpr 未生效：${emu.dpr}`);
  const bSaved = await sample('B-绿', false, 'dpr15');
  const bDirty = await sample('B-红', true, 'dpr15');

  // ===== C. 清掉模拟，回落原生复验 =====
  console.log('C. 清除模拟，回落原生复验');
  await conn.send('Emulation.clearDeviceMetricsOverride');
  await sleep(700);
  const back = await readDot(conn);
  console.log(`  回落 dpr=${back.dpr}，视口 ${back.iw}x${back.ih}`);
  assert.ok(Math.abs(back.dpr - native.dpr) < 0.01,
    `清除模拟后 dpr 未回落：${back.dpr} ≠ ${native.dpr}`);
  await sample('C-绿', false, 'restore');

  const errs = await conn.evaluate(`(window.__qaErrors ?? [])`);
  console.log('\n汇总表：');
  for (const [k, v] of Object.entries({ aDirty, aSaved, bDirty, bSaved })) {
    console.log(`  ${k.padEnd(8)} dpr=${v.d.dpr} 状态=${v.d.dirty ? '红' : '绿'} `
      + `布局=${v.d.rect.w}x${v.d.rect.h}css 期望=${v.want.toFixed(1)}物理 `
      + `实测平方=${v.got.box ? `${v.got.box.w}x${v.got.box.h}` : '无'} 像素数=${v.got.count}`);
  }
  console.log('\n通过：红/绿两态在 dpr=1.25 与 1.5 下均有真实实心像素，7×7 CSS 不变、物理同步缩放，未被压成 0');
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
  await sleep(700);
}