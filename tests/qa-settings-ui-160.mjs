// QA 1.6.0 #9/#4/#11 设置面板 B 重构 + 主页标签 + 文案统一 独立实机核验（CDP，双隔离）：
//   #9-1 导航七页平铺、无组标题；搜索框过滤（页名/关键词/无匹配空态）
//   #9-2 七页页头 + 作用域徽标（排版=本作品，其余=全局）
//   #9-3 开关全部 Toggle 形态（无裸 checkbox / 无置灰假开关）；无拼句控件
//   #9-4 字号三档：页头15 / 正文13 / 辅助11（getComputedStyle 抽查同行标签与控件一致）
//   #9-5 界面页无「标记系统」假开关（说明文字）；作品库页两块连续渲染
//   #4  主页标签 Chrome 素色造型（1.7.0 #13 起；根透明/形状底在 ::after/地球图标/加粗）+ 顶栏无书名 tb-title
//   #11 界面文案无「妙笔」（帮助 FAQ 标题=「AI 助手怎么问？」；搜索关键词含妙笔别名）
// 用法：node tests/qa-settings-ui-160.mjs [exe]
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject,
  clickTb, openSettings, closeSettings, clickSettingsBtn, setInput,
  until, sleep, defaultExe,
} from './qa-160-lib.mjs';

