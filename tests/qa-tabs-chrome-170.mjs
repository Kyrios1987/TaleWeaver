// QA 1.7.0 #13 Chrome 式标签栏实机核验（CDP，双隔离铁律）。
//
// 验证项（对照 tests/hometab-mock-160.html「方案 B」定稿）：
//   1. 全部标签 Chrome 造型：根 margin-left:-7px 叠压（首个 0）、根无背景/圆角/顶线；
//      形状底 ::after 挂 SVG mask-box-image；选中 ::before border-image 描边 opacity 1、
//      未选中 opacity 0；.tab-inner 内容层 z-index 2；标签 z-index 远小于描边覆盖层。
//   2. 选中态底色 = --bg-editor；hover 底 = --bg-hover（真实鼠标移入取证）。
//   3. 主页标签素色（非 accent 粉块）+ 地球图标 svg.tab-icon；作品标签书本图标。
//   4. 1px 竖分隔线：普通标签 .tab-inner 有 linear-gradient 左缘线；
//      首个 / 选中 / hover 及其右邻背景 none。
//   5. tab-bar 无 border-bottom；tab-drag 拖窗区 + 三键保留（140 脚本已覆盖，此处只查存在）。
//   6. 未保存圆点（dirty→红）/ 关闭按钮 / HTML5 拖拽排序不回归（140 脚本主验，此处冒烟）。
//   7. 主页不可拖（无 draggable）不可关（无 .tab-close）；作品标签 data-tauri-drag-region=false。
//   8. 深色主题下选中描边换浅色系 SVG（--tab-stroke 值不同）+ 截图肉眼核。
//   2b/6b/7. **#13 方案 B（用户 2026-12-09 22:37 拍板）**：工具条底色 = --bg-editor，
//      与选中标签底 / 编辑区底同色且上下相接；浅色、深色（溟夜）、**十套逐套**都断言 + 出图。
//
// 用法：node tests/qa-tabs-chrome-170.mjs [exe路径]（默认 target/release 构建）
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject,
  artifactsDir, until, sleep, buildExe, pickThemeViaBackground,
  LIGHT_THEME_IDS, DARK_THEME_IDS, ALL_THEME_IDS, THEME_NAMES,
} from './qa-160-lib.mjs';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';

const exe = process.argv[2]
  ? resolve(process.argv[2])
  : buildExe;

/** 真实鼠标事件（hover 取证用） */
async function mouse(conn, type, x, y) {
  await conn.send('Input.dispatchMouseEvent', {
    type, x: Math.round(x), y: Math.round(y), button: 'left',
    buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
  });
}

/** 全标签造型体检 */
const auditScript = `(() => {
  const bar = document.querySelector('.tab-bar');
  const strip = document.querySelector('.tab-strip');
  if (!bar || !strip) return null;
  const tabs = [...strip.querySelectorAll('.tab-item')].map(t => {
    const s = getComputedStyle(t);
    const after = getComputedStyle(t, '::after');
    const before = getComputedStyle(t, '::before');
    const inner = t.querySelector('.tab-inner');
    const is = inner ? getComputedStyle(inner) : null;
    const r = t.getBoundingClientRect();
    return {
      home: t.classList.contains('tab-home'),
      active: t.classList.contains('active'),
      tag: t.tagName,
      draggable: t.getAttribute('draggable'),
      dragRegion: t.getAttribute('data-tauri-drag-region'),
      marginLeft: s.marginLeft,
      rootBg: s.backgroundColor,
      rootRadius: s.borderTopLeftRadius,
      rootShadow: s.boxShadow,
      zIndex: s.zIndex,
      afterMask: after.webkitMaskBoxImage || after.getPropertyValue('-webkit-mask-box-image'),
      afterBg: after.backgroundColor,
      beforeImage: before.borderImageSource,
      beforeOpacity: before.opacity,
      innerZ: is?.zIndex,
      innerBgImage: is?.backgroundImage,
      hasIcon: Boolean(t.querySelector('svg.tab-icon')),
      hasClose: Boolean(t.querySelector('.tab-close')),
      hasDot: Boolean(t.querySelector('.tab-dot')),
      text: (t.textContent || '').trim(),
      x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width,
    };
  });
  return {
    barBorderBottom: getComputedStyle(bar).borderBottomWidth,
    stripGap: getComputedStyle(strip).gap,
    stripPadLeft: getComputedStyle(strip).paddingLeft,
    drag: Boolean(bar.querySelector('.tab-drag[data-tauri-drag-region]')),
    controls: bar.querySelectorAll('.win-controls .win-btn').length,
    editorBg: getComputedStyle(document.documentElement).getPropertyValue('--bg-editor').trim(),
    hoverBg: getComputedStyle(document.documentElement).getPropertyValue('--bg-hover').trim(),
    accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
    tabStroke: getComputedStyle(document.documentElement).getPropertyValue('--tab-stroke').trim(),
    theme: document.documentElement.dataset.theme,
    tabs,
  };
})()`;

