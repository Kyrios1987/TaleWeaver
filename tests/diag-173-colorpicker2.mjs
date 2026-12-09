// 诊断 2：不依赖打开真实面板。注入一个与 BackgroundPanel 完全同构的 .tw-color 节点，
// 量 input[type=color] 的 getBoundingClientRect / offsetParent，判定 CSS 定位是否错位。
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { projectRoot, launchApp, waitExit, mainConn, readyApp } from './qa-160-lib.mjs';

const EXE = process.argv[2] ?? resolve(projectRoot, 'release/portable-1.7.3/TaleWeaver.exe');

const probe = `(() => {
  // 造一个容器，模拟面板在窗口右下角的情形（色板飞出窗口的现场就是这个位置）
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed; right:20px; bottom:20px; padding:16px; background:#fff; z-index:99999;';
  host.innerHTML = '<div class="tw-row"><span class="tw-row-label">网格线颜色</span>'
    + '<label class="tw-color"><span class="tw-color-chip" style="background:#888"></span>'
    + '<input type="color" value="#888888"><span class="tw-color-text">默认</span></label></div>';
  document.body.appendChild(host);

  const inp = host.querySelector('input[type=color]');
  const lab = host.querySelector('.tw-color');
  const b = inp.getBoundingClientRect();
  const lb = lab.getBoundingClientRect();
  const out = {
    labelRect: { x: Math.round(lb.x), y: Math.round(lb.y), w: Math.round(lb.width), h: Math.round(lb.height) },
    inputRect: { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) },
    inputPosition: getComputedStyle(inp).position,
    labelPosition: getComputedStyle(lab).position,
    offsetParent: inp.offsetParent ? (inp.offsetParent.className || inp.offsetParent.tagName) : null,
    viewport: { w: innerWidth, h: innerHeight },
    // 判定：input 的中心是否落在 label 的矩形内
    inputInsideLabel: b.x >= lb.x - 2 && b.y >= lb.y - 2 && b.right <= lb.right + 2 && b.bottom <= lb.bottom + 2,
    // 判定：input 是否还在视口内
    inputInViewport: b.x >= 0 && b.y >= 0 && b.right <= innerWidth && b.bottom <= innerHeight,
  };
  host.remove();
  return JSON.stringify(out);
})()`;

const run = async () => {
  const inst = await launchApp({ exe: EXE, tag: 'cp2' });
  try {
    const conn = await mainConn(inst);
    await readyApp(conn);
    console.log('注入同构节点测量：');
    console.log(await conn.evaluate(probe));
  } finally { try { inst.app.kill(); } catch {} await waitExit(inst); }
};
run().catch(e => { console.error('FAILED:', e.message); process.exitCode = 1; });
