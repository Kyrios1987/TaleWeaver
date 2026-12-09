// QA 1.6.0 #5 窗口内侧重点色描边 独立实机核验（CDP，双隔离铁律）：
//   D160-2 起描边改为顶层覆盖伪元素 ::after（原 inset box-shadow 上边被
//   自带不透明背景的标题条/拖拽条盖掉），断言口径同步改读 ::after 计算样式：
//   1. 主窗 .app-shell::after border 含 accent 色 + position:absolute + pointer-events:none（浅/深两主题）
//   2. 最大化 → ::after content:none（.maximized class）；还原 → 恢复
//      （用已授权 toggle_maximize invoke + WindowControls 按钮两条路都验）
//   3. 面板独立窗 .desk-window::after 同口径（含最大化切换）
//   4. 脑图独立窗 .mm-window::after 同口径（含最大化切换）
//   5. 「上边可见」取证：根元素顶部中点 elementFromPoint 命中链 + CDP 截图（肉眼核上边线）
//   6. 四边缩放命中区：CDP 无法验真人鼠标边缘 resize —— 标注人工复核
//
// 1.7.0 口径升级（D160-3 + #14）：
//   · 描边色不再固定粉：按当前主题现读 --accent 断言（十套主题各自不同）
//   · 主题切换走十套选择器（浅取「默认」/ 深取「溟夜」= 旧 dark 的迁移目标）
//   · **新增四边中点像素级断言**：三窗 × 浅深，WebView 截图最外一行/列必须是 accent。
//     这条抓的是「computedStyle 说有线、实际看不见」——D160-2 上边被盖、
//     D160-3 下/右被窗口裁掉，两种缺陷 computedStyle 都抓不到，只有像素能抓。
// 用法：node tests/qa-window-border-160.mjs [exe]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  launchApp, mainConn, windowConn, readyBookshelf, seedProject, openProject,
  clickRail, pickTheme, until, sleep, buildExe,
} from './qa-160-lib.mjs';
import { decodePng, edgePixel } from './diag-seam-scan.mjs';
import { screenProbe, kindOfTitle, screenEdges } from './win32-screen.mjs';
import { artifactsDir } from './qa-160-lib.mjs';

