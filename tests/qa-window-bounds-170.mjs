// QA 1.7.0 D170-1：独立窗位置尺寸记忆的单位一致性（实机，双隔离铁律）。
//
// 缺陷：前端 rememberBounds 存的是 outerPosition()/outerSize() 的**物理像素**，
// 而 Rust 恢复时误用 builder 的 position()/inner_size()（**逻辑像素**）。
// DPI 125% 下每次重开都放大 1.25 倍，反复开关窗口会一路涨到占满屏。
//
// 修法：Rust 侧改用 PhysicalPosition / PhysicalSize 恢复（restore_bounds），
// 两端同为物理像素，旧存盘数据天然兼容、无需迁移。
//
// **怎么覆盖「窗口重建」这条路径**（关键设计）：
//   独立窗点关闭只是隐藏（Rust CloseRequested 无条件 prevent_close + hide），
//   同一进程内走不到 build + restore_bounds；前端 `plugin:window|destroy`
//   又不在 ACL 白名单里（不该为测试放宽出厂权限）。
//   所以走**整个应用退出后重开、复用同一 WebView2 profile 目录**：
//   localStorage 存在 profile 里，重开后存值还在，而窗口必然是新建的
//   → 恰好命中 restore_bounds，且这正是用户真实场景（今天关掉、明天再开）。
//
// 验证项：
//   1. 首轮打开独立窗 → 存值为物理像素，与 CDP 视口 × dpr 一致
//   2. OS 层改尺寸 → 存值跟随且仍是物理像素
//   3. 隐藏 → 重开（同进程 show 分支）：尺寸不变
//   4. **应用退出重开 × 3 轮（build + restore_bounds 分支）：尺寸恒定不累积放大**
//   5. 位置记忆：移动窗口 → 应用重开后回到记住的物理坐标
//   6. 旧数据兼容：写入 1.6.x 风格物理像素存值，重开按该值原样恢复
//   6b. 小于窗口最小尺寸的存值：一次夹到最小值后恒定（设计约束，与单位放大区分开）
//   7. 非法存值（0 / 负数 / 超大 / 类型错）不炸，回落默认尺寸
//   8. 最大化 / 最小化期间不写存值，还原后尺寸如旧
//   9. 全程无未捕获前端异常
//
// 如实标注：多屏不同 DPI 的跨屏恢复需真实第二显示器，本机单屏无法覆盖，
// 代码层面已保证全程物理像素不做换算（见 restore_bounds 注释），留人工复核。
//
// 用法：node tests/qa-window-bounds-170.mjs [exe]（默认 1.7.0 工作树构建）
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import {
  launchApp, mainConn, windowConn, readyBookshelf, readyApp, seedProject, openProject,
  clickRail, artifactsDir, until, sleep, buildExe, waitExit,
} from './qa-160-lib.mjs';
import { screenProbe, matchBySize, postWindowMessage, moveWindow, SC } from './win32-screen.mjs';

// 必须打 1.7.0 工作树构建（defaultExe 是 1.6.0 正式包，验的是旧代码）
const exe = resolve(process.argv[2] ?? buildExe);
const PANEL_KEY_PREFIX = 'tw.win.panel.';
const PANEL_SETTINGS_KEY = `${PANEL_KEY_PREFIX}settings`;
const PROJECT_TITLE = '窗口记忆170';

/**
 * 打开设定面板独立窗（已开则 Rust 会 show + focus，不重复创建）。
 *
 * 「独立窗」入口在右栏面板的目录控制行里，而图标栏点击是**开关**语义：
 * 面板已开时再点一次会关掉它。所以先判存在，缺了才点图标栏。
 */
const HAS_PANEL_ENTRY = `[...document.querySelectorAll('.tw-list-control button')].some(b => b.title === '在独立窗口中打开此面板')`;
async function openPanel(main, inst) {
  await main.send('Page.bringToFront');
  if (!(await main.evaluate(HAS_PANEL_ENTRY))) {
    assert.equal(await clickRail(main, '设定'), true, '图标栏找不到设定');
    await until(() => main.evaluate(HAS_PANEL_ENTRY), '设定面板控制行未出现');
  }
  await main.evaluate(`[...document.querySelectorAll('.tw-list-control button')].find(b => b.title === '在独立窗口中打开此面板').click()`);
  const conn = await windowConn(inst, 'view=panel', '面板独立窗未打开');
  await until(() => conn.visible('.desk-window'), '面板窗根未渲染');
  return conn;
}

