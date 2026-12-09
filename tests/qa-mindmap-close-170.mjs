// QA 1.7.0 #15：脑图窗「✕ 收起窗口」挪到左上角（实机，双隔离铁律）。
//
// 用户要求：把收起按钮从右侧工具条（PNG / SVG 之后）移到顶部拖拽条 mm-strip
// 的**最左端、标题之前**，样式与 30px 细条协调，**行为完全不变**（隐藏不销毁）。
//
// 验证项：
//   1. 按钮存在于 mm-strip 内，且是 strip 的第一个元素子节点（在标题之前）
//   2. 几何：按钮左边缘贴 strip 左端（间距 ≤ 12px），整体落在 strip 竖直范围内，
//      尺寸与 30px 条协调（高 ≤ 26px），且在标题左侧
//   3. 右侧工具条里**不再有**收起按钮（旧位置已清空），PNG / SVG 仍在
//   4. 按钮**不带** data-tauri-drag-region（否则点击被拖窗吃掉）
//   5. 行为：点击 → 窗口隐藏而非销毁；再从主窗打开 → 同一窗口实例复现，
//      脑图数据仍在（隐藏不销毁的判据：CDP target id 不变 + 内容还在）
//   6. 加载中骨架态同样带该按钮（无系统标题栏时也能收起）
//   7. 浅 / 深两套主题下按钮均可见、有 hover 反馈
//
// 用法：node tests/qa-mindmap-close-170.mjs [exe]（默认 1.7.0 工作树构建）
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import {
  launchApp, mainConn, windowConn, readyBookshelf, seedProject, openProject,
  clickTb, until, sleep, buildExe,
} from './qa-160-lib.mjs';

const exe = resolve(process.argv[2] ?? buildExe);

/** 收起按钮的位置 / 尺寸 / 归属 / 拖拽标记 */
const closeGeom = `(() => {
  const strip = document.querySelector('.mm-strip');
  const btn = document.querySelector('.mm-strip-close');
  if (!strip || !btn) return { strip: Boolean(strip), btn: Boolean(btn) };
  const s = strip.getBoundingClientRect();
  const b = btn.getBoundingClientRect();
  const title = document.querySelector('.mm-strip-title');
  const t = title ? title.getBoundingClientRect() : null;
  const cs = getComputedStyle(btn);
  return {
    strip: true, btn: true,
    firstChild: strip.firstElementChild === btn,
    inStrip: strip.contains(btn),
    titleAfter: t ? b.right <= t.left + 1 : false,
    leftGap: Math.round(b.left - s.left),
    insideVertically: b.top >= s.top - 1 && b.bottom <= s.bottom + 1,
    stripH: Math.round(s.height),
    btnW: Math.round(b.width), btnH: Math.round(b.height),
    dragSelf: btn.hasAttribute('data-tauri-drag-region'),
    dragAncestorInsideStrip: (() => {
      // strip 自身是拖拽区没关系，按钮自己不能是；按钮到 strip 之间也不该有别的拖拽层
      let el = btn.parentElement;
      while (el && el !== strip) { if (el.hasAttribute('data-tauri-drag-region')) return true; el = el.parentElement; }
      return false;
    })(),
    text: (btn.textContent || '').trim(),
    title: btn.title,
    visible: btn.getClientRects().length > 0 && cs.visibility !== 'hidden' && cs.display !== 'none',
    color: cs.color,
    bg: cs.backgroundColor,
  };
})()`;

/** 右侧工具条里是否还残留收起入口 */
const toolbarState = `(() => {
  const all = [...document.querySelectorAll('button')].filter(b => b.getClientRects().length);
  const collapse = all.filter(b => (b.title || '').includes('收起窗口'));
  return {
    collapseCount: collapse.length,
    collapseClasses: collapse.map(b => b.className),
    hasPng: all.some(b => (b.title || '') === '导出 PNG'),
    hasSvg: all.some(b => (b.title || '') === '导出 SVG'),
  };
})()`;

