// 诊断 E：定位「140 脚本第 8 段标签拖拽失效」的具体前置动作
// 候选污染源（按脚本顺序）：
//   S6 最小化按钮 + invoke toggle_maximize 还原（可能把窗留在异常状态）
//   S7 probeDrag 命中拖窗区（start_dragging → OS 模态循环）
//   S7b probeDrag 命中三键（list[0] = 最小化按钮，真实点击 → 窗口被最小化）
// 做法：每个候选单独做一次，做完立刻验标签拖拽，恢复则继续下一个。
import { until, sleep, launchApp, mainConn, readyBookshelf, buildExe } from './qa-160-lib.mjs';

const inst = await launchApp({ exe: buildExe, tag: 'diag-tab-drag5' });
let conn;
const mouse = (type, x, y, extra = {}) => conn.send('Input.dispatchMouseEvent', {
  type, x: Math.round(x), y: Math.round(y), button: 'left',
  buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra,
});
try {
  conn = await mainConn(inst);
  await conn.send('Emulation.setFocusEmulationEnabled', { enabled: true });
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
  const geom = () => conn.evaluate(`(() => {
    const tabs = [...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }; });
    const d = document.querySelector('.tab-drag'); const dr = d.getBoundingClientRect();
    const btns = [...document.querySelectorAll('.win-controls .win-btn')].map(b => { const r = b.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }; });
    return { tabs, drag: { x: dr.x + dr.width/2, y: dr.y + dr.height/2 }, btns };
  })()`);
  const dragTabs = async () => {
    await conn.evaluate(`window.__dndLog = []; true`);
    const g = await geom();
    await mouse('mouseMoved', g.tabs[0].x, g.tabs[0].y, { buttons: 0 });
    await mouse('mousePressed', g.tabs[0].x, g.tabs[0].y);
    for (let i = 1; i <= 12; i++) {
      await mouse('mouseMoved', g.tabs[0].x + (g.tabs[1].x - g.tabs[0].x) * (i / 12), g.tabs[0].y);
      await sleep(60);
    }
    await mouse('mouseReleased', g.tabs[1].x, g.tabs[1].y);
    await sleep(500);
    return { order: await order(), events: (await conn.evaluate(`window.__dndLog`)).length, rects: g.tabs };
  };
  const winState = async () => conn.evaluate(`Promise.all([
    window.__TAURI_INTERNALS__.invoke('plugin:window|is_minimized'),
    window.__TAURI_INTERNALS__.invoke('plugin:window|is_maximized'),
    window.__TAURI_INTERNALS__.invoke('plugin:window|outer_position'),
  ]).then(([min, max, pos]) => ({ min, max, pos }))`);

  console.log('基准拖拽：', JSON.stringify(await dragTabs()));
  console.log('基准再拖回：', JSON.stringify(await dragTabs()));

  // —— 候选 1：S6 最小化 + toggle_maximize 还原 ——
  const g1 = await geom();
  await mouse('mouseMoved', g1.btns[0].x, g1.btns[0].y, { buttons: 0 });
  await mouse('mousePressed', g1.btns[0].x, g1.btns[0].y);
  await mouse('mouseReleased', g1.btns[0].x, g1.btns[0].y);
  await sleep(400);
  console.log('点最小化后窗口状态：', JSON.stringify(await winState()));
  await conn.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|toggle_maximize')`);
  await sleep(400);
  if (await conn.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|is_maximized')`)) {
    await conn.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|toggle_maximize')`);
    await sleep(400);
  }
  await conn.send('Page.bringToFront');
  await sleep(400);
  console.log('候选1 恢复后窗口状态：', JSON.stringify(await winState()));
  console.log('候选1（S6 之后）拖拽：', JSON.stringify(await dragTabs()));
  console.log('候选1 再拖一次：', JSON.stringify(await dragTabs()));

  // —— 候选 2：仅拖窗区 probeDrag ——
  const g2 = await geom();
  await conn.evaluate(`window.__dragProbe = null; window.__dragProbeBound && 0; true`);
  await mouse('mouseMoved', g2.drag.x, g2.drag.y, { buttons: 0 });
  await mouse('mousePressed', g2.drag.x, g2.drag.y);
  await sleep(120);
  await mouse('mouseReleased', g2.drag.x, g2.drag.y);
  await sleep(200);
  console.log('候选2（拖窗区按下）之后拖拽：', JSON.stringify(await dragTabs()));
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
  await sleep(600);
}