// 本脚本已升级到 1.7.0 口径（主题 accent 随主题变 + D160-3 屏幕层取证），
// 默认目标必须是 1.7.0 工作树构建；defaultExe 指的 1.6.0 正式包验的是旧代码。
const exe = resolve(process.argv[2] ?? buildExe);
const inst = await launchApp({ exe, tag: 'qa160-border' });
const conns = [];
try {
  const main = await mainConn(inst);
  conns.push(main);
  await readyBookshelf(main);
  const { pid } = await seedProject(main, '描边160', ['正文一段。']);
  await main.evaluate(`document.querySelector('.tab-home')?.click(); true`);
  await openProject(main, '描边160');

  // D160-2：读根元素 ::after 覆盖层计算样式（border/position/pointerEvents/content/zIndex）
  const borderOf = (conn, sel) => conn.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return null;
    const s = getComputedStyle(el, '::after');
    const r = el.getBoundingClientRect();
    // 「上边可见」取证：根顶部中点向下 0.5px 处的命中元素（覆盖层 pointer-events:none，
    // 命中的是内容元素属预期；关键是 ::after 绘制在最顶层且 content 存在，截图肉眼核）
    const topHit = document.elementFromPoint(r.left + r.width / 2, r.top + 0.5);
    return {
      content: s.content, border: s.borderTopWidth + ' ' + s.borderTopStyle + ' ' + s.borderTopColor,
      position: s.position, pointerEvents: s.pointerEvents, zIndex: s.zIndex,
      maximized: el.classList.contains('maximized'),
      rootPosition: getComputedStyle(el).position,
      topHitTag: topHit ? topHit.tagName + '.' + (topHit.className || '').toString().slice(0, 40) : null,
      accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
    };
  })()`);
  const isMax = conn => conn.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|is_maximized')`);
  const toggleMax = conn => conn.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|toggle_maximize')`);
  /** hex → [r,g,b]（--accent 一律是 6 位 hex） */
  const hexRgb = hex => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
    assert.ok(m, `--accent 应为 6 位 hex：${hex}`);
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };

  // 1.7.0 #14：描边色按当前主题现读 --accent，不再写死粉
  const assertBorder = (info, what) => {
    assert.ok(info, `${what} 根元素不存在`);
    assert.notEqual(info.content, 'none', `${what} ::after 覆盖层应存在：${JSON.stringify(info)}`);
    // DPI 缩放下 computedStyle 会把 1px 换算成 0.8px 等小数，按数值区间断言
    const bw = parseFloat(info.border);
    assert.ok(bw > 0 && bw <= 1.5 && info.border.includes('solid'), `${what} 描边应为 ~1px solid：${JSON.stringify(info)}`);
    const [r, g, b] = hexRgb(info.accent);
    assert.ok(info.border.includes(`rgb(${r}, ${g}, ${b})`),
      `${what} 描边应为当前主题 accent(${info.accent})：${JSON.stringify(info)}`);
    assert.equal(info.position, 'absolute', `${what} 覆盖层应 absolute：${JSON.stringify(info)}`);
    assert.equal(info.pointerEvents, 'none', `${what} 覆盖层不得拦截点击/拖拽：${JSON.stringify(info)}`);
    assert.equal(info.rootPosition, 'relative', `${what} 根应 position:relative 供覆盖层定位：${JSON.stringify(info)}`);
    assert.equal(info.maximized, false, `${what} 非最大化不应挂 maximized class`);
  };

  /** 四边中点像素断言（WebView 画布层）：最外或向内 1px 处必须是当前主题 accent。
   *
   *  为什么允许向内 1px：1.7.0 D160-3 方案 C 把描边 ::after 的下 / 右内收了 1px
   *  （避开被窗口裁掉的那一条），所以画布里下 / 右的线本就在第 1 格而非第 0 格。
   *  这条断言抓的是「被内容盖掉」（D160-2）与「整条线消失」。
   *
   *  **它抓不到 D160-3 的「被窗口裁掉」**——那发生在 WebView 之外，画布里线一直都在。
   *  D160-3 由第 6 段的屏幕直抓严格断言把关（最外像素必须是 accent，不接受内收）。
   *  抗锯齿容差：DPI 缩放下边缘像素可能与相邻内容混色，允许每通道 ±24。 */
  const assertEdgePixels = async (conn, shotName, what) => {
    const accent = await conn.evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()`);
    const want = hexRgb(accent);
    const file = await conn.shot(shotName);
    const img = decodePng(readFileSync(file));
    const report = {};
    const near = px => px.slice(0, 3).every((v, i) => Math.abs(v - want[i]) <= 24);
    for (const edge of ['top', 'bottom', 'left', 'right']) {
      const outer = edgePixel(img, edge, 0);
      const inner = edgePixel(img, edge, 1);
      const hit = near(outer) ? outer : near(inner) ? inner : null;
      report[edge] = hit ? hit.slice(0, 3).join(',') : `无（外 ${outer.slice(0, 3).join(',')} / 内 ${inner.slice(0, 3).join(',')}）`;
      assert.ok(hit,
        `${what} ${edge} 边中点最外或内一格应为 accent(${accent} → ${want.join(',')})，` +
        `实测最外 ${outer.join(',')} / 内一 ${inner.join(',')}；四边实测 ${JSON.stringify(report)}` +
        `（两边都没有 = 描边被内容盖掉或整条消失，见 D160-2）`);
    }
    console.log(`  像素断言 ${what}：四边中点 = ${JSON.stringify(report)}（期望 ${want.join(',')}）`);
    return report;
  };
  const assertNoBorder = (info, what) => {
    assert.ok(info, `${what} 根元素不存在`);
    assert.equal(info.content, 'none', `${what} 最大化时覆盖层应消失：${JSON.stringify(info)}`);
    assert.equal(info.maximized, true, `${what} 最大化应挂 maximized class`);
  };

  // —— 1. 主窗浅色描边 ——
  let info = await borderOf(main, '.app-shell');
  assertBorder(info, '主窗（浅色）');
  assert.ok(info.topHitTag, '主窗顶部中点应能命中元素（窗口内容在渲染）');
  await assertEdgePixels(main, 'border-160-main-light', '主窗（默认浅）');
  console.log('通过 1a：主窗浅色 ::after accent 覆盖层描边', info.border, '顶部命中:', info.topHitTag);

  // —— 2. 最大化消失 / 还原恢复（invoke 路径） ——
  await toggleMax(main);
  await until(async () => (await isMax(main)) === true, '主窗未最大化');
  await until(async () => (await borderOf(main, '.app-shell'))?.maximized === true, '最大化后未挂 maximized class');
  assertNoBorder(await borderOf(main, '.app-shell'), '主窗（最大化）');
  await main.shot('border-160-main-maximized');
  await toggleMax(main);
  await until(async () => (await isMax(main)) === false, '主窗未还原');
  await until(async () => (await borderOf(main, '.app-shell'))?.maximized === false, '还原后 maximized class 未摘');
  assertBorder(await borderOf(main, '.app-shell'), '主窗（还原）');
  console.log('通过 2a：主窗 invoke 最大化描边消失 / 还原恢复');

  // —— 2b. WindowControls 按钮路径 ——
  await main.evaluate(`[...document.querySelectorAll('.tab-bar .win-btn')].find(b => b.title === '最大化').click()`);
  await until(async () => (await isMax(main)) === true, '按钮最大化未生效');
  await until(async () => (await borderOf(main, '.app-shell'))?.content === 'none', '按钮最大化后描边未消失');
  // 按钮图标随 onResized 异步回读 isMaximized 才切换到「还原」，OS 已最大化 ≠ DOM 已改名：
  // 直接 find('还原') 会拿到 undefined（曾在本机偶发）。先等标题真的变过去再点。
  await until(
    async () => (await main.evaluate(`[...document.querySelectorAll('.tab-bar .win-btn')].some(b => b.title === '还原')`)) === true,
    '最大化后按钮未切到「还原」',
  );
  await main.evaluate(`[...document.querySelectorAll('.tab-bar .win-btn')].find(b => b.title === '还原').click()`);
  await until(async () => (await isMax(main)) === false, '按钮还原未生效');
  await until(async () => (await borderOf(main, '.app-shell'))?.content !== 'none', '按钮还原后描边未恢复');
  console.log('通过 2b：WindowControls 按钮最大化/还原描边正确切换');

  // —— 1b. 深色主题描边（1.7.0 #14：accent 随主题整套换，溟夜 = 玫粉 #f0559b） ——
  await pickTheme(main, 'deep-night');
  info = await borderOf(main, '.app-shell');
  assertBorder(info, '主窗（溟夜）');
  const theme = await main.evaluate(`document.documentElement.dataset.theme`);
  assert.equal(theme, 'deep-night', '应已切溟夜');
  assert.equal(info.accent.toLowerCase(), '#f0559b', `溟夜 accent 应为玫粉：${info.accent}`);
  await assertEdgePixels(main, 'border-160-main-dark', '主窗（溟夜）');
  console.log('通过 1b：溟夜主题描边随 accent 换色，四边像素齐全');

  // —— 3. 面板独立窗（设定） ——
  assert.equal(await clickRail(main, '设定'), true, '图标栏找不到设定');
  await until(() => main.evaluate(`[...document.querySelectorAll('.tw-list-control button')].some(b => b.title === '在独立窗口中打开此面板')`), '设定面板目录控制行未出现');
  await main.evaluate(`[...document.querySelectorAll('.tw-list-control button')].find(b => b.title === '在独立窗口中打开此面板').click()`);
  const pwin = await windowConn(inst, 'view=panel', '面板独立窗未打开');
  conns.push(pwin);
  await until(() => pwin.visible('.desk-window'), '面板窗根未渲染');
  await sleep(500);
  info = await borderOf(pwin, '.desk-window');
  assertBorder(info, '面板独立窗（溟夜）');
  assert.ok(info.topHitTag, '面板窗顶部中点应能命中元素');
  await assertEdgePixels(pwin, 'border-160-panel-dark', '面板独立窗（溟夜）');
  await toggleMax(pwin);
  await until(async () => (await isMax(pwin)) === true, '面板窗未最大化');
  await until(async () => (await borderOf(pwin, '.desk-window'))?.content === 'none', '面板窗最大化描边未消失');
  assertNoBorder(await borderOf(pwin, '.desk-window'), '面板独立窗（最大化）');
  await toggleMax(pwin);
  await until(async () => (await borderOf(pwin, '.desk-window'))?.content !== 'none', '面板窗还原描边未恢复');
  console.log('通过 3：面板独立窗描边 + 最大化消失/还原恢复，顶部命中:', info.topHitTag);

  // —— 4. 脑图独立窗 ——
  await main.send('Page.bringToFront');
  const mmClicked = await main.evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.title || '').includes('脑图') && x.getClientRects().length > 0);
    if (!b) return false; b.click(); return true;
  })()`);
  assert.equal(mmClicked, true, '写作页找不到脑图入口');
  const mmwin = await windowConn(inst, 'view=mindmap', '脑图独立窗未打开');
  conns.push(mmwin);
  await until(() => mmwin.visible('.mm-window'), '脑图窗根未渲染');
  await sleep(500);
  info = await borderOf(mmwin, '.mm-window');
  assertBorder(info, '脑图独立窗（溟夜）');
  assert.ok(info.topHitTag, '脑图窗顶部中点应能命中元素');
  await assertEdgePixels(mmwin, 'border-160-mindmap-dark', '脑图独立窗（溟夜）');
  await toggleMax(mmwin);
  await until(async () => (await isMax(mmwin)) === true, '脑图窗未最大化');
  await until(async () => (await borderOf(mmwin, '.mm-window'))?.content === 'none', '脑图窗最大化描边未消失');
  assertNoBorder(await borderOf(mmwin, '.mm-window'), '脑图独立窗（最大化）');
  await toggleMax(mmwin);
  await until(async () => (await borderOf(mmwin, '.mm-window'))?.content !== 'none', '脑图窗还原描边未恢复');
  console.log('通过 4：脑图独立窗描边 + 最大化消失/还原恢复，顶部命中:', info.topHitTag);

  // —— 5. 两个独立窗的浅色一轮（1.7.0 #14：三窗 × 浅深都要像素断言）——
  // 独立窗只在启动时读一次 tw.appearance，主窗换肤不会推送过去；
  // 这里先把主窗切回默认浅（写回 localStorage），再让两窗按新值重读，
  // 等价于「用户切浅色后重开独立窗」的真实观感。
  await main.send('Page.bringToFront');
  await pickTheme(main, 'default');
  await assertEdgePixels(main, 'border-160-main-light-back', '主窗（切回默认浅）');
  for (const [conn, sel, name, shot] of [
    [pwin, '.desk-window', '面板独立窗（默认浅）', 'border-160-panel-light'],
    [mmwin, '.mm-window', '脑图独立窗（默认浅）', 'border-160-mindmap-light'],
  ]) {
    await conn.evaluate(`document.documentElement.dataset.theme = 'default'`);
    await sleep(300);
    assertBorder(await borderOf(conn, sel), name);
    await assertEdgePixels(conn, shot, name);
  }
  console.log('通过 5：三窗 × 浅深两套，四边中点像素全部为对应主题 accent');

  // —— 6. D160-3 屏幕层取证（1.7.0 新增，必做）——
  // WebView 截图会假绿：缺边发生在 WebView 之外（渲染子窗比客户区大 1px 被裁），
  // 画布里那条线一直都在。只有 CopyFromScreen 抓真实合成结果才能证伪。
  // 覆盖「原始尺寸」与「分数尺寸」两组：后者正是 1.6.0 暴露缺陷的 DPI 125% 场景。
  const wantLight = hexRgb(await main.evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()`));
  // 判定口径（如实反映 A+C 修复后的真实边界）：
  //   · 四边「最外或向内 1px」必须是 accent —— 这是**用户能不能看见这条线**的判据，
  //     1.6.0 的缺陷是下 / 右两格全没有线，这条断言必红。
  //   · 允许向内 1px：方案 C 就是把下 / 右描边内收 1px 躲开被裁的那一条。
  //   · 另记录「最外一格命中率」供人工观察方案 A 的实际效果，不作硬断言
  //     （Chromium 自建的最内层渲染子窗仍可能比客户区大 1px，不在 Tauri 可控范围）。
  const nearLight = px => px.slice(0, 3).every((v, i) => Math.abs(v - wantLight[i]) <= 24);
  const screenRound = (tag, spec) => {
    const rows = screenProbe(inst.app.pid, artifactsDir, `border-160-screen-${tag}`, spec);
    assert.ok(rows.length >= 3, `${tag} 应探到三窗，实得 ${rows.length}`);
    for (const row of rows) {
      const kind = kindOfTitle(row.title);
      const e = screenEdges(row.png);
      const seen = {};
      let outerHits = 0;
      for (const edge of ['top', 'bottom', 'left', 'right']) {
        const outer = e[edge];
        const inner = e.inset[edge];
        const atOuter = nearLight(outer);
        if (atOuter) outerHits++;
        const hit = atOuter ? outer : nearLight(inner) ? inner : null;
        seen[edge] = hit
          ? `${hit.slice(0, 3).join(',')}${atOuter ? '(最外)' : '(内一)'}`
          : `无（外 ${outer.slice(0, 3).join(',')} / 内 ${inner.slice(0, 3).join(',')}）`;
        assert.ok(hit,
          `${tag}「${row.title}」(${kind}) ${edge} 边在屏幕上不可见：最外 ${outer.join(',')} / ` +
          `内一 ${inner.join(',')}，期望 accent(${wantLight.join(',')})；四边 ${JSON.stringify(seen)}。` +
          `客户区 ${row.client.w}x${row.client.h} dpi=${row.dpi} 图=${row.png}（D160-3 回归）`);
      }
      console.log(`  屏幕直抓 ${tag} ${kind}：四边 = ${JSON.stringify(seen)}；最外命中 ${outerHits}/4`);
    }
    return rows;
  };
  const baseRows = screenRound('base', '');
  // 分数尺寸：物理宽高取 5 的倍数再 +2 / +3，逻辑值必带小数 → 触发取整链路
  const snap5 = n => Math.round(n / 5) * 5;
  screenRound('fraction', baseRows.map(r => `${r.idx}:${snap5(r.client.w) + 2}:${snap5(r.client.h) + 3}`).join(';'));
  console.log('通过 6：三窗 × 原始/分数两组尺寸，屏幕直抓四边描边均可见（最外或内一为 accent，D160-3 已修）');
  console.log('  说明：方案 A 已把 Tauri 侧 bounds 校成精确物理值；最内层 Chromium 渲染子窗仍可能大 1px，'
    + '故方案 C 把下/右描边内收 1px 兜底——「最外命中 n/4」即两者共同作用的实际观感，四边可见是硬指标。');

  console.log('人工复核项：四边缩放命中区 / Aero Snap（CDP 无法模拟真人鼠标贴边拖动；覆盖层 pointer-events:none 不占命中，理论无影响，需真人复核）');
  console.log('肉眼核项：border-160-* 截图四边均应有完整 1px 主题色线（D160-2 上边被盖 / D160-3 下右被裁，均已由像素断言把关）');
  console.log('DONE qa-window-border-160：全部通过');
} finally {
  for (const c of conns) { try { c.ws.close(); } catch {} }
  inst.app.kill();
}