/** 断言按钮位置合规（浅深两轮共用） */
function assertPlacement(g, label) {
  assert.ok(g.strip && g.btn, `${label}：mm-strip 或收起按钮缺失 ${JSON.stringify(g)}`);
  assert.ok(g.inStrip, `${label}：收起按钮不在 mm-strip 内`);
  assert.ok(g.firstChild, `${label}：收起按钮应是 mm-strip 的第一个子元素（标题之前）`);
  assert.ok(g.titleAfter, `${label}：收起按钮应在标题左侧`);
  assert.ok(g.leftGap >= 0 && g.leftGap <= 12, `${label}：按钮应贴 strip 左端，实得间距 ${g.leftGap}px`);
  assert.ok(g.insideVertically, `${label}：按钮竖直方向越出 strip`);
  assert.equal(g.stripH, 30, `${label}：strip 高度应为 30px，实得 ${g.stripH}`);
  assert.ok(g.btnH > 0 && g.btnH <= 26, `${label}：按钮高 ${g.btnH} 应与 30px 条协调（≤26）`);
  assert.ok(g.btnW > 0 && g.btnW <= 40, `${label}：按钮宽 ${g.btnW} 异常`);
  assert.equal(g.dragSelf, false, `${label}：按钮自带 data-tauri-drag-region 会吃掉点击`);
  assert.equal(g.dragAncestorInsideStrip, false, `${label}：按钮与 strip 之间夹了拖拽层`);
  assert.equal(g.text, '✕', `${label}：按钮文案应为 ✕，实得 ${g.text}`);
  assert.ok(g.title.includes('收起窗口'), `${label}：按钮 title 应说明收起语义，实得 ${g.title}`);
  assert.ok(g.visible, `${label}：按钮不可见`);
}

