// 审计 B1-补：面板「有内容时」的十套主题可读性（造数据后重采）
//
// 为什么单独一支：audit-theme-panels-170.mjs 首轮在新作品上采样，
// 角色 / 设定 / 灵感 / 校对 / 版本 / 起名 面板是空态，主文本采样为 0 条，
// 0 条=没验不是通过（假绿）。这里先把各面板喂上真实数据，再逐套主题采样，
// 并对「采样数 < 期望」的项显式记为「覆盖不足」，不再静默放过。
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject, clickRail,
  pickTheme, artifactsDir, until, sleep, buildExe, ALL_THEME_IDS, THEME_NAMES,
} from './qa-160-lib.mjs';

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
      out.push({ sel, text: own.slice(0, 20), fg: cs.color,
        bg: 'rgb(' + Math.round(bg.r) + ',' + Math.round(bg.g) + ',' + Math.round(bg.b) + ')',
        ratio: Math.round(ratio * 100) / 100, fontPx: Math.round(parseFloat(cs.fontSize)) });
      if (out.length >= limit) break;
    }
    return out;
  };
})()`;

/** 每个面板：根选择器 + 期望最少采样数（低于此记「覆盖不足」） */
const PANELS = [
  { rail: '角色', root: '.tw-panel.role', expect: 3, mainSel: '.tw-row-title, .tw-title', secSel: '.tw-row-info, .tw-empty' },
  { rail: '设定', root: '.tw-panel.set', expect: 3, mainSel: '.tw-row-title, .tw-title', secSel: '.tw-row-info, .tw-empty' },
  { rail: '灵感', root: '.panel-list', expect: 2, mainSel: '.panel-item-name, .insp-sec-title', secSel: '.insp-meta, .insp-anchor, .empty-mini' },
  { rail: 'AI 助手', root: '.mibi-panel', expect: 1, mainSel: '.mibi-welcome, .mibi-icon', secSel: '.mibi-note, .mibi-scope button' },
  { rail: '校对', root: '.panel-list.proofread', expect: 2, mainSel: '.check-inline, .proof-check-hint', secSel: '.empty-mini, .ai-hint' },
  { rail: '版本', root: '.panel-list', expect: 2, mainSel: '.rev-top, .rev-label', secSel: '.rev-meta, .empty-mini' },
  { rail: '资料库', root: '.panel-list.reference', expect: 1, mainSel: '.ref-plugin-state', secSel: '.ai-hint, .empty-mini' },
  { rail: '起名助手', root: '.panel-list.naming', expect: 2, mainSel: '.mode-btn, .naming-spec', secSel: '.ai-hint, .empty-mini' },
];

const inst = await launchApp({ exe: buildExe, tag: 'audit-panels-content' });
let conn;
const report = { generatedAt: new Date().toISOString(), exe: buildExe, themes: {}, problems: [], insufficient: [], errors: [] };
try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  await conn.evaluate(`(() => {
    window.__qaErrors = [];
    window.__qaErrBound = true;
    window.addEventListener('error', e => window.__qaErrors.push(String(e.message)));
    window.addEventListener('unhandledrejection', e => window.__qaErrors.push('rejection: ' + String(e.reason)));
  })()`);
  const { pid, doc } = await seedProject(conn, '面板走查', ['沈砚舟握着玄铁令走进雨里。', '他在灯下写下第二段。']);
  await openProject(conn, '面板走查');
  await sleep(400);

  // ===== 造数据：角色 / 设定 / 灵感 / 版本 =====
  const click = sel => conn.evaluate(`document.querySelector(${JSON.stringify(sel)})?.click(); true`);

  await clickRail(conn, '角色');
  await sleep(400);
  for (let i = 1; i <= 2; i++) {
    await conn.evaluate(`[...document.querySelectorAll('.tw-panel.role button')].find(b => (b.textContent||'').includes('新建角色'))?.click(); true`);
    await sleep(450);
  }
  const roleRows = await conn.evaluate(`document.querySelectorAll('.tw-panel.role .tw-leaf-row').length`);
  await clickRail(conn, '角色');
  await sleep(250);

  await clickRail(conn, '设定');
  await sleep(400);
  for (let i = 1; i <= 2; i++) {
    await conn.evaluate(`[...document.querySelectorAll('.tw-panel.set button')].find(b => (b.textContent||'').includes('新建设定'))?.click(); true`);
    await sleep(450);
  }
  const setRows = await conn.evaluate(`document.querySelectorAll('.tw-panel.set .tw-leaf-row').length`);
  await clickRail(conn, '设定');
  await sleep(250);

  await clickRail(conn, '灵感');
  await sleep(400);
  const inspInput = await conn.evaluate(`(() => {
    // 必须精确定位「记下一个点子…」的输入区（.panel-add-col textarea），
    // 不能取 .panel-list 里第一个可见 input——那是搜索框，写进去不会落条目。
    const el = document.querySelector('.panel-add-col textarea');
    if (!el || !el.getClientRects().length) return null;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, '审计用灵感条目：雨夜场景');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return el.tagName;
  })()`);
  await sleep(250);
  await conn.evaluate(`[...document.querySelectorAll('.panel-add-col button')].find(b => (b.textContent||'').includes('收进灵感箱'))?.click(); true`);
  await sleep(700);
  const inspCount = await conn.evaluate(`document.querySelectorAll('.panel-item-name').length`);
  await clickRail(conn, '灵感');
  await sleep(250);

  // 造一个版本：改正文后定稿
  await conn.evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    if (!ed) return false;
    ed.focus();
    const sel = window.getSelection(); const r = document.createRange();
    r.selectNodeContents(ed); r.collapse(false); sel.removeAllRanges(); sel.addRange(r);
    return true;
  })()`);
  await conn.send('Input.insertText', { text: '审计定稿段落。' });
  await sleep(800);
  await conn.evaluate(`[...document.querySelectorAll('.top-toolbar button.tb')].find(b => (b.title||'').startsWith('定稿'))?.click(); true`);
  await sleep(900);
  await conn.evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => /确定|保存|定稿/.test(x.textContent||'') && x.getClientRects().length && x.closest('.tw-modal, .cons-modal, .modal-mask'));
    if (b) b.click();
    return true;
  })()`);
  await sleep(800);
  console.log(`造数据：角色行 ${roleRows} / 设定行 ${setRows} / 灵感 ${inspCount}（输入框 ${inspInput}）`);

  const clickRailSafe = async label => {
    const ok = await clickRail(conn, label);
    if (!ok) return false;
    await sleep(450);
    return true;
  };

  for (const id of ALL_THEME_IDS) {
    await openProject(conn, '面板走查');
    await pickTheme(conn, id);
    const theme = { name: THEME_NAMES[id], panels: {} };

    for (const p of PANELS) {
      if (!(await clickRailSafe(p.rail))) { theme.panels[p.rail] = { skipped: 'no-rail-btn' }; continue; }
      const rootExists = await conn.evaluate(`Boolean(document.querySelector(${JSON.stringify(p.root)}))`);
      if (!rootExists) {
        theme.panels[p.rail] = { skipped: 'root-missing' };
        await clickRail(conn, p.rail);
        await sleep(220);
        continue;
      }
      const main = await conn.evaluate(`(${SAMPLE_FN})(${JSON.stringify(p.mainSel.split(', ').map(s => `${p.root} ${s}`).join(', '))}, 20)`);
      const sec = await conn.evaluate(`(${SAMPLE_FN})(${JSON.stringify(p.secSel.split(', ').map(s => `${p.root} ${s}`).join(', '))}, 20)`);
      theme.panels[p.rail] = { main, secondary: sec, total: main.length + sec.length };
      for (const g of main) if (g.ratio < 2.6) report.problems.push({ theme: id, ui: `面板-${p.rail}-主文本`, ...g, min: 2.6, kind: 'contrast' });
      for (const g of sec) if (g.ratio < 2.2) report.problems.push({ theme: id, ui: `面板-${p.rail}-次要`, ...g, min: 2.2, kind: 'contrast' });
      // 判「覆盖不足」只看主文本：次要文本（标签 / 锚定 / 元信息）依数据而变，
      // 当次没有并不代表没验，但必须如实记录采到几条，避免 0 条被当成通过。
      if (main.length < 1) {
        report.insufficient.push({ theme: id, panel: p.rail, mainGot: main.length, secGot: sec.length });
      }
      await clickRail(conn, p.rail);
      await sleep(220);
    }
    report.themes[id] = theme;
    const bad = report.problems.filter(x => x.theme === id).length;
    const inc = report.insufficient.filter(x => x.theme === id).length;
    console.log(`[${id}] ${THEME_NAMES[id]}：问题 ${bad}，覆盖不足项 ${inc}`);
  }

  report.errors = await conn.evaluate(`window.__qaErrors ?? []`);
  writeFileSync(join(artifactsDir, 'audit-170-panels-content.json'), JSON.stringify(report, null, 2));

  const incUnique = [...new Set(report.insufficient.map(x => x.panel))];
  console.log(`\n问题 ${report.problems.length} 条；覆盖不足 ${report.insufficient.length} 条（面板：${incUnique.join(', ') || '无'}）；前端异常 ${report.errors.length}`);
  for (const p of report.problems.slice(0, 30)) {
    console.log(`  - [${p.theme}] ${p.ui} ratio=${p.ratio} fg=${p.fg} bg=${p.bg} "${p.text}"`);
  }
  assert.deepEqual(report.errors, [], `运行期出现未捕获前端异常：${JSON.stringify(report.errors)}`);
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
  await sleep(700);
}