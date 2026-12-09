// 诊断 C：qa-window-chrome-140 第 7 段「拖窗区 mousedown 反证」是否污染后续 HTML5 拖拽
// 复刻 probeDrag（含对 .win-btn 的反证按下），随后立刻验标签拖拽；
// 若失败，再补一发「清残留按键」的 mouseReleased 看是否恢复 → 坐实是测量污染而非产品缺陷。
import { until, sleep, launchApp, mainConn, readyBookshelf, buildExe } from './qa-160-lib.mjs';

const inst = await launchApp({ exe: buildExe, tag: 'diag-tab-drag3' });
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
  const geom = () => conn.evaluate(`(() => {
    const tabs = [...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }; });
    const d = document.querySelector('.tab-drag');
    const dr = d.getBoundingClientRect();
    const btn = document.querySelector('.win-controls .win-btn');
    const br = btn.getBoundingClientRect();
    return { tabs, drag: { x: dr.x + dr.width/2, y: dr.y + dr.height/2 }, btn: { x: br.x + br.width/2, y: br.y + br.height/2 } };
  })()`);

  // —— 复刻 140 的 probeDrag ——
  const probeDrag = async (x, y) => {
    await conn.evaluate(`(() => {
      window.__dragProbe = null;
      if (window.__dragProbeBound) return;
      window.__dragProbeBound = true;
      document.addEventListener('mousedown', e => { window.__dragProbe = { prevented: e.defaultPrevented, target: String(e.target.className) }; });
    })()`);
    await mouse('mouseMoved', x, y, { buttons: 0 });
    await mouse('mousePressed', x, y);
    await sleep(120);
    const got = await conn.evaluate(`window.__dragProbe`);
    await mouse('mouseReleased', x, y);
    await sleep(120);
    return got;
  };

  const dragTabs = async (steps = 12, ms = 60) => {
    await conn.evaluate(`window.__dndLog = []; true`);
    const g = await geom();
    await mouse('mouseMoved', g.tabs[0].x, g.tabs[0].y, { buttons: 0 });
    await mouse('mousePressed', g.tabs[0].x, g.tabs[0].y);
    for (let i = 1; i <= steps; i++) {
      const p = i / steps;
      await mouse('mouseMoved', g.tabs[0].x + (g.tabs[1].x - g.tabs[0].x) * p, g.tabs[0].y + (g.tabs[1].y - g.tabs[0].y) * p);
      await sleep(ms);
    }
    await mouse('mouseReleased', g.tabs[1].x, g.tabs[1].y);
    await sleep(500);
    return { order: await order(), events: await conn.evaluate(`window.__dndLog`), focus: await conn.evaluate(`document.hasFocus()`) };
  };

  const g0 = await geom();
  console.log('几何：', JSON.stringify(g0));
  const dp = await probeDrag(g0.drag.x, g0.drag.y);
  console.log('① 拖窗区按下被接管：', JSON.stringify(dp));
  const btn = await probeDrag(g0.btn.x, g0.btn.y + 12);
  console.log('② 三键按下未被接管：', JSON.stringify(btn));
  console.log('②b 此刻窗口状态：', JSON.stringify(await conn.evaluate(`Promise.all([
    window.__TAURI_INTERNALS__.invoke('plugin:window|is_minimized'),
    window.__TAURI_INTERNALS__.invoke('plugin:window|is_maximized'),
    window.__TAURI_INTERNALS__.invoke('plugin:window|outer_position'),
  ]).then(([min, max, pos]) => ({ min, max, pos }))`)));
  console.log('②c 三键 title（确认 list[0] 是最小化）：', JSON.stringify(await conn.evaluate(`[...document.querySelectorAll('.win-controls .win-btn')].map(b => b.title)`)));
  console.log('③ probeDrag 之后拖标签：', JSON.stringify(await dragTabs()));

  // 若窗口被最小化，恢复后再验
  if (await conn.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|is_minimized')`)) {
    await conn.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|toggle_maximize')`);
    await sleep(500);
    if (await conn.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|is_maximized')`)) {
      await conn.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|toggle_maximize')`);
      await sleep(400);
    }
    await conn.send('Page.bringToFront');
    await sleep(600);
    console.log('③b 恢复最小化后再拖：', JSON.stringify(await dragTabs()));
  }

  // 清残留按键后再试一次
  await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(g0.btn.x), y: Math.round(g0.btn.y + 12), button: 'left', buttons: 0, clickCount: 1 });
  await sleep(500);
  console.log('④ 补发 mouseReleased 后再拖：', JSON.stringify(await dragTabs()));
  await conn.send('Page.bringToFront');
  await sleep(800);
  console.log('⑤ bringToFront 后再拖：', JSON.stringify(await dragTabs()));
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
  await sleep(600);
}