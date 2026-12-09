// D160-3 修复复验：分数尺寸下屏幕直抓四边是否齐（含 rendererDelta 观测）。
// 用法：node tests/diag-fit-check.mjs [exe]
import { resolve } from 'node:path';
import {
  launchApp, mainConn, windowConn, readyBookshelf, seedProject, openProject,
  clickRail, clickTb, artifactsDir, until, sleep, buildExe,
} from './qa-160-lib.mjs';
import { screenProbe, kindOfTitle, rendererDelta, screenEdges } from './win32-screen.mjs';

const exe = resolve(process.argv[2] ?? buildExe);
let inst = null;
const sockets = [];
try {
  inst = await launchApp({ exe, tag: 'diag-fit' });
  const main = await mainConn(inst);
  sockets.push(main);
  await readyBookshelf(main);
  await seedProject(main, '贴合复验', ['正文一段。']);
  await openProject(main, '贴合复验');
  await clickRail(main, '设定');
  await until(() => main.evaluate(`[...document.querySelectorAll('.tw-list-control button')].some(b => b.title === '在独立窗口中打开此面板')`), '设定面板控制行未出现');
  await main.evaluate(`[...document.querySelectorAll('.tw-list-control button')].find(b => b.title === '在独立窗口中打开此面板').click()`);
  const pwin = await windowConn(inst, 'view=panel', '面板独立窗未打开');
  sockets.push(pwin);
  await until(() => pwin.visible('.desk-window'), '面板窗根未渲染');
  await main.send('Page.bringToFront');
  await clickTb(main, '脑图');
  const mwin = await windowConn(inst, 'view=mindmap', '脑图独立窗未打开');
  sockets.push(mwin);
  await until(() => mwin.visible('.mm-window'), '脑图窗根未渲染');
  await sleep(1200);

  const accentOf = async conn => conn.evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()`);
  const accents = { main: await accentOf(main), panel: await accentOf(pwin), mindmap: await accentOf(mwin) };

  const report = (tag, spec) => {
    const rows = screenProbe(inst.app.pid, artifactsDir, `fit-${tag}`, spec);
    console.log(`\n===== ${tag} ${spec || '(原始尺寸)'} =====`);
    for (const r of rows) {
      const kind = kindOfTitle(r.title);
      const d = rendererDelta(r);
      const e = screenEdges(r.png);
      const fmt = p => p.slice(0, 3).join(',');
      console.log(`${kind.padEnd(8)} client=${r.client.w}x${r.client.h} delta=${d ? d.dw + ',' + d.dh : '?'} accent=${accents[kind]}`);
      console.log(`   最外 top=${fmt(e.top)} bottom=${fmt(e.bottom)} left=${fmt(e.left)} right=${fmt(e.right)}`);
      console.log(`   内一 top=${fmt(e.inset.top)} bottom=${fmt(e.inset.bottom)} left=${fmt(e.inset.left)} right=${fmt(e.inset.right)}`);
    }
    return rows;
  };

  const base = report('base', '');
  const snap5 = n => Math.round(n / 5) * 5;
  report('fraction', base.map(r => `${r.idx}:${snap5(r.client.w) + 2}:${snap5(r.client.h) + 2}`).join(';'));
  report('fraction2', base.map(r => `${r.idx}:${snap5(r.client.w) + 3}:${snap5(r.client.h) + 1}`).join(';'));
  console.log('\nDONE diag-fit-check');
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  inst?.app.kill();
}