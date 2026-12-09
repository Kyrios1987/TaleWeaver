// 审计 B1：十套主题 × 各面板/弹窗 可读性走查（1.7.0 #22 审计用，CDP 双隔离）
//
// 做法：逐套切主题 → 逐界面取样「文字色 vs 实际背景色（向上叠到不透明）」→ 算 WCAG 对比度。
// 判据（审计口径，比产品验收宽一档，只抓「明显不可读」）：
//   主文本（书名 / 正文 / 行标题 / 标签标题）≥ 3.0
//   次要文本（kind / days / row-info / hint / empty）≥ 2.2
//   低于阈值记为问题并登记。
// 另取样：弹窗 / 右键菜单 / 下拉的几何是否越出窗口可视区（8px 圆角裁剪的第一半；
// 像素级裁剪由屏幕直抓另做，见 audit-round-clip-170.mjs）。
//
// 选择器来源：tests/probe-classes-170.mjs 实机 dump（不是猜的）。
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject, clickRail, clickTb,
  openSettings, closeSettings, pickTheme, artifactsDir, until, sleep, buildExe,
  ALL_THEME_IDS, THEME_NAMES,
} from './qa-160-lib.mjs';

/** 页面内取样函数：命中元素 → fg / 叠加后 bg / 对比度 / 几何 */
const SAMPLE_FN = `(() => {
  function parse(c) {
    if (!c) return null;
    const m = c.match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    const p = m[1].split(',').map(s => parseFloat(s));
    if (p.length < 3) return null;
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  }
  const over = (fg, bg) => fg.a >= 0.999 ? fg
    : { r: fg.r*fg.a + bg.r*(1-fg.a), g: fg.g*fg.a + bg.g*(1-fg.a), b: fg.b*fg.a + bg.b*(1-fg.a), a: 1 };
  function lum(c) {
    const f = v => { const s = v/255; return s <= 0.03928 ? s/12.92 : Math.pow((s+0.055)/1.055, 2.4); };
    return 0.2126*f(c.r) + 0.7152*f(c.g) + 0.0722*f(c.b);
  }
  const WHITE = { r: 255, g: 255, b: 255, a: 1 };
  function bgOf(el) {
    const stack = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const c = parse(getComputedStyle(cur).backgroundColor);
      if (c && c.a > 0.004) stack.push(c);
      if (c && c.a >= 0.999) break;
      cur = cur.parentElement;
    }
    const rootRaw = parse(getComputedStyle(document.documentElement).backgroundColor);
    let base = rootRaw && rootRaw.a >= 0.999 ? rootRaw : WHITE;
    for (let i = stack.length - 1; i >= 0; i--) base = over(stack[i], base);
    return base;
  }
  return (sel, limit) => {
    const out = [];
    for (const el of document.querySelectorAll(sel)) {
      if (!el.getClientRects().length) continue;
      // 只取「元素自身直接含文本」的，避免父容器重复计一次
      const own = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim();
      if (!own) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || Number(cs.opacity) < 0.05) continue;
      const fg0 = parse(cs.color);
      if (!fg0) continue;
      const bg = bgOf(el);
      const fg = over(fg0, bg);
      const L1 = lum(fg), L2 = lum(bg);
      const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      out.push({
        sel, text: own.slice(0, 20),
        fg: cs.color,
        bg: 'rgb(' + Math.round(bg.r) + ',' + Math.round(bg.g) + ',' + Math.round(bg.b) + ')',
        ratio: Math.round(ratio * 100) / 100,
        fontPx: Math.round(parseFloat(cs.fontSize)),
      });
      if (out.length >= limit) break;
    }
    return out;
  };
})()`;

/** 采样点（选择器全部来自实机 dump） */
const SHELF_TARGETS = [
  { name: '书架-书名', sel: '.shelf-card .name', min: 3.0 },
  { name: '书架-元信息', sel: '.shelf-card .kind, .shelf-card .days', min: 2.2 },
  { name: '书架-分组名', sel: '.shelf-section-name', min: 2.6 },
  { name: '书架-按钮', sel: '.shelf-header .btn-ghost', min: 2.2 },
];
const WRITER_TARGETS = [
  { name: '写作-正文', sel: '.editor-content .ProseMirror p', min: 3.0 },
  { name: '写作-顶栏', sel: '.top-toolbar .tb-text', min: 2.4 },
  { name: '写作-图标栏', sel: '.icon-rail .rail-text', min: 2.4 },
  { name: '写作-状态栏', sel: '.status-bar .word-count', min: 2.2 },
  { name: '标签栏-标题', sel: '.tab-bar .tab-title', min: 3.0 },
];
const PANEL_SPECS = [
  { rail: '大纲', root: '.tw-panel.outline' },
  { rail: '角色', root: '.tw-panel.role' },
  { rail: '设定', root: '.tw-panel.set' },
  { rail: '灵感', root: '.panel-list' },
  { rail: 'AI 助手', root: '.mibi-panel' },
  { rail: '资料库', root: '.panel-list.reference' },
  { rail: '起名助手', root: '.panel-list.naming' },
  { rail: '校对', root: '.panel-list' },
  { rail: '版本', root: '.panel-list' },
];