const exe = resolve(process.argv[2] ?? defaultExe);
const inst = await launchApp({ exe, tag: 'qa160-setui' });
let conn;
try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  const { pid } = await seedProject(conn, '设置UI160', ['正文一段。']);
  await conn.evaluate(`document.querySelector('.tab-home')?.click(); true`);
  await openProject(conn, '设置UI160');

  // ================= #4 主页标签 + 顶栏无书名 =================
  // 1.7.0 #13 起：主页标签放弃 1.6.0 #4 的 accent 实心粉块，改 Chrome 素色造型——
  //   根背景透明（形状底画在 ::after 上），选中态 ::after 底 = --bg-editor。
  //   本条只核「素色 + 加粗 + 非粉块」，造型细节由 qa-tabs-chrome-170 全量覆盖。
  const readHome = () => conn.evaluate(`(() => {
    const el = document.querySelector('.tab-item.tab-home');
    if (!el) return null;
    const s = getComputedStyle(el);
    const after = getComputedStyle(el, '::after');
    return {
      rootBg: s.backgroundColor, shapeBg: after.backgroundColor,
      active: el.classList.contains('active'),
      color: s.color, weight: s.fontWeight, text: el.textContent.trim(),
      editorBg: getComputedStyle(document.documentElement).getPropertyValue('--bg-editor').trim(),
      accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
      hasIcon: Boolean(el.querySelector('svg.tab-icon')),
    };
  })()`);
  const hexToRgb = h => {
    const m = /^#?([0-9a-f]{6})$/i.exec(h || ''); if (!m) return null;
    const n = parseInt(m[1], 16);
    return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
  };
  // —— 未选中态：根与形状底皆透明（Chrome 式：非活动标签无填色） ——
  const homeInactive = await readHome();
  assert.ok(homeInactive, '主页标签不存在');
  assert.equal(homeInactive.active, false, '此刻主页标签应非选中（已打开作品标签）');
  assert.equal(homeInactive.rootBg, 'rgba(0, 0, 0, 0)', `非选中主页标签根背景应透明：${homeInactive.rootBg}`);
  assert.equal(homeInactive.shapeBg, 'rgba(0, 0, 0, 0)', `非选中主页标签形状底应透明：${homeInactive.shapeBg}`);
  assert.ok(homeInactive.hasIcon, '主页标签应有地球图标 svg.tab-icon');
  // —— 选中态：形状底 = --bg-editor（与编辑区同色），绝非 accent 粉块 ——
  await conn.evaluate(`document.querySelector('.tab-item.tab-home').click(); true`);
  await sleep(200);
  const homeActive = await readHome();
  assert.equal(homeActive.active, true, '点主页后应选中');
  assert.equal(homeActive.shapeBg, hexToRgb(homeActive.editorBg), `选中主页标签底应为 --bg-editor：${homeActive.shapeBg} vs ${hexToRgb(homeActive.editorBg)}`);
  assert.notEqual(homeActive.shapeBg, hexToRgb(homeActive.accent), `选中主页标签不应是 accent 粉块（1.6.0 #4 已被 #13 取代）：${homeActive.shapeBg}`);
  assert.ok(parseInt(homeActive.weight, 10) >= 600, `选中主页标签应加粗：${homeActive.weight}`);
  await conn.shot('settings-ui-160-home-tab');
  // 回到作品标签，后续设置页断言依赖写作页
  await conn.evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].find(t => t.textContent.includes('设置UI160'))?.click(); true`);
  await sleep(250);
  const tbTitle = await conn.evaluate(`(() => {
    const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
    return [...(w ?? document).querySelectorAll('.top-toolbar .tb-title')].map(e => e.textContent);
  })()`);
  assert.deepEqual(tbTitle, [], `写作页顶栏不应有书名 tb-title：${JSON.stringify(tbTitle)}`);
  const firstTb = await conn.evaluate(`(() => {
    const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
    return (w ?? document).querySelector('.top-toolbar button.tb')?.title;
  })()`);
  assert.equal(firstTb, '字体排版', `顶栏首元素应是字体按钮：${firstTb}`);
  console.log('通过 #4：主页标签 Chrome 两态（未选中全透明 / 选中底=--bg-editor 非粉块 / 地球图标 / 加粗）；顶栏无书名，字体为首元素');

  // ================= #9-1 导航七页平铺 + 搜索 =================
  await openSettings(conn);
  const nav = await conn.evaluate(`(() => {
    const nav = document.querySelector('.tw-settings-nav');
    return {
      tabs: [...nav.querySelectorAll('.tw-settings-tab')].map(b => b.textContent.trim()),
      hasSearch: Boolean(nav.querySelector('.tw-settings-search')),
      groupHeads: [...nav.children].filter(el => !el.matches('button, input, p')).map(el => el.className || el.tagName),
      navText: nav.textContent,
    };
  })()`);
  assert.deepEqual(nav.tabs, ['外观', '排版', '写作', '界面', '快捷键', '作品库', 'AI 接入'], `七页平铺不符：${JSON.stringify(nav.tabs)}`);
  assert.equal(nav.hasSearch, true, '导航缺搜索框');
  assert.deepEqual(nav.groupHeads, [], `导航不应有组标题元素：${JSON.stringify(nav.groupHeads)}`);
  // 搜索过滤：关键词「字号」→ 只剩排版
  await setInput(conn, '.tw-settings-search', '字号');
  await sleep(250);
  let filtered = await conn.evaluate(`[...document.querySelectorAll('.tw-settings-tab')].map(b => b.textContent.trim())`);
  assert.deepEqual(filtered, ['排版'], `搜「字号」应只留排版：${JSON.stringify(filtered)}`);
  // 页名搜索「AI」
  await setInput(conn, '.tw-settings-search', 'AI');
  await sleep(250);
  filtered = await conn.evaluate(`[...document.querySelectorAll('.tw-settings-tab')].map(b => b.textContent.trim())`);
  assert.ok(filtered.includes('AI 接入'), `搜「AI」应含 AI 接入：${JSON.stringify(filtered)}`);
  // 无匹配空态
  await setInput(conn, '.tw-settings-search', '不存在的设置xyz');
  await sleep(250);
  const noMatch = await conn.evaluate(`document.querySelector('.tw-settings-nav-empty')?.textContent ?? ''`);
  assert.ok(noMatch.includes('没有匹配'), `无匹配空态不符：${noMatch}`);
  await setInput(conn, '.tw-settings-search', '');
  await sleep(250);
  await conn.shot('settings-ui-160-nav');
  console.log('通过 #9-1：七页平铺无组标题 + 搜索过滤 + 无匹配空态');

  // ================= #9-2 七页页头 + 作用域徽标 =================
  const pages = [
    ['外观', '全局'], ['排版', '本作品'], ['写作', '全局'], ['界面', '全局'],
    ['快捷键', '全局'], ['作品库', '全局'], ['AI 接入', '全局'],
  ];
  for (const [label, scope] of pages) {
    await conn.evaluate(`[...document.querySelectorAll('.tw-settings-tab')].find(b => b.textContent.trim() === ${JSON.stringify(label)}).click()`);
    await sleep(300);
    const head = await conn.evaluate(`(() => {
      const h = document.querySelector('.tw-settings .tw-set-page-head');
      return { title: h?.querySelector('h2')?.textContent.trim(), badge: h?.querySelector('.tw-scope-badge')?.textContent.trim() };
    })()`);
    assert.equal(head.title, label, `${label} 页头不符：${JSON.stringify(head)}`);
    assert.equal(head.badge, scope, `${label} 作用域徽标应为 ${scope}：${JSON.stringify(head)}`);
  }
  console.log('通过 #9-2：七页页头 + 作用域徽标（排版=本作品，其余=全局）');

  // ================= #9-3 开关全 Toggle / 无拼句 / 无假开关 =================
  const toggleAudit = await conn.evaluate(`(() => {
    const out = {};
    const tabs = [...document.querySelectorAll('.tw-settings-tab')];
    const results = [];
    return new Promise(resolve => {
      let i = 0;
      const step = () => {
        if (i >= tabs.length) { resolve(results); return; }
        tabs[i].click();
        setTimeout(() => {
          const content = document.querySelector('.tw-settings-content');
          const bareChecks = [...content.querySelectorAll('input[type=checkbox]')].filter(c => !c.closest('.tw-toggle'));
          const rows = [...content.querySelectorAll('.tw-row')];
          // 拼句检测：tw-row 里 label 与控件之间夹散文文本节点（>2 个汉字的裸文本）
          const proseRows = rows.filter(r => [...r.childNodes].some(n => n.nodeType === 3 && /[\u4e00-\u9fa5]{3,}/.test(n.textContent)));
          results.push({
            tab: tabs[i].textContent.trim(),
            toggles: content.querySelectorAll('.tw-toggle').length,
            bareChecks: bareChecks.length,
            disabledFake: [...content.querySelectorAll('.tw-check.disabled')].length,
            proseRows: proseRows.length,
          });
          i++; step();
        }, 250);
      };
      step();
    });
  })()`);
  for (const r of toggleAudit) {
    assert.equal(r.bareChecks, 0, `${r.tab} 页有裸 checkbox（应全 Toggle）：${JSON.stringify(r)}`);
    assert.equal(r.disabledFake, 0, `${r.tab} 页有置灰假开关：${JSON.stringify(r)}`);
    assert.equal(r.proseRows, 0, `${r.tab} 页有拼句控件行：${JSON.stringify(r)}`);
  }
  const totalToggles = toggleAudit.reduce((a, r) => a + r.toggles, 0);
  assert.ok(totalToggles >= 8, `Toggle 总数过少（写作+界面+排版应有 ≥8）：${totalToggles}`);
  console.log(`通过 #9-3：全页 Toggle 化（共 ${totalToggles} 个），无裸 checkbox / 假开关 / 拼句行`);

  // ================= #9-4 字号三档 =================
  const fontAudit = async tabLabel => {
    await conn.evaluate(`[...document.querySelectorAll('.tw-settings-tab')].find(b => b.textContent.trim() === ${JSON.stringify(tabLabel)}).click()`);
    await sleep(300);
    return conn.evaluate(`(() => {
      const c = document.querySelector('.tw-settings-content');
      const fs = el => el ? getComputedStyle(el).fontSize : null;
      const rows = [...c.querySelectorAll('.tw-row')].map(r => ({
        label: fs(r.querySelector('.tw-row-label')),
        select: fs(r.querySelector('select.tw-select')),
        input: fs(r.querySelector('input.tw-input')),
        seg: fs(r.querySelector('.tw-seg-btn')),
        labelText: r.querySelector('.tw-row-label')?.textContent,
      })).filter(r => r.label !== null);
      return {
        head: fs(c.querySelector('.tw-set-page-head h2')),
        badge: fs(c.querySelector('.tw-scope-badge')),
        hint: fs(c.querySelector('.tw-set-hint')),
        secTitle: fs(c.querySelector('.tw-set-sec h3')),
        toggleRow: fs(c.querySelector('.tw-toggle-row')),
        btn: fs(c.querySelector('.tw-btn')),
        rows,
      };
    })()`);
  };
  for (const tab of ['外观', '写作', '界面', '作品库']) {
    const a = await fontAudit(tab);
    assert.equal(a.head, '15px', `${tab} 页头应 15px：${a.head}`);
    assert.equal(a.badge, '11px', `${tab} 徽标应 11px：${a.badge}`);
    if (a.hint) assert.equal(a.hint, '11px', `${tab} hint 应 11px：${a.hint}`);
    if (a.secTitle) assert.equal(a.secTitle, '13px', `${tab} 小节标题应 13px：${a.secTitle}`);
    if (a.toggleRow) assert.equal(a.toggleRow, '13px', `${tab} Toggle 行应 13px：${a.toggleRow}`);
    if (a.btn) assert.equal(a.btn, '13px', `${tab} 按钮应 13px：${a.btn}`);
    for (const r of a.rows) {
      assert.equal(r.label, '13px', `${tab}「${r.labelText}」行标签应 13px：${r.label}`);
      for (const k of ['select', 'input', 'seg']) {
        if (r[k]) assert.equal(r[k], '13px', `${tab}「${r.labelText}」同行 ${k} 应 13px（与标签一致）：${r[k]}`);
      }
    }
  }
  await conn.shot('settings-ui-160-writing-fonts');
  console.log('通过 #9-4：字号三档（页头15/正文13/辅助11），同行标签与控件字号一致');

  // ================= #9-5 界面页标记系统说明 + 作品库两块连续 =================
  await conn.evaluate(`[...document.querySelectorAll('.tw-settings-tab')].find(b => b.textContent.trim() === '界面').click()`);
  await sleep(300);
  const markSys = await conn.evaluate(`(() => {
    const c = document.querySelector('.tw-settings-content');
    const hint = [...c.querySelectorAll('.tw-set-hint')].find(p => p.textContent.includes('标记系统'));
    const fake = [...c.querySelectorAll('input[type=checkbox]')].filter(x => (x.closest('label')?.textContent ?? '').includes('标记系统'));
    return { hintText: hint?.textContent ?? '', fakeCount: fake.length };
  })()`);
  assert.ok(markSys.hintText.includes('已内置'), `标记系统应为说明文字：${JSON.stringify(markSys)}`);
  assert.equal(markSys.fakeCount, 0, '界面页不应有「标记系统」假开关');
  await conn.evaluate(`[...document.querySelectorAll('.tw-settings-tab')].find(b => b.textContent.trim() === '作品库').click()`);
  await sleep(300);
  const library = await conn.evaluate(`(() => {
    const secs = [...document.querySelectorAll('.tw-settings-content .tw-set-sec')];
    return secs.map(s => s.querySelector('h3')?.textContent.trim());
  })()`);
  assert.deepEqual(library, ['作品库', '界面缓存'], `作品库页应两块连续：${JSON.stringify(library)}`);
  await conn.shot('settings-ui-160-library');
  console.log('通过 #9-5：标记系统=说明文字；作品库页「作品库+界面缓存」连续渲染');

  // ================= #11 文案无「妙笔」 =================
  // 设置弹窗全文
  const settingsText = await conn.evaluate(`document.querySelector('.tw-modal.tw-settings')?.textContent ?? ''`);
  assert.ok(!settingsText.includes('妙笔'), '设置弹窗文案仍含「妙笔」');
  await closeSettings(conn);
  await sleep(300);
  // 帮助面板 FAQ 标题 + 搜索别名
  await clickTb(conn, '操作助手');
  await until(() => conn.visible('.panel-list.help'), '助手面板未打开');
  const helpAudit = await conn.evaluate(`(() => {
    const items = [...document.querySelectorAll('.help-item')].map(b => b.textContent.trim());
    return { hasNewTitle: items.includes('AI 助手怎么问？'), hasOldTitle: items.some(t => t.includes('妙笔')), allText: document.querySelector('.panel-list.help')?.textContent ?? '' };
  })()`);
  assert.equal(helpAudit.hasNewTitle, true, 'FAQ 应有「AI 助手怎么问？」标题');
  assert.equal(helpAudit.hasOldTitle, false, 'FAQ 标题不应含「妙笔」');
  assert.ok(!helpAudit.allText.includes('妙笔'), '帮助面板可见文案仍含「妙笔」');
  // 搜索「妙笔」→ 别名命中新 FAQ
  await setInput(conn, '.help-search input', '妙笔');
  await conn.evaluate(`[...document.querySelectorAll('.help-search button')].find(b => b.textContent.includes('查询')).click()`);
  await sleep(300);
  const aliasHit = await conn.evaluate(`[...document.querySelectorAll('.help-title')].map(e => e.textContent)`);
  assert.ok(aliasHit.includes('AI 助手怎么问？'), `搜「妙笔」应命中 AI 助手 FAQ（别名保留）：${JSON.stringify(aliasHit)}`);
  await conn.shot('settings-ui-160-help-alias');
  // AI 助手面板可见文案
  await clickTb(conn, '操作助手'); // 关助手
  await sleep(200);
  const { clickRail } = await import('./qa-160-lib.mjs');
  await clickRail(conn, 'AI 助手');
  await until(() => conn.visible('.mibi-panel'), 'AI 助手面板未打开');
  const mibiText = await conn.evaluate(`document.querySelector('.mibi-panel')?.textContent ?? ''`);
  assert.ok(!mibiText.includes('妙笔'), 'AI 助手面板可见文案仍含「妙笔」');
  console.log('通过 #11：设置/帮助/AI 助手可见文案无「妙笔」；FAQ 新标题 + 妙笔搜索别名保留');

  console.log('DONE qa-settings-ui-160：全部通过');
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
}
