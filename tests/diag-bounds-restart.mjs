// 诊断：D170-1 走法 A「应用退出重开」后尺寸为何比存值大（1228x860 → 1229x875）。
//
// 只读诊断，不改产品代码。打印每一轮：
//   · 退出前 localStorage 存值 + OS 层窗口客户区
//   · 重开后 OS 层客户区随时间的变化（看是否被后续事件改回去）
//   · 重开后 localStorage 存值（看前端是否把新尺寸回写）
// 用法：node tests/diag-bounds-restart.mjs [exe]
import { resolve } from 'node:path';
import {
  launchApp, mainConn, windowConn, readyBookshelf, readyApp, seedProject, openProject,
  clickRail, artifactsDir, until, sleep, buildExe, waitExit,
} from './qa-160-lib.mjs';
import { screenProbe, matchBySize } from './win32-screen.mjs';

const exe = resolve(process.argv[2] ?? buildExe);
const KEY = 'tw.win.panel.settings';
const TITLE = '诊断记忆170';
const HAS_ENTRY = `[...document.querySelectorAll('.tw-list-control button')].some(b => b.title === '在独立窗口中打开此面板')`;

let inst = null, main = null, pwin = null;
const sockets = [];
const closeSockets = () => { while (sockets.length) { try { sockets.pop().ws.close(); } catch { /* 忽略 */ } } };
const vp = c => c.evaluate(`({ iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio })`);
const stored = async () => JSON.parse(await main.evaluate(`localStorage.getItem(${JSON.stringify(KEY)})`) ?? 'null');

async function openPanel() {
  await main.send('Page.bringToFront');
  if (!(await main.evaluate(HAS_ENTRY))) {
    await clickRail(main, '设定');
    await until(() => main.evaluate(HAS_ENTRY), '面板控制行未出现');
  }
  await main.evaluate(`[...document.querySelectorAll('.tw-list-control button')].find(b => b.title === '在独立窗口中打开此面板').click()`);
  const c = await windowConn(inst, 'view=panel', '面板窗未开');
  await until(() => c.visible('.desk-window'), '面板根未渲染');
  return c;
}

/** 只量几何，不抓屏（抓屏会置顶改 Z 序，干扰观测） */
async function osRows(prefix) {
  const rows = screenProbe(inst.app.pid, artifactsDir, prefix);
  const map = matchBySize(rows, { panel: await vp(pwin), main: await vp(main) });
  return { rows, panel: rows.find(r => map[r.idx] === 'panel') ?? null };
}

try {
  inst = await launchApp({ exe, tag: 'diag-bounds-restart' });
  main = await mainConn(inst); sockets.push(main);
  await readyBookshelf(main);
  await seedProject(main, TITLE, ['正文。']);
  await openProject(main, TITLE);
  pwin = await openPanel(); sockets.push(pwin);
  await sleep(1200);

  const { panel: row0 } = await osRows('diag-restart-base');
  console.log('初始 OS 客户区：', JSON.stringify(row0?.client), '存值：', JSON.stringify(await stored()));

  // OS 改小尺寸（按尺寸寻址）
  const tw = row0.client.w - 60, th = row0.client.h - 40;
  screenProbe(inst.app.pid, artifactsDir, 'diag-restart-resized', `@${row0.client.w}x${row0.client.h}:${tw}:${th}`);
  await sleep(1200);
  const before = await stored();
  const { panel: row1 } = await osRows('diag-restart-after-resize');
  console.log(`改尺寸目标 ${tw}x${th}；OS 实得`, JSON.stringify(row1?.client), '存值：', JSON.stringify(before));

  const { dataDir, profileDir } = inst;
  closeSockets();
  inst.app.kill();
  await waitExit(inst);
  await sleep(800);
  inst = await launchApp({ exe, tag: 'diag-bounds-restart', dataDir, profileDir });
  main = await mainConn(inst); sockets.push(main);
  console.log('重开就绪于：', await readyApp(main, { allowOnboarding: false }));
  console.log('重开瞬间存值（开面板前）：', JSON.stringify(await stored()));
  await openProject(main, TITLE);
  pwin = await openPanel(); sockets.push(pwin);

  // 逐时刻观察：面板刚建好 → 稳定后
  for (const ms of [0, 300, 600, 1000, 1500, 2500]) {
    await sleep(ms);
    const v = await vp(pwin);
    const s = await stored();
    console.log(`  +${ms}ms：CDP 视口 ${v.iw}x${v.ih} dpr=${v.dpr} → 物理 ${Math.round(v.iw * v.dpr)}x${Math.round(v.ih * v.dpr)}；存值 ${JSON.stringify(s)}`);
  }
  const probe2 = await osRows('diag-restart-reopened');
  console.log('重开后 OS 客户区：', JSON.stringify(probe2.panel?.client), '（期望', `${before.width}x${before.height}）`);
  console.log('全部窗口：', JSON.stringify(probe2.rows.map(r => ({ idx: r.idx, client: r.client, title: r.title }))));

  // 最小尺寸夹取假设取证：面板 min_inner_size(720,700) 逻辑 → ×1.25 = 900x875 物理。
  // 若重开后客户区恒为 875 高（存值 860 < 875），即为最小值夹取，而非单位放大。
  const v = await vp(pwin);
  console.log(`最小尺寸夹取核对：min_h 逻辑 700 × dpr ${v.dpr} = ${700 * v.dpr} 物理；` +
    `存值高 ${before.height} ${before.height < 700 * v.dpr ? '<' : '>='} 该下限`);
} finally {
  closeSockets();
  inst?.app.kill();
}