/**
 * 工具条 / 编辑区衔接取证（#13 方案 B，用户 2026-12-09 22:37 拍板）。
 *
 * 只取**当前可见**的 writer（隐藏的 writer 背景 computed 仍可读但矩形为 0，
 * 拿它比矩形会得出假结论）。主页选中时没有可见 writer，工具条也不存在，跳过。
 */
const seamScript = `(() => {
  const vis = el => Boolean(el) && el.getClientRects().length > 0;
  const w = [...document.querySelectorAll('.writer')].find(vis);
  const tb = w ? w.querySelector('.top-toolbar') : null;
  if (!vis(tb)) return null;
  const ed = [...w.querySelectorAll('.editor-content')].find(vis) ?? null;
  // 工具条正下方紧贴的那一块（可能还有章节条 / 标题行，不一定就是 .editor-content）
  const area = [...w.querySelectorAll('.editor-area')].find(vis) ?? null;
  const activeTab = document.querySelector('.tab-strip .tab-item.active');
  const cs = getComputedStyle(document.documentElement);
  const r = el => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right }; };
  return {
    theme: document.documentElement.dataset.theme,
    toolbarBg: getComputedStyle(tb).backgroundColor,
    editorBg: ed ? getComputedStyle(ed).backgroundColor : null,
    tabActiveBg: activeTab ? getComputedStyle(activeTab, '::after').backgroundColor : null,
    bgEditor: cs.getPropertyValue('--bg-editor').trim(),
    bgCard: cs.getPropertyValue('--bg-card').trim(),
    toolbarRect: r(tb),
    editorRect: ed ? r(ed) : null,
    areaBg: area ? getComputedStyle(area).backgroundColor : null,
    areaRect: area ? r(area) : null,
    tabRect: activeTab ? r(activeTab) : null,
  };
})()`;

/** hex → rgb() 字符串（computed 背景是 rgb 形式） */
function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