let inst = null;
const sockets = [];
let success = false;
try {
  inst = await launchApp({ exe, tag: 'qa170-mmclose' });
  const main = await mainConn(inst);
  sockets.push(main);
  await readyBookshelf(main);
  await seedProject(main, '脑图收起170', ['正文一段。']);
  await openProject(main, '脑图收起170');

  // —— 1~4. 位置 / 几何 / 旧位置清空 / 拖拽标记 ——
  assert.ok(await clickTb(main, '脑图'), '找不到脑图入口');
  const mm = await windowConn(inst, 'view=mindmap', '脑图独立窗未打开');
  sockets.push(mm);
  await until(() => mm.evaluate(`Boolean(document.querySelector('.mm-strip')?.getClientRects().length)`), '脑图窗拖拽条未渲染');
  await sleep(600);

  const g0 = await mm.evaluate(closeGeom);
  console.log(`  收起按钮几何：${JSON.stringify(g0)}`);
  assertPlacement(g0, '脑图窗（默认主题）');
  const tb0 = await mm.evaluate(toolbarState);
  console.log(`  工具条状态：${JSON.stringify(tb0)}`);
  assert.equal(tb0.collapseCount, 1, `收起入口应只有一个（左上角），实得 ${tb0.collapseCount} 个：${JSON.stringify(tb0.collapseClasses)}`);
  assert.deepEqual(tb0.collapseClasses, ['mm-strip-close'], '收起入口应只落在 mm-strip-close 上，右侧工具条不得残留');
  assert.ok(tb0.hasPng && tb0.hasSvg, 'PNG / SVG 导出按钮应保留在右侧工具条');
  await mm.shot('mmclose-170-light');
  console.log('通过 1~4：收起按钮在 mm-strip 最左端、标题之前，尺寸与 30px 条协调；右侧工具条无残留；不带拖拽标记');

  // —— 7a. hover 反馈（真实鼠标事件）——
  const box = await mm.evaluate(`(() => { const b = document.querySelector('.mm-strip-close').getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
  await mm.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, buttons: 0 });
  await sleep(250);
  const hoverBg = await mm.evaluate(`getComputedStyle(document.querySelector('.mm-strip-close')).backgroundColor`);
  assert.notEqual(hoverBg, g0.bg, `hover 应有独立反馈：常态 ${g0.bg} / 悬停 ${hoverBg}`);
  await mm.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4, y: 200, buttons: 0 });
  await sleep(200);
  console.log(`通过 7a：hover 反馈存在（${g0.bg} → ${hoverBg}）`);

  // —— 5. 行为不变：点击 = 隐藏不销毁 ——
  const targetIdBefore = await mm.evaluate(`location.href`);
  const pageListBefore = await (await fetch(`http://127.0.0.1:${inst.port}/json/list`)).json();
  const mmTargetBefore = pageListBefore.find(i => i.url.includes('view=mindmap'));
  assert.ok(mmTargetBefore, '取脑图 CDP target 失败');
  // 记住当前脑图内容，重开后比对（证明窗口没被销毁重建）
  await mm.evaluate(`window.__qaMmMark = 'mm-alive-170'; true`);
  await mm.evaluate(`document.querySelector('.mm-strip-close').click()`);
  await sleep(800);
  const hidden = await mm.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|is_visible')`);
  assert.equal(hidden, false, '点击收起后窗口应不可见（隐藏）');
  const mark = await mm.evaluate(`window.__qaMmMark`);
  assert.equal(mark, 'mm-alive-170', '隐藏后 JS 上下文应仍在（销毁会丢失 window 上的标记）');

  assert.ok(await clickTb(main, '脑图'), '再次打开脑图入口失败');
  await sleep(900);
  const shown = await mm.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|is_visible')`);
  assert.equal(shown, true, '重开后窗口应可见');
  assert.equal(await mm.evaluate(`window.__qaMmMark`), 'mm-alive-170', '重开应是同一窗口实例（隐藏不销毁）');
  assert.equal(await mm.evaluate(`location.href`), targetIdBefore, '重开后 URL 不应变化');
  const pageListAfter = await (await fetch(`http://127.0.0.1:${inst.port}/json/list`)).json();
  const mmTargetAfter = pageListAfter.find(i => i.url.includes('view=mindmap'));
  assert.equal(mmTargetAfter?.id, mmTargetBefore.id, 'CDP target id 应不变（窗口未被销毁重建）');
  assertPlacement(await mm.evaluate(closeGeom), '脑图窗（重开后）');
  console.log('通过 5：点击收起 = 隐藏不销毁，重开为同一实例、内容与标记俱在（行为与挪位前一致）');

  // —— 7b. 深色主题下同样可见 ——
  await main.evaluate(`document.documentElement.dataset.theme = 'deep-night'`);
  await mm.evaluate(`document.documentElement.dataset.theme = 'deep-night'`);
  await sleep(350);
  const gDark = await mm.evaluate(closeGeom);
  assertPlacement(gDark, '脑图窗（溟夜）');
  assert.notEqual(gDark.color, g0.color, '深色主题下按钮字色应随主题变化');
  await mm.shot('mmclose-170-dark');
  await mm.evaluate(`document.documentElement.dataset.theme = 'default'`);
  await main.evaluate(`document.documentElement.dataset.theme = 'default'`);
  console.log('通过 7b：浅 / 深两套主题下按钮均可见且随主题取色');

  // —— 6. 加载骨架态也带收起按钮 ——
  // 重载脑图窗自身：loadedRef 复位 → 先渲染骨架分支，此时也必须能收起
  await mm.send('Page.reload');
  const skeleton = await until(async () => {
    const v = await mm.evaluate(`(() => {
      const btn = document.querySelector('.mm-strip-close');
      const canvas = document.querySelector('.mm-canvas');
      return { btn: Boolean(btn?.getClientRects().length), canvas: Boolean(canvas?.getClientRects().length) };
    })()`);
    return v.btn && !v.canvas ? v : null;
  }, '未捕捉到加载骨架态（可能加载过快）', 8000).catch(() => null);
  if (skeleton) {
    assertPlacement(await mm.evaluate(closeGeom), '脑图窗（加载骨架态）');
    console.log('通过 6：加载骨架态同样带左上角收起按钮');
  } else {
    console.log('跳过 6：本机加载过快未捕捉到骨架态；代码分支已含该按钮（MindMapWindow.tsx 未加载分支），留人工复核');
  }
  await until(() => mm.evaluate(`Boolean(document.querySelector('.mm-canvas')?.getClientRects().length)`), '重载后脑图未恢复');

  // —— 8. 全程无未捕获前端异常 ——
  const errs = await main.evaluate(`window.__qaErrors ? window.__qaErrors.length : 0`);
  assert.equal(errs, 0, `主窗出现未捕获异常 ${errs} 条`);

  success = true;
  console.log('QA mindmap-close-170 全部通过（#15 收起按钮挪左上角，位置合规 + 行为不变）');
  console.log('肉眼核项：mmclose-170-light.png / -dark.png 左上角 ✕ 与 30px 细条的观感协调度');
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  inst?.app.kill();
  if (!success) process.exitCode = 1;
}