// 诊断：OS 层 SetWindowPos 改独立窗尺寸后，存值是否跟随（D170-1 第 2 段红的定位脚本）。
// 只读观察，不改产品代码。用法：node tests/diag-bounds-resize.mjs [exe]
import { resolve } from 'node:path';
import {
  launchApp, mainConn, windowConn, readyBookshelf, seedProject, openProject,
  clickRail, artifactsDir, until, sleep, buildExe,
} from './qa-160-lib.mjs';
import { screenProbe, matchBySize } from './win32-screen.mjs';

const exe = resolve(process.argv[2] ?? buildExe);
const readStored = main => main.evaluate(`(() => {
  const out = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith('tw.win.')) out[k] = JSON.parse(localStorage.getItem(k));
  }
  return out;
})()`);
const viewportOf = conn => conn.evaluate(`({ iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio })`);

let inst = null;
const sockets = [];
try {
  inst = await launchApp({ exe, tag: 'diag-bounds' });
  const main = await mainConn(inst);
  sockets.push(main);
  await readyBookshelf(main);
  await seedProject(main, '记忆诊断', ['正文。']);
  await openProject(main, '记忆诊断');
  await main.send('Page.bringToFront');
  await clickRail(main, '设定');
  await until(() => main.evaluate(`[...document.querySelectorAll('.tw-list-control button')].some(b => b.title === '在独立窗口中打开此面板')`), '控制行');
  await main.evaluate(`[...document.querySelectorAll('.tw-list-control button')].find(b => b.title === '在独立窗口中打开此面板').click()`);
  const pwin = await windowConn(inst, 'view=panel', '面板窗');
  sockets.push(pwin);
  await until(() => pwin.visible('.desk-window'), '面板根');
  await sleep(900);

  const vpP = await viewportOf(pwin);
  const vpM = await viewportOf(main);
  console.log('CDP panel', vpP, 'main', vpM);
  const rows0 = screenProbe(inst.app.pid, artifactsDir, 'diag-bounds-0', '');
  console.log('rows0', JSON.stringify(rows0.map(r => ({ idx: r.idx, title: r.title, client: r.client, win: r.win })), null, 1));
  const map0 = matchBySize(rows0, { panel: vpP, main: vpM });
  console.log('map0', map0);
  const row = rows0.find(r => map0[r.idx] === 'panel');
  console.log('panelRow', row && { idx: row.idx, client: row.client });
  console.log('stored before', await readStored(main));

  const tw = row.client.w - 60, th = row.client.h - 40;
  const rows1 = screenProbe(inst.app.pid, artifactsDir, 'diag-bounds-1', `${row.idx}:${tw}:${th}`);
  console.log(`resize -> idx=${row.idx} ${tw}x${th}`);
  console.log('rows1', JSON.stringify(rows1.map(r => ({ idx: r.idx, title: r.title, client: r.client, win: r.win })), null, 1));
  await sleep(1200);
  console.log('CDP panel after', await viewportOf(pwin));
  console.log('stored after', await readStored(main));
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  inst?.app.kill();
}