function assertChromeShape(a, label) {
  assert.ok(a, `${label} 标签栏不存在`);
  assert.equal(parseFloat(a.barBorderBottom), 0, `${label} tab-bar 不应有底边线：${a.barBorderBottom}`);
  assert.equal(parseFloat(a.stripGap), 0, `${label} tab-strip gap 应 0：${a.stripGap}`);
  assert.ok(a.drag && a.controls === 3, `${label} 拖窗区/三键缺失`);
  assert.ok(a.tabs.length >= 1, `${label} 无标签`);
  a.tabs.forEach((t, i) => {
    const at = `${label} 标签[${i}]${t.home ? '(主页)' : ''}`;
    assert.ok(t.afterMask && t.afterMask.includes('svg'), `${at} ::after 缺 SVG mask：${t.afterMask}`);
    assert.ok(t.beforeImage && t.beforeImage.includes('svg'), `${at} ::before 缺 border-image SVG`);
    assert.equal(t.beforeOpacity, t.active ? '1' : '0', `${at} 描边透明度错：${t.beforeOpacity} active=${t.active}`);
    assert.equal(t.innerZ, '2', `${at} .tab-inner z-index 应 2：${t.innerZ}`);
    assert.equal(t.rootBg, 'rgba(0, 0, 0, 0)', `${at} 根不应自带背景：${t.rootBg}`);
    assert.equal(parseFloat(t.rootRadius), 0, `${at} 根不应自带圆角：${t.rootRadius}`);
    assert.equal(t.rootShadow, 'none', `${at} 根不应有 box-shadow（旧粉色顶线残留）：${t.rootShadow}`);
    const z = t.zIndex === 'auto' ? 0 : parseInt(t.zIndex, 10);
    assert.ok(z < 2147483000, `${at} z-index 超过描边覆盖层：${t.zIndex}`);
    assert.equal(parseFloat(t.marginLeft), i === 0 ? 0 : -7 * (parseFloat(a.stripPadLeft) >= 0 ? 1 : 1),
      `${at} 叠压 margin 错：${t.marginLeft}（首个应 0，其余 -7px；DPI 下可能缩放）`);
    assert.ok(t.hasIcon, `${at} 缺 svg.tab-icon 图标`);
    if (t.active) {
      assert.equal(t.afterBg, hexToRgb(a.editorBg), `${at} 选中底应 --bg-editor：${t.afterBg} vs ${a.editorBg}`);
    }
    if (t.home) {
      assert.equal(t.tag, 'BUTTON', `${at} 主页应 BUTTON`);
      assert.equal(t.draggable, null, `${at} 主页不可拖`);
      assert.equal(t.hasClose, false, `${at} 主页不可关`);
      assert.notEqual(t.afterBg, hexToRgb(a.accent), `${at} 主页不应是实心粉块（#4 已被 #13 取代）`);
      assert.ok(t.text.includes('主页'), `${at} 主页文案缺失`);
    } else {
      assert.equal(t.dragRegion, 'false', `${at} 作品标签应排除拖窗区`);
      assert.ok(t.hasClose && t.hasDot, `${at} 作品标签缺关闭/状态圆点`);
    }
  });
  // 竖分隔线：首个/选中/选中右邻 none；其余普通标签有 gradient
  a.tabs.forEach((t, i) => {
    const prev = a.tabs[i - 1];
    const hidden = i === 0 || t.active || (prev && prev.active);
    if (hidden) {
      assert.equal(t.innerBgImage, 'none', `${label} 标签[${i}] 分隔线应隐藏：${t.innerBgImage}`);
    } else {
      assert.ok(t.innerBgImage.includes('linear-gradient'), `${label} 标签[${i}] 应有竖分隔线：${t.innerBgImage}`);
    }
  });
}

/**
 * 断言「工具条底色 = --bg-editor」，并核选中标签底与编辑区底同色、上下相接。
 *
 * @param {object|null} s seamScript 结果（null = 当前没有可见工具条）
 * @param {string} label 场景名
 * @param {boolean} required 是否必须存在工具条
 */
function assertSeam(s, label, required = true) {
  if (!s) {
    assert.ok(!required, `${label} 未取到可见工具条（应有作品标签选中）`);
    return;
  }
  const want = hexToRgb(s.bgEditor);
  assert.equal(s.toolbarBg, want,
    `${label}（${s.theme}）工具条底色应 = --bg-editor ${s.bgEditor}，实得 ${s.toolbarBg}（--bg-card 是 ${s.bgCard}）`);
  if (s.tabActiveBg && s.tabActiveBg !== 'rgba(0, 0, 0, 0)') {
    assert.equal(s.tabActiveBg, want, `${label}（${s.theme}）选中标签底应与工具条同色：${s.tabActiveBg}`);
  }
  if (s.editorBg) {
    assert.equal(s.editorBg, want, `${label}（${s.theme}）编辑区底色应 = --bg-editor：${s.editorBg}`);
  }
  // 「相接」要对的是工具条正下方那一块（.editor-area，其底同样是 --paper = --bg-editor）。
  // .editor-content 上面还压着章节标题行，直接拿它比会得出假红。
  if (s.areaBg) {
    assert.equal(s.areaBg, want, `${label}（${s.theme}）工具条下方编辑容器底应 = --bg-editor：${s.areaBg}`);
    assert.ok(Math.abs(s.areaRect.top - s.toolbarRect.bottom) <= 1.5,
      `${label}（${s.theme}）工具条与下方编辑容器应上下相接：工具条底 ${s.toolbarRect.bottom} vs 容器顶 ${s.areaRect.top}`);
  }
  if (s.tabRect) {
    assert.ok(Math.abs(s.tabRect.bottom - s.toolbarRect.top) <= 1.5,
      `${label}（${s.theme}）标签栏与工具条应上下相接：标签底 ${s.tabRect.bottom} vs 工具条顶 ${s.toolbarRect.top}`);
  }
}