/**
 * 取设定面板的存值。
 *
 * key 形态以 `boundsKey(kind, id)` 为准：面板窗传的 id 是工具名（不是项目 uuid），
 * 故真实 key 为 `tw.win.panel.settings`。
 */
async function storedPanel(main) {
  const raw = await main.evaluate(`localStorage.getItem(${JSON.stringify(PANEL_SETTINGS_KEY)})`);
  assert.ok(raw, `缺少设定面板存值 ${PANEL_SETTINGS_KEY}`);
  return { key: PANEL_SETTINGS_KEY, value: JSON.parse(raw) };
}

/** CDP 视口（CSS 像素 + dpr）→ 期望物理客户区尺寸 */
const viewportOf = conn => conn.evaluate(`({ iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio })`);

/** 视口换算成物理客户区尺寸（取整） */
const physOf = vp => ({ w: Math.round(vp.iw * vp.dpr), h: Math.round(vp.ih * vp.dpr) });

/** OS 层探一遍并按物理尺寸把窗口与 CDP 连接配对 */
async function osRows(inst, main, pwin, prefix, resizeSpec = '') {
  const rows = screenProbe(inst.app.pid, artifactsDir, prefix, resizeSpec);
  const map = matchBySize(rows, { panel: await viewportOf(pwin), main: await viewportOf(main) });
  return { rows, panel: rows.find(r => map[r.idx] === 'panel') ?? null };
}

/** 当前会话（一个应用进程 + 主窗连接 + 可选面板窗连接） */
let inst = null;
let main = null;
let pwin = null;
const sockets = [];

/** 关掉所有 CDP 连接（进程退出前清理，避免悬挂 socket） */
function closeSockets() {
  while (sockets.length) {
    try { sockets.pop().ws.close(); } catch { /* 忽略 */ }
  }
}

/** 首次启动：建作品库与作品 */
async function bootFresh() {
  inst = await launchApp({ exe, tag: 'qa170-bounds' });
  main = await mainConn(inst);
  sockets.push(main);
  await readyBookshelf(main);
  await seedProject(main, PROJECT_TITLE, ['正文一段。']);
  await openProject(main, PROJECT_TITLE);
  return inst;
}

/**
 * 整个应用退出 → 复用同一作品库与同一 WebView2 profile 重开 → 打开面板独立窗。
 *
 * 这条路径必然走 Rust 的 build + restore_bounds（新进程里窗口不存在），
 * 正是 D170-1 的缺陷现场；localStorage 因复用 profile 而保留。
 *
 * **就绪判定不能强求书架首屏**：App.tsx 会从 localStorage 恢复 `tw.tabs` /
 * `tw.active`，重开后直接落在上次的作品标签（写作页），而书架 pane 是
 * `display:none`。用 readyBookshelf 等 `.bookshelf` 可见会永远等不到（假红）。
 * 这里改用 readyApp（写作页 / 书架任一可见即就绪），并要求**不得出现引导页**
 * ——出现了就说明 profile 没真复用上，存值全丢，必须暴露。
 */
async function restartAndOpenPanel(tag) {
  const { dataDir, profileDir } = inst;
  closeSockets();
  inst.app.kill();
  assert.ok(await waitExit(inst), `${tag}：应用未在 15s 内退出`);
  await sleep(600); // 让 WebView2 释放 profile 目录锁
  inst = await launchApp({ exe, tag: 'qa170-bounds', dataDir, profileDir });
  main = await mainConn(inst);
  sockets.push(main);
  const where = await readyApp(main, { allowOnboarding: false });
  console.log(`  ${tag}：重开后就绪于 ${where === 'writer' ? '写作页（标签已恢复）' : '书架'}`);
  await openProject(main, PROJECT_TITLE);
  pwin = await openPanel(main, inst);
  sockets.push(pwin);
  await sleep(1100);
  return pwin;
}

