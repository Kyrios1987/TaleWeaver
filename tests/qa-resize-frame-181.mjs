import { buildExe, launchApp, mainConn, readyApp, until, artifactsDir } from './qa-160-lib.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 1.8.1 缩放框：常规态应在（8 条），最大化后应完全消失（否则会吞掉贴边点击）。
const fails = [];
const check = (ok, label, extra = '') => {
  console.log(`${ok ? '通过' : '失败'}：${label}${extra ? ' — ' + extra : ''}`);
  if (!ok) fails.push(label);
};

const inst = await launchApp({ exe: buildExe, tag: 'resize' });
const conn = await mainConn(inst);
try {
  await readyApp(conn);

  const normal = await conn.evaluate(`(() => {
    const frame = document.querySelector('.win-resize-frame');
    const zones = [...document.querySelectorAll('.win-resize')].map((el) => {
      const r = el.getBoundingClientRect();
      return { cls: el.className.replace('win-resize ', ''), w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
    });
    return { hasFrame: !!frame, count: zones.length, zones, innerW: innerWidth, innerH: innerHeight };
  })()`);

  check(normal.hasFrame && normal.count === 8, '常规态渲染 8 条缩放热区', `count=${normal.count}`);
  const byCls = Object.fromEntries(normal.zones.map((z) => [z.cls, z]));
  check(byCls['win-resize-w']?.w === 6 && byCls['win-resize-e']?.w === 6, '左右热区宽 6px');
  check(byCls['win-resize-n']?.h === 4, '顶部热区高 4px（比左右窄，少抢标签点击）');
  check(byCls['win-resize-s']?.h === 6, '底部热区高 6px');
  check(
    byCls['win-resize-nw']?.w === 12 && byCls['win-resize-se']?.h === 12,
    '四角热区 12x12',
  );

  // 热区不会盖住正文：点距左边缘 30px 处应命中编辑器/侧栏而不是缩放条
  const hit30 = await conn.evaluate(`(() => {
    const el = document.elementFromPoint(30, innerHeight / 2);
    return { cls: el ? el.className.toString() : null, isResize: !!el?.classList?.contains('win-resize') };
  })()`);
  check(!hit30.isResize, '距左边缘 30px 处的点击不被缩放条吃掉', `命中 ${hit30.cls}`);

  // 最大化：点窗口右上角的最大化按钮
  const maximized = await conn.evaluate(`(async () => {
    const btns = [...document.querySelectorAll('.win-controls button, .win-ctrl, .win-controls *')];
    const pick = btns.find((b) => (b.getAttribute('title') || '').includes('最大化')) ||
                 btns.find((b) => (b.getAttribute('aria-label') || '').includes('最大化'));
    if (!pick) return { ok: false, reason: '找不到最大化按钮' };
    pick.click();
    return { ok: true, title: pick.getAttribute('title') || pick.getAttribute('aria-label') };
  })()`);
  check(maximized.ok, '找到最大化按钮并点击', maximized.title || maximized.reason || '');

  await until(
    () => conn.evaluate(`document.querySelectorAll('.win-resize').length === 0`),
    '最大化后缩放条未移除',
    4000,
  );
  const afterMax = await conn.evaluate(`({ count: document.querySelectorAll('.win-resize').length, frame: !!document.querySelector('.win-resize-frame') })`);
  check(afterMax.count === 0 && !afterMax.frame, '最大化后缩放热区完全消失', `count=${afterMax.count}`);

  const path = join(artifactsDir, 'resize-frame.png');
  const shot = await conn.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(path, Buffer.from(shot.data, 'base64'));
  console.log('截图：' + path);
} finally {
  await conn.send('Page.captureScreenshot', { format: 'png' }).catch(() => {});
  inst.app.kill();
}
await new Promise((r) => setTimeout(r, 500));
console.log(fails.length ? `QA resize-frame 失败 ${fails.length} 项：${fails.join(' / ')}` : 'QA resize-frame 全部通过');
process.exit(fails.length ? 1 : 0);