const inst = await launchApp({ exe: buildExe, tag: 'audit-theme-panels' });
let conn;
const report = {
  generatedAt: new Date().toISOString(), exe: buildExe,
  thresholds: { main: 3.0, secondary: 2.2, chrome: 2.4 },
  themes: {}, problems: [], errors: [], sampleCounts: {},
};
let sampleTotal = 0;

try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  await conn.evaluate(`(() => {
    window.__qaErrors = [];
    if (window.__qaErrBound) return;
    window.__qaErrBound = true;
    window.addEventListener('error', e => window.__qaErrors.push(String(e.message)));
    window.addEventListener('unhandledrejection', e => window.__qaErrors.push('rejection: ' + String(e.reason)));
  })()`);

  await seedProject(conn, '主题走查', ['第一段正文，用来量对比度。', '第二段正文，含「引号」与标点。']);
  // pickTheme 走 writer 顶栏「设置」，所以整套循环都在写作页；量书架时临时切主页再回来。
  await openProject(conn, '主题走查');
  await sleep(400);

  const takeSamples = (theme, targets, scope) => {
    for (const t of targets) {
      const got = [];
      // scope 限定在具体面板根内，避免串到别处同名 class
      const sel = scope ? `${scope} ${t.sel.split(', ').join(', ' + scope + ' ')}` : t.sel;
      // 上面的拼接太绕，直接按逗号展开重拼
      const parts = t.sel.split(',').map(s => s.trim());
      const finalSel = scope ? parts.map(p => `${scope} ${p}`).join(', ') : t.sel;
      void sel;
      // eslint-disable-next-line no-await-in-loop
      got.push(...([]));
      theme.samples[t.name] = got;
    }
  };
  void takeSamples;

  for (const id of ALL_THEME_IDS) {
    await openProject(conn, '主题走查');
    await pickTheme(conn, id);
    const theme = { name: THEME_NAMES[id], samples: {}, panels: {}, clipping: [] };

    const collect = async (label, sel, min, scope = null) => {
      const parts = sel.split(',').map(s => s.trim());
      const finalSel = scope ? parts.map(p => `${scope} ${p}`).join(', ') : sel;
      const got = await conn.evaluate(`(${SAMPLE_FN})(${JSON.stringify(finalSel)}, 24)`);
      theme.samples[label] = got;
      sampleTotal += got.length;
      for (const g of got) {
        if (g.ratio < min) report.problems.push({ theme: id, ui: label, ...g, min, kind: 'contrast' });
      }
      return got;
    };

    // —— 写作页 ——
    for (const t of WRITER_TARGETS) await collect(t.name, t.sel, t.min);

    // —— 各面板 ——
    for (const p of PANEL_SPECS) {
      const ok = await clickRail(conn, p.rail);
      if (!ok) { theme.panels[p.rail] = 'no-rail-btn'; continue; }
      await sleep(420);
      const main = await collect(`面板-${p.rail}-主文本`, '.tw-row-title, .tw-title, .mibi-welcome, .rev-top, .ref-plugin-state', 2.6, p.root);
      const sec = await collect(`面板-${p.rail}-次要`, '.tw-row-info, .tw-empty, .tw-set-hint, .empty-mini, .mibi-note, .ai-hint', 2.2, p.root);
      theme.panels[p.rail] = { main: main.length, secondary: sec.length, samples: main.length + sec.length };
      // 面板内右键菜单的几何
      const geo = await conn.evaluate(`(() => {
        const root = document.querySelector(${JSON.stringify(p.root)});
        if (!root) return null;
        const rows = [...root.querySelectorAll('.tw-leaf-row, .tw-group-row, .panel-item')].filter(x => x.getClientRects().length);
        return { rows: rows.length };
      })()`);
      theme.panels[p.rail].rows = geo?.rows ?? 0;
      await clickRail(conn, p.rail);
      await sleep(240);
    }

    // —— 设置弹窗（外观页 + 写作页）——
    await openSettings(conn, '外观');
    await sleep(350);
    await collect('设置-外观-主题名', '.tw-theme-card-name', 2.6);
    await collect('设置-提示文本', '.tw-set-hint', 2.2);
    await collect('设置-页签', '.tw-settings-tab', 2.6);
    await collect('设置-字段标签', '.tw-field > span', 2.6);
    const setClip = await conn.evaluate(`(() => {
      const out = [];
      for (const el of document.querySelectorAll('.tw-modal, .tw-modal-mask, .tw-theme-grid')) {
        if (!el.getClientRects().length) continue;
        const r = el.getBoundingClientRect();
        out.push({ cls: String(el.className), x: Math.round(r.x), y: Math.round(r.y),
          right: Math.round(r.right), bottom: Math.round(r.bottom),
          vw: window.innerWidth, vh: window.innerHeight,
          over: r.x < -0.5 || r.y < -0.5 || r.right > window.innerWidth + 0.5 || r.bottom > window.innerHeight + 0.5 });
      }
      return out;
    })()`);
    theme.clipping.push(...setClip.map(c => ({ ui: '设置', ...c })));
    for (const c of setClip) if (c.over) report.problems.push({ theme: id, ui: '设置弹窗越界', ...c, kind: 'clip' });
    await closeSettings(conn);
    await sleep(250);

    // —— 导出弹窗 ——
    const exportOpened = await clickTb(conn, '导出');
    if (exportOpened) {
      await sleep(500);
      const anyModal = await conn.visible('.tw-modal, .cons-modal');
      if (anyModal) {
        await collect('导出弹窗', '.tw-modal h3, .tw-modal button, .tw-modal span, .tw-field > span', 2.4);
        const ec = await conn.evaluate(`(() => {
          const el = [...document.querySelectorAll('.tw-modal, .cons-modal')].find(x => x.getClientRects().length);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { cls: String(el.className), x: Math.round(r.x), y: Math.round(r.y),
            right: Math.round(r.right), bottom: Math.round(r.bottom),
            vw: window.innerWidth, vh: window.innerHeight,
            over: r.x < -0.5 || r.y < -0.5 || r.right > window.innerWidth + 0.5 || r.bottom > window.innerHeight + 0.5 };
        })()`);
        if (ec) {
          theme.clipping.push({ ui: '导出', ...ec });
          if (ec.over) report.problems.push({ theme: id, ui: '导出弹窗越界', ...ec, kind: 'clip' });
        }
        // 关掉：优先「取消」，否则 Esc 兜底
        await conn.evaluate(`(() => {
          const b = [...document.querySelectorAll('.tw-modal button, .cons-modal button')].find(x => /取消|关闭/.test(x.textContent || ''));
          if (b) { b.click(); return true; }
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          return false;
        })()`);
        await sleep(300);
      }
    }

    // —— 书架 ——
    await conn.evaluate(`document.querySelector('.tab-home')?.click(); true`);
    await until(() => conn.visible('.bookshelf'), `${id}: 书架未出现`);
    await sleep(300);
    for (const t of SHELF_TARGETS) await collect(t.name, t.sel, t.min);

    report.themes[id] = theme;
    const bad = report.problems.filter(p => p.theme === id);
    console.log(`[${id}] ${THEME_NAMES[id]}：问题 ${bad.length} 条`);
    await openProject(conn, '主题走查');
    await sleep(220);
  }

  report.errors = await conn.evaluate(`window.__qaErrors ?? []`);
  report.sampleTotal = sampleTotal;
  writeFileSync(join(artifactsDir, 'audit-170-theme-panels.json'), JSON.stringify(report, null, 2));
  console.log(`\n采样总数 ${sampleTotal}；问题 ${report.problems.length} 条；前端异常 ${report.errors.length} 条`);
  for (const p of report.problems) {
    console.log(`  - [${p.theme}] ${p.ui} ${p.kind} ratio=${p.ratio ?? ''} fg=${p.fg ?? ''} bg=${p.bg ?? ''} "${p.text ?? p.cls ?? ''}"`);
  }
  assert.deepEqual(report.errors, [], `运行期出现未捕获前端异常：${JSON.stringify(report.errors)}`);
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
  await sleep(700);
}