let success = false;
try {
  await bootFresh();

  // —— 1. 首轮：存值单位必须是物理像素 ——
  pwin = await openPanel(main, inst);
  sockets.push(pwin);
  await sleep(900);
  const vp0 = await viewportOf(pwin);
  const { key, value: stored0 } = await storedPanel(main);
  console.log(`  存值 ${key} = ${JSON.stringify(stored0)}；CDP 视口 ${vp0.iw}x${vp0.ih} dpr=${vp0.dpr}`);
  assert.ok(vp0.dpr > 1, `本机应在 DPI 缩放下验证（dpr=${vp0.dpr}）；dpr=1 时本用例抓不到单位缺陷`);
  // outerSize 无边框窗等于客户区；与 CSS 视口 × dpr 应在取整误差内一致
  assert.ok(Math.abs(stored0.width - vp0.iw * vp0.dpr) <= 2,
    `存值宽 ${stored0.width} 应为物理像素（视口 ${vp0.iw} × dpr ${vp0.dpr} = ${vp0.iw * vp0.dpr}）`);
  assert.ok(Math.abs(stored0.height - vp0.ih * vp0.dpr) <= 2,
    `存值高 ${stored0.height} 应为物理像素（视口 ${vp0.ih} × dpr ${vp0.dpr} = ${vp0.ih * vp0.dpr}）`);
  console.log('通过 1：独立窗存值为物理像素，与 CDP 视口 × dpr 一致');

  // —— 2. OS 层改尺寸 → 存值跟随，且仍是物理像素 ——
  const { panel: panelRow } = await osRows(inst, main, pwin, 'bounds-170-base');
  assert.ok(panelRow, 'OS 层未匹配到面板窗（首轮）');
  // 目标尺寸必须**不低于窗口最小尺寸**，否则重开时会被 WM_GETMINMAXINFO 合法夹上去，
  // 那是设计约束不是缺陷（诊断 diag-bounds-restart 坐实：860 < 700 逻辑 × 1.25 = 875 物理）。
  // 设定面板 min_inner_size(720, 700) 逻辑 → 125% 下 900x875 物理。留 24px 余量。
  const dpr0 = (await viewportOf(pwin)).dpr;
  const minPhysW = Math.round(720 * dpr0);
  const minPhysH = Math.round(700 * dpr0);
  const targetW = Math.max(panelRow.client.w - 60, minPhysW + 24);
  const targetH = Math.max(panelRow.client.h - 40, minPhysH + 24);
  console.log(`  窗口最小物理尺寸 ${minPhysW}x${minPhysH}（720x700 逻辑 × ${dpr0}）；本轮目标 ${targetW}x${targetH}`);
  assert.ok(targetW < panelRow.client.w && targetH < panelRow.client.h,
    `目标尺寸应确实小于当前尺寸（当前 ${panelRow.client.w}x${panelRow.client.h}，目标 ${targetW}x${targetH}）`);
  // 按尺寸寻址而非序号：抓屏时的临时置顶会改 Z 序，序号可能错位改到主窗
  screenProbe(inst.app.pid, artifactsDir, 'bounds-170-resized',
    `@${panelRow.client.w}x${panelRow.client.h}:${targetW}:${targetH}`);
  await sleep(900);
  const { value: stored1 } = await storedPanel(main);
  console.log(`  改尺寸后存值 = ${JSON.stringify(stored1)}（目标客户区 ${targetW}x${targetH}）`);
  assert.ok(Math.abs(stored1.width - targetW) <= 2 && Math.abs(stored1.height - targetH) <= 2,
    `改尺寸后存值应跟随物理尺寸 ${targetW}x${targetH}，实得 ${stored1.width}x${stored1.height}`);
  console.log('通过 2：OS 改尺寸后存值跟随更新，仍为物理像素');

  const expectW = stored1.width;
  const expectH = stored1.height;

  // —— 3. 隐藏 → 重开（同进程 show 分支）——
  for (let round = 1; round <= 2; round++) {
    await pwin.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|hide')`);
    await sleep(400);
    await openPanel(main, inst);
    await sleep(700);
    const got = physOf(await viewportOf(pwin));
    assert.ok(Math.abs(got.w - expectW) <= 2 && Math.abs(got.h - expectH) <= 2,
      `第 ${round} 轮「隐藏后重开」尺寸应恒定 ${expectW}x${expectH} 物理，实得 ${got.w}x${got.h}`);
  }
  console.log('通过 3：隐藏 → 重开 2 轮，尺寸恒定');

  // —— 4. 应用退出重开 × 3 轮（build + restore_bounds，缺陷正在这条路上）——
  for (let round = 1; round <= 3; round++) {
    await restartAndOpenPanel(`restart${round}`);
    const vp = await viewportOf(pwin);
    const got = physOf(vp);
    const stored = (await storedPanel(main)).value;
    console.log(`  第 ${round} 轮应用重开：${got.w}x${got.h} 物理（期望 ${expectW}x${expectH}），存值 ${JSON.stringify(stored)}`);
    assert.ok(Math.abs(got.w - expectW) <= 2 && Math.abs(got.h - expectH) <= 2,
      `第 ${round} 轮「应用退出重开」尺寸应恒定为记住的物理尺寸 ${expectW}x${expectH}，实得 ${got.w}x${got.h}。` +
      `若逐轮 ×${vp.dpr} 放大即 D170-1 未修（前端存物理 / Rust 当逻辑用）`);
  }
  console.log('通过 4：应用退出重开 3 轮（走 restore_bounds），尺寸恒定不累积放大 —— D170-1 已修');

  // —— 5. 位置记忆（跨应用重启）——
  const { panel: posRow } = await osRows(inst, main, pwin, 'bounds-170-pos');
  assert.ok(posRow, 'OS 层未匹配到面板窗（位置轮）');
  const wantX = posRow.win.l + 70;
  const wantY = posRow.win.t + 50;
  moveWindow(inst.app.pid, posRow.hwnd, wantX, wantY);
  await sleep(900);
  const { value: storedPos } = await storedPanel(main);
  assert.ok(Math.abs(storedPos.x - wantX) <= 2 && Math.abs(storedPos.y - wantY) <= 2,
    `移动后存值位置应为物理 (${wantX},${wantY})，实得 (${storedPos.x},${storedPos.y})`);
  await restartAndOpenPanel('posback');
  const { panel: backRow } = await osRows(inst, main, pwin, 'bounds-170-posback');
  assert.ok(backRow, 'OS 层未匹配到面板窗（位置恢复轮）');
  console.log(`  位置恢复：期望 (${wantX},${wantY})，实得 (${backRow.win.l},${backRow.win.t})`);
  assert.ok(Math.abs(backRow.win.l - wantX) <= 2 && Math.abs(backRow.win.t - wantY) <= 2,
    `重开后位置应回到记住的物理坐标 (${wantX},${wantY})，实得 (${backRow.win.l},${backRow.win.t})`);
  console.log('通过 5：位置记忆按物理像素存 / 恢复，应用重开回到原处');

  // —— 6. 旧数据兼容（1.6.x 存的就是物理像素，无需迁移）——
  // 取值须 ≥ 窗口最小物理尺寸，否则会被 WM_GETMINMAXINFO 合法夹上去（设计约束，非缺陷）。
  const legacy = { x: 120, y: 90, width: 1100, height: 940 };
  await main.evaluate(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(JSON.stringify(legacy))}); true`);
  await restartAndOpenPanel('legacy');
  const vpLegacy = await viewportOf(pwin);
  console.log(`  旧数据 ${JSON.stringify(legacy)} → 重建视口 ${vpLegacy.iw}x${vpLegacy.ih} dpr=${vpLegacy.dpr}`);
  assert.ok(Math.abs(vpLegacy.iw * vpLegacy.dpr - legacy.width) <= 2
    && Math.abs(vpLegacy.ih * vpLegacy.dpr - legacy.height) <= 2,
    `1.6.x 旧存值（物理像素）应被原样恢复为 ${legacy.width}x${legacy.height} 物理，` +
    `实得 ${Math.round(vpLegacy.iw * vpLegacy.dpr)}x${Math.round(vpLegacy.ih * vpLegacy.dpr)}`);
  console.log('通过 6：1.6.x 旧存值（物理像素）原样恢复，无需迁移');

  // —— 6b. 小于最小值的旧存值：夹到窗口最小尺寸（设计约束，不是单位放大）——
  // 这一条把「重开后变大」的两种原因分开：单位错 = 逐轮 ×dpr 累积；最小值夹取 = 一次到位后恒定。
  const tiny = { x: 140, y: 100, width: 640, height: 500 };
  await main.evaluate(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(JSON.stringify(tiny))}); true`);
  await restartAndOpenPanel('tiny-clamp');
  const vpTiny = await viewportOf(pwin);
  const gotTiny = physOf(vpTiny);
  console.log(`  过小旧值 ${JSON.stringify(tiny)} → 实得 ${gotTiny.w}x${gotTiny.h} 物理（最小 ${minPhysW}x${minPhysH}）`);
  assert.ok(Math.abs(gotTiny.w - minPhysW) <= 2 && Math.abs(gotTiny.h - minPhysH) <= 2,
    `小于最小值的存值应被夹到最小物理尺寸 ${minPhysW}x${minPhysH}，实得 ${gotTiny.w}x${gotTiny.h}`);
  await restartAndOpenPanel('tiny-clamp-2');
  const gotTiny2 = physOf(await viewportOf(pwin));
  assert.ok(Math.abs(gotTiny2.w - gotTiny.w) <= 2 && Math.abs(gotTiny2.h - gotTiny.h) <= 2,
    `夹取后再重开应恒定（${gotTiny.w}x${gotTiny.h}），实得 ${gotTiny2.w}x${gotTiny2.h}——若继续变大才是单位缺陷`);
  console.log('通过 6b：过小存值一次夹到最小尺寸后即恒定，不逐轮放大');

  // —— 7. 非法存值不炸，回落默认 ——
  const badValues = [
    { x: 0, y: 0, width: 0, height: 0 },
    { x: 0, y: 0, width: -800, height: -600 },
    { x: 0, y: 0, width: 99999, height: 99999 },
    { x: 'abc', y: null, width: 'wide', height: {} },
  ];
  for (const [i, bad] of badValues.entries()) {
    await main.evaluate(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(JSON.stringify(bad))}); true`);
    await restartAndOpenPanel(`bad${i}`);
    const vpBad = await viewportOf(pwin);
    assert.ok(vpBad.iw >= 300 && vpBad.ih >= 300,
      `非法存值 #${i} ${JSON.stringify(bad)} 后应回落可用默认尺寸，实得视口 ${vpBad.iw}x${vpBad.ih}`);
    console.log(`  非法存值 #${i} → 回落视口 ${vpBad.iw}x${vpBad.ih}`);
  }
  console.log('通过 7：4 种非法存值均安全回落默认尺寸，未崩溃');

  // —— 8. 最大化不写存值 ——
  // 用 OS 层 WM_SYSCOMMAND(SC_MAXIMIZE/SC_RESTORE)：前端 maximize/unmaximize
  // 不在 ACL 白名单内，而系统命令与用户点最大化按钮走的是同一条路径。
  const beforeMax = (await storedPanel(main)).value;
  const { panel: maxRow } = await osRows(inst, main, pwin, 'bounds-170-max-pre');
  assert.ok(maxRow, 'OS 层未匹配到面板窗（最大化轮）');
  postWindowMessage(inst.app.pid, maxRow.hwnd, 0x0112, SC.MAXIMIZE);
  await sleep(1200);
  const vpMax = await viewportOf(pwin);
  assert.ok(vpMax.iw * vpMax.dpr > beforeMax.width + 40,
    `应确已最大化（视口物理 ${Math.round(vpMax.iw * vpMax.dpr)} 应明显大于记忆宽 ${beforeMax.width}）`);
  const afterMax = (await storedPanel(main)).value;
  assert.deepEqual(afterMax, beforeMax,
    `最大化不应改写存值（否则还原后窗口占满屏）：前 ${JSON.stringify(beforeMax)} 后 ${JSON.stringify(afterMax)}`);
  postWindowMessage(inst.app.pid, maxRow.hwnd, 0x0112, SC.RESTORE);
  await sleep(900);
  const vpRestore = await viewportOf(pwin);
  assert.ok(Math.abs(vpRestore.iw * vpRestore.dpr - beforeMax.width) <= 2,
    `还原后应回到记忆宽 ${beforeMax.width}，实得 ${Math.round(vpRestore.iw * vpRestore.dpr)}`);
  console.log('通过 8：最大化期间不污染位置尺寸存值，还原后尺寸如旧');

  // —— 8b. 最小化同样不写存值（最小化时 outerPosition 是 -32000 之类的哨兵值）——
  const beforeMin = (await storedPanel(main)).value;
  postWindowMessage(inst.app.pid, maxRow.hwnd, 0x0112, SC.MINIMIZE);
  await sleep(1200);
  const afterMin = (await storedPanel(main)).value;
  assert.deepEqual(afterMin, beforeMin,
    `最小化不应改写存值：前 ${JSON.stringify(beforeMin)} 后 ${JSON.stringify(afterMin)}`);
  postWindowMessage(inst.app.pid, maxRow.hwnd, 0x0112, SC.RESTORE);
  await sleep(900);
  console.log('通过 8b：最小化期间不污染位置尺寸存值');

  // —— 9. 全程无未捕获前端异常 ——
  const errs = await main.evaluate(`window.__qaErrors ? window.__qaErrors.length : 0`);
  assert.equal(errs, 0, `主窗出现未捕获异常 ${errs} 条`);

  success = true;
  console.log('QA window-bounds-170 全部通过（D170-1 单位一致性 + 跨应用重启恒定 + 旧数据兼容 + 非法值兜底）');
  console.log('人工复核项：多屏不同 DPI 的跨屏恢复（本机单屏无法覆盖；代码全程物理像素不做换算）');
} finally {
  closeSockets();
  inst?.app.kill();
  if (!success) process.exitCode = 1;
}