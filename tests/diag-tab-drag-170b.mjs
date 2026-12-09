// 诊断：qa-window-chrome-140 在 1.7.0 下「标签拖拽不重排」的根因定位
// 假设：同一脚本前面第 7 段 probeDrag 已经在拖窗区按下 → drag.js 调 start_dragging
//      → OS 进入模态移动循环，之后 Chromium 的 HTML5 拖拽起不来（拖拽事件流全空）。
// 做法：A 干净态下先验标签拖拽（应成功）；B 模拟 probeDrag 后再验（若失败即坐实）。
import { join } from 'node:path';
import { launchApp, mainConn, readyBookshelf, until, sleep, buildExe } from './qa-160-lib.mjs';

const inst = await launchApp({ exe: buildExe, tag: 'diag-tab-drag2' });
let conn;
const mouse = (type, x, y, extra = {}) => conn.send('Input.dispatchMouseEvent', {
  type, x: Math.round(x), y: Math.round(y), button: 'left',
  buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra,
});
const dndLog = () => conn.evaluate(`window.__dndLog ?? []`);
try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  const ipc = (method, path, body = null) =>
    conn.evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${JSON.stringify(method)}, path: ${JSON.stringify(path)}, body: ${JSON.stringify(body)} })`);
  for (const name of ['核验甲', '核验乙']) await ipc('POST', '/projects', { type: 'novel', title: name });
  await conn.send('Page.reload');
  await until(() => conn.evaluate(`Boolean(document.querySelector('.bookshelf')?.getClientRects().length)`), '重载后无书架');
  await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 2`), '书架未列出作品');
  for (const name of ['核验甲', '核验乙']) {
    await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(name)})).click()`);
    await sleep(600);
    await conn.evaluate(`document.querySelector('.tab-home').click()`);
    await sleep(300);
  }
  await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '标签未就位');
  await conn.evaluate(`(() => {
    window.__dndLog = [];
    for (const type of ['dragstart','dragenter','dragover','drop','dragend']) {
      document.addEventListener(type, e => {
        const el = e.target instanceof Element ? e.target.closest('.tab-item') : null;
        window.__dndLog.push({ type, tab: (el?.querySelector('.tab-title')?.textContent ?? '').trim() });
      }, true);
    }
  })()`);

  const order = () => conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
  const rects = () => conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })`);
  const resetLog = () => conn.evaluate(`window.__dndLog = []; true`);

  const dragTabs = async (steps = 12, ms = 60) => {
    await resetLog();
    const r = await rects();
    await mouse('mouseMoved', r[0].x, r[0].y, { buttons: 0 });
    await mouse('mousePressed', r[0].x, r[0].y);
    for (let i = 1; i <= steps; i++) {
      const p = i / steps;
      await mouse('mouseMoved', r[0].x + (r[1].x - r[0].x) * p, r[0].y + (r[1].y - r[0].y) * p);
      await sleep(ms);
    }
    await mouse('mouseReleased', r[1].x, r[1].y);
    await sleep(500);
    return { order: await order(), events: await dndLog() };
  };

  console.log('A 干净态首次拖拽：', JSON.stringify(await dragTabs()));
  console.log('A 后再拖回：', JSON.stringify(await dragTabs()));

  // —— 模拟 140 的 probeDrag：在拖窗区按下并释放 ——
  const dp = await conn.evaluate(`(() => { const d = document.querySelector('.tab-drag'); const r = d.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await mouse('mouseMoved', dp.x, dp.y, { buttons: 0 });
  await mouse('mousePressed', dp.x, dp.y);
  await sleep(200);
  await mouse('mouseReleased', dp.x, dp.y);
  await sleep(400);
  console.log('B 拖窗区按下后拖标签：', JSON.stringify(await dragTabs()));
  await conn.send('Page.bringToFront');
  await sleep(600);
  console.log('B+ bringToFront 后再拖：', JSON.stringify(await dragTabs()));
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
  await sleep(600);
}