let inst = null;
const sockets = [];
let success = false;
try {
  inst = await launchApp({ exe, tag: 'qa170-tabs' });
  const main = await mainConn(inst);
  sockets.push(main);
  await readyBookshelf(main);

  // —— 1. 只有主页标签时的造型 ——
  const homeOnly = await main.evaluate(auditScript);
  assertChromeShape(homeOnly, '浅色/仅主页');
  assert.equal(homeOnly.tabs.length, 1);
  assert.ok(homeOnly.tabs[0].active, '仅主页时主页应选中');
  console.log('通过：主页标签素色 Chrome 造型 + 地球图标，无粉块残留');

  // —— 2. 两个作品标签：叠压 / 分隔线 / 选中底 / 描边 ——
  await seedProject(main, '标签核验甲');
  await seedProject(main, '标签核验乙');
  await openProject(main, '标签核验甲');
  await main.evaluate(`document.querySelector('.tab-home').click()`);
  await sleep(300);
  await openProject(main, '标签核验乙');
  await until(() => main.evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '两个作品标签未就位');
  const two = await main.evaluate(auditScript);
  assertChromeShape(two, '浅色/三标签');
  assert.equal(two.tabs.length, 3);
  // DPI 1.25 下 -7px 会报 -5.6px：断言比例而非等值
  const m1 = parseFloat(two.tabs[1].marginLeft);
  assert.ok(m1 < 0 && m1 >= -8, `叠压 margin 异常：${two.tabs[1].marginLeft}`);
  console.log(`通过：三标签叠压（margin=${two.tabs[1].marginLeft}）、竖分隔线随选中隐藏、选中底=--bg-editor、描边 opacity 切换`);
  await main.shot('tabs-chrome-170-light');

  // —— 2b. #13 方案 B：工具条底色 = --bg-editor，与选中标签 / 编辑区连成一片 ——
  const seamLight = await main.evaluate(seamScript);
  assertSeam(seamLight, '浅色/三标签');
  console.log(`通过 2b：工具条底色 = --bg-editor（${seamLight.bgEditor}），与选中标签底、编辑区底同色且上下相接`);

  // —— 3. hover 取证：真实鼠标移到未选中标签 ——
  // 标签叠压 -7px，命中区可能落在邻标签的形状里；且 CSS :hover 生效有帧延迟。
  // 因此移出→移入后**轮询等 hover 底真的出现**，而不是固定 sleep 后一锤定音（会偶发假红）。
  const inactive = two.tabs.find(t => !t.home && !t.active);
  await mouse(main, 'mouseMoved', inactive.x - 300, inactive.y + 200);
  await sleep(200);
  await mouse(main, 'mouseMoved', inactive.x, inactive.y);
  const hovered = await until(async () => {
    const a = await main.evaluate(auditScript);
    const t = a.tabs.find(x => !x.home && !x.active);
    return t && t.afterBg === hexToRgb(a.hoverBg) ? a : null;
  }, 'hover 底未变为 --bg-hover（真实鼠标移入后 8s 内未生效）', 8000);
  const hv = hovered.tabs.find(t => !t.home && !t.active);
  assert.equal(hv.afterBg, hexToRgb(hovered.hoverBg), `hover 底应 --bg-hover：${hv.afterBg} vs ${hovered.hoverBg}`);
  assert.equal(hv.innerBgImage, 'none', 'hover 标签自身分隔线应隐藏');
  const hvIdx = hovered.tabs.indexOf(hv);
  const right = hovered.tabs[hvIdx + 1];
  if (right) assert.equal(right.innerBgImage, 'none', 'hover 右邻分隔线应隐藏');
  console.log('通过：hover 底 = --bg-hover，自身与右邻分隔线隐藏');
  await mouse(main, 'mouseMoved', inactive.x - 300, inactive.y + 200);
  await sleep(150);

  // —— 4. 切主页：主页选中底也是 --bg-editor（素色语义） ——
  await main.evaluate(`document.querySelector('.tab-home').click()`);
  await sleep(250);
  const homeActive = await main.evaluate(auditScript);
  assertChromeShape(homeActive, '浅色/主页选中');
  console.log('通过：主页选中态同 Chrome 素色造型（底=编辑区色，非粉块）');

  // —— 5. 未保存圆点冒烟：打字 → dirty 红点 ——
  await main.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].find(t => t.textContent.includes('标签核验甲')).click()`);
  await until(() => main.evaluate(`[...document.querySelectorAll('.editor-content .ProseMirror')].some(e => e.getClientRects().length > 0)`), '编辑器未出现');
  await main.evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus();
    const sel = window.getSelection(); const r = document.createRange();
    r.selectNodeContents(ed); r.collapse(false); sel.removeAllRanges(); sel.addRange(r);
  })()`);
  await main.send('Input.insertText', { text: '圆点冒烟正文' });
  await until(() => main.evaluate(`Boolean(document.querySelector('.tab-item.active .tab-dot.dirty'))`), '打字后未出红点');
  console.log('通过：未保存红点在新结构下正常');

  // —— 6. 深色主题：描边 SVG 换浅色版 + 造型不回归 ——
  await main.evaluate(`(() => {
    const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
    [...(w ?? document).querySelectorAll('button.tb')].find(x => (x.title || '').startsWith('背景')).click();
  })()`);
  // 1.7.0 #14：改走十套主题下拉，深色取样用「溟夜」（旧 dark 的迁移目标）
  await until(() => main.evaluate(`!!document.querySelector('.tw-bg-theme-select')`), '背景面板未打开');
  await main.evaluate(`(() => {
    const el = document.querySelector('.tw-bg-theme-select');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, 'deep-night');
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(() => main.evaluate(`document.documentElement.dataset.theme === 'deep-night'`), '未切到溟夜');
  await main.evaluate(`[...document.querySelectorAll('.tw-icon-btn')].find(b => b.title === '关闭')?.click()`);
  await sleep(300);
  const dark = await main.evaluate(auditScript);
  assertChromeShape(dark, '深色/三标签');
  assert.notEqual(dark.tabStroke, two.tabStroke, '深色 --tab-stroke 应与浅色不同（换浅色系 SVG）');
  // 溟夜的 text-primary = #e8edf5，描边 fill 取该套自己的浅色值（1.7.0 #14 逐套定义）
  assert.ok(dark.tabStroke.includes('e8edf5'), `溟夜描边 fill 应为该套浅色值 e8edf5：${dark.tabStroke.slice(0, 200)}`);
  await main.shot('tabs-chrome-170-dark');
  console.log('通过：深色下标签造型不回归，描边换浅色低透明 SVG');
  const seamDark = await main.evaluate(seamScript);
  assertSeam(seamDark, '深色/溟夜');
  console.log(`通过 6b：深色（溟夜）工具条底色同样 = --bg-editor（${seamDark.bgEditor}），无缝衔接`);

  // —— 7. 十套主题逐套目检：工具条 / 选中标签 / 编辑区三者同色（#14 × #13 交叉）——
  // 走真实入口（顶栏「背景」下拉），每套都断言 + 出图，供人工逐套核观感。
  const seamRows = [];
  for (const themeId of ALL_THEME_IDS) {
    await pickThemeViaBackground(main, themeId);
    const s = await main.evaluate(seamScript);
    assertSeam(s, `主题「${THEME_NAMES[themeId]}」`);
    seamRows.push({ themeId, name: THEME_NAMES[themeId], bgEditor: s.bgEditor, toolbarBg: s.toolbarBg, editorBg: s.editorBg });
    await main.shot(`tabs-seam-170-theme-${themeId}`);
    console.log(`  主题「${THEME_NAMES[themeId]}」(${themeId})：工具条 ${s.toolbarBg} = 编辑区 ${s.editorBg} = --bg-editor ${s.bgEditor}`);
  }
  assert.equal(seamRows.length, 10, '应逐套核满十套主题');
  const lightRows = seamRows.filter(r => LIGHT_THEME_IDS.includes(r.themeId));
  const darkRows = seamRows.filter(r => DARK_THEME_IDS.includes(r.themeId));
  assert.equal(lightRows.length, 6, '浅色应 6 套');
  assert.equal(darkRows.length, 4, '深色应 4 套（同样处理，不做例外）');
  writeFileSync(join(artifactsDir, 'tabs-seam-170-themes.json'), JSON.stringify(seamRows, null, 2), 'utf8');
  console.log('通过 7：十套主题（浅 6 深 4）工具条底色逐套 = --bg-editor，与选中标签 / 编辑区无缝；截图 tabs-seam-170-theme-*.png');

  success = true;
  console.log('QA tabs-chrome-170 全部通过');
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  inst?.app.kill();
}
process.exit(success ? 0 : 1);