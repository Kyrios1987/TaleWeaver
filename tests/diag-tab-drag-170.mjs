// 诊断：标签拖拽排序在 1.7.0（Chrome 式标签）下是否还能工作
// 目的：区分两件事
//   (a) CDP 合成鼠标能否触发原生 HTML5 拖拽 —— 若不能，qa-window-chrome-140:310 的
//       红灯属「测量手段失效」，不是产品缺陷；
//   (b) 产品侧 onDragStart/onDragOver/onDrop 逻辑本身是否正常 —— 用页内合成 DragEvent
//       （带真实 DataTransfer）直接驱动 React 处理器验证。
import { join } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, until, sleep, buildExe,
} from './qa-160-lib.mjs';

const inst = await launchApp({ exe: buildExe, tag: 'diag-tab-drag' });
let conn;
try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  const ipc = (method, path, body = null) =>
    conn.evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${JSON.stringify(method)}, path: ${JSON.stringify(path)}, body: ${JSON.stringify(body)} })`);
  for (const name of ['拖拽甲', '拖拽乙']) await ipc('POST', '/projects', { type: 'novel', title: name });
  await conn.send('Page.reload');
  await until(() => conn.evaluate(`Boolean(document.querySelector('.bookshelf')?.getClientRects().length)`), '重载后无书架');
  await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 2`), '书架未列出两个作品');
  for (const name of ['拖拽甲', '拖拽乙']) {
    await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(name)})).click()`);
    await sleep(600);
    await conn.evaluate(`document.querySelector('.tab-home').click()`);
    await sleep(300);
  }
  await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '两个标签未就位');

  const order = () => conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
  const order0 = await order();
  console.log('初始顺序：', JSON.stringify(order0));

  const rects = () => conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, left: r.left, right: r.right }; })`);
  const r0 = await rects();
  console.log('标签几何：', JSON.stringify(r0));

  // ---- 事件侦听：记录原生拖拽事件是否真的发生 ----
  await conn.evaluate(`(() => {
    window.__dnd = [];
    for (const type of ['dragstart','dragenter','dragover','drop','dragend']) {
      document.addEventListener(type, e => {
        const t = e.target instanceof Element ? (e.target.closest('.tab-item')?.querySelector('.tab-title')?.textContent ?? e.target.className) : 'nonEl';
        window.__dnd.push({ type, target: String(t).slice(0, 30) });
      }, true);
    }
    return true;
  })()`);

  // ---- ① CDP 合成鼠标拖动 ----
  const mouse = (type, x, y, extra = {}) => conn.send('Input.dispatchMouseEvent', {
    type, x: Math.round(x), y: Math.round(y), button: 'left', buttons: 1, clickCount: 1, ...extra,
  });
  await mouse('mouseMoved', r0[0].x, r0[0].y, { buttons: 0 });
  await mouse('mousePressed', r0[0].x, r0[0].y);
  for (let i = 1; i <= 12; i++) {
    const x = r0[0].x + (r0[1].x - r0[0].x) * (i / 12);
    const y = r0[0].y + (r0[1].y - r0[0].y) * (i / 12);
    await mouse('mouseMoved', x, y);
    await sleep(60);
  }
  await mouse('mouseReleased', r0[1].x, r0[1].y);
  await sleep(600);
  console.log('①CDP 合成鼠标后顺序：', JSON.stringify(await order()));
  console.log('①捕获到的原生拖拽事件：', JSON.stringify(await conn.evaluate(`window.__dnd`)));

  // ---- ② 页内合成 DragEvent（带 DataTransfer）驱动 React 处理器 ----
  const synth = await conn.evaluate(`(() => {
    const tabs = [...document.querySelectorAll('.tab-item:not(.tab-home)')];
    const dt = new DataTransfer();
    const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    fire(tabs[0], 'dragstart');
    fire(tabs[1], 'dragover');
    fire(tabs[1], 'drop');
    fire(tabs[0], 'dragend');
    return { ok: true };
  })()`);
  await sleep(400);
  console.log('②页内合成 DragEvent 后顺序：', JSON.stringify(await order()), JSON.stringify(synth));

  // ---- ③ 反方向再验一次 ----
  await conn.evaluate(`(() => {
    const tabs = [...document.querySelectorAll('.tab-item:not(.tab-home)')];
    const dt = new DataTransfer();
    const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    fire(tabs[1], 'dragstart');
    fire(tabs[0], 'dragover');
    fire(tabs[0], 'drop');
    fire(tabs[1], 'dragend');
    return true;
  })()`);
  await sleep(400);
  console.log('③反向合成后顺序：', JSON.stringify(await order()));
  console.log('全量拖拽事件流水：', JSON.stringify(await conn.evaluate(`window.__dnd`)));
  await conn.shot('diag-tab-drag');
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
  await sleep(600);
}