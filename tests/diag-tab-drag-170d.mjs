// 诊断 D：坐实「拖窗区 probeDrag → OS 模态移动循环 → 后续 CDP 合成 HTML5 拖拽失效」
// 假设链：
//   drag.js 命中拖窗区 → start_dragging() → OS 进入 SC_MOVE 模态循环；
//   CDP 的 mouseReleased 不进 OS 输入队列 → 模态循环不退出；
//   → 窗口仍被模态循环占用，后续合成 mousedown/mousemove 起不来 HTML5 拖拽（事件流全空）。
// 做法：干净态直接 invoke start_dragging，再拖标签；对比未 invoke 的对照组。
import { until, sleep, launchApp, mainConn, readyBookshelf, buildExe } from './qa-160-lib.mjs';

const inst = await launchApp({ exe: buildExe, tag: 'diag-tab-drag4' });
let conn;
const mouse = (type, x, y, extra = {}) => conn.send('Input.dispatchMouseEvent', {
  type, x: Math.round(x), y: Math.round(y), button: 'left',
  buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra,
});
try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  const ipc = (method, path, body = null) =>
    conn.evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${JSON.stringify(method)}, path: ${JSON.stringify(path)}, body: ${JSON.stringify(body)} })`);
  for (const name of ['核验甲', '核验乙']) await ipc('POST', '/projects', { type: 'novel', title: name });
  await conn.send('Page.reload');
  await until(() => conn.evaluate(`Boolean(document.querySelector('.bookshelf')?.getClientRects().length)`), '重载后无书架');
  await until(() => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].length >= 2`), '书架无作品');
  for (const name of ['核验甲', '核验乙']) {
    await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(name)})).click()`);
    await sleep(600);
    await conn.evaluate(`document.querySelector('.tab-home').click()`);
    await sleep(300);
  }
  await until(() => conn.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '标签未就位');
  await conn.evaluate(`(() => {
    window.__dndLog = [];
    for (const type of ['dragstart','dragover','drop','dragend']) {
      document.addEventListener(type, e => {
        const el = e.target instanceof Element ? e.target.closest('.tab-item') : null;
        window.__dndLog.push({ type, tab: (el?.querySelector('.tab-title')?.textContent ?? '').trim() });
      }, true);
    }
  })()`);
  const order = () => conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
  const tabPts = () => conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }; })`);
  const dragTabs = async () => {
    await conn.evaluate(`window.__dndLog = []; true`);
    const p = await tabPts();
    await mouse('mouseMoved', p[0].x, p[0].y, { buttons: 0 });
    await mouse('mousePressed', p[0].x, p[0].y);
    for (let i = 1; i <= 12; i++) {
      await mouse('mouseMoved', p[0].x + (p[1].x - p[0].x) * (i / 12), p[0].y + (p[1].y - p[0].y) * (i / 12));
      await sleep(60);
    }
    await mouse('mouseReleased', p[1].x, p[1].y);
    await sleep(500);
    return { order: await order(), events: (await conn.evaluate(`window.__dndLog`)).length };
  };

  console.log('对照组（未 invoke start_dragging）：', JSON.stringify(await dragTabs()));
  console.log('再拖回：', JSON.stringify(await dragTabs()));

  // —— 触发一次 start_dragging（等价于 section 7 的 probeDrag 命中）——
  await conn.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|start_dragging')`);
  await sleep(400);
  console.log('invoke start_dragging 之后：', JSON.stringify(await dragTabs()));
  console.log('document.hasFocus()：', await conn.evaluate(`document.hasFocus()`));
  console.log('elementFromPoint 命中：', await conn.evaluate(`(() => {
    const p = [...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }; });
    const el = document.elementFromPoint(p[0].x, p[0].y);
    return { tag: el?.tagName, cls: el?.className };
  })()`));
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
  await sleep(600);
}