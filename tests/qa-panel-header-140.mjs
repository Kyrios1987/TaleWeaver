// QA 1.4.0 面板头部收敛（#7）实机核验（CDP，双隔离铁律）：
//   1. 大纲 / 角色 / 设定 三面板目录区控制行只剩一个「独立窗」文字按钮
//      （title=在独立窗口中打开此面板），X 与收起/展开箭头全部消失
//   2. 内容区头部（tw-content-tools）不再有 X / 展开箭头；接缝开关 .tw-side-toggle 仍在且可用
//   3. 面板开合只由右栏图标栏管：点图标关、再点图标开，行为不变
//   4. 「独立窗」按钮真能开窗；独立窗内既无「独立窗」入口也无 X / 箭头，头部只有「回到侧边栏」
//   5. 大纲独立窗工作台（OutlineStudio）目录区同样只剩接缝开关，收放仍可用
//   6. 其余面板标题栏（灵感 / AI 助手）的 ⤢ 也改成「独立窗」文字
//   7. 左右侧栏互换后接缝开关镜像仍在；深浅两主题各截图
//
// 双隔离：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER 缺一不可。
// 用法：node tests/qa-panel-header-140.mjs（截图存 tests/artifacts/panel-header-140-*.png）
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const artifactsDir = resolve(fileURLToPath(new URL('.', import.meta.url)), 'artifacts');
mkdirSync(artifactsDir, { recursive: true });

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-header-'));
const probe = createServer();
await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
const port = probe.address().port;
await new Promise(res => probe.close(res));
const app = spawn(resolve('src-tauri/target/release/TaleWeaver.exe'), [], {
  windowsHide: true,
  env: { ...process.env, TALEWEAVER_DATA_DIR: join(temporary, 'projects'),
    WEBVIEW2_USER_DATA_FOLDER: join(temporary, 'profile'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}` },
});

async function until(read, message, timeout = 20000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const value = await read(); if (value) return value; } catch (e) { last = e; }
    await sleep(100);
  }
  throw new Error(`${message}${last ? `: ${last.message}` : ''}`);
}

let success = false;
const sockets = new Map();
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
  let seq = 0; const pending = new Map();
  ws.onmessage = ev => {
    const p = JSON.parse(ev.data);
    if (!p.id || !pending.has(p.id)) return;
    const { resolve: r, reject } = pending.get(p.id); pending.delete(p.id);
    if (p.error) reject(new Error(p.error.message)); else r(p.result);
  };
  const send = (m, params = {}) => new Promise((r, rej) => { const id = ++seq; pending.set(id, { resolve: r, reject: rej }); ws.send(JSON.stringify({ id, method: m, params })); });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  return { ws, send, evaluate };
}

/** 面板体检：控制行按钮清单 + 内容区头部按钮清单 + 接缝开关。只取「可见的」那一份面板实例。 */
const auditScript = cls => `(() => {
  const panel = [...document.querySelectorAll(${JSON.stringify(cls)})].find(p => p.getClientRects().length > 0);
  if (!panel) return null;
  const btn = b => ({ text: (b.textContent || '').trim(), title: b.title || '', cls: b.className });
  const control = [...panel.querySelectorAll('.tw-list-control button')].map(btn);
  const tools = [...panel.querySelectorAll('.tw-content-tools button')].map(btn);
  const toggle = panel.querySelector('.tw-side-toggle');
  return {
    control,
    tools,
    toggle: toggle ? { title: toggle.title, visible: toggle.getClientRects().length > 0 } : null,
    listWidth: panel.querySelector('.tw-list-area')?.getBoundingClientRect().width ?? -1,
  };
})()`;

try {
  const target = await until(async () => {
    if (app.exitCode !== null) throw new Error(`应用退出 ${app.exitCode}`);
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl);
  }, '连不上窗口', 25000);
  const main = await connect(target.webSocketDebuggerUrl);
  sockets.set('main', main);
  const { send, evaluate } = main;
  const raw = JSON.stringify;
  const ipc = (method, path, body = null) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${raw(method)}, path: ${raw(path)}, body: ${raw(body)} })`);
  // 多标签 pane 常驻不卸载：必须匹配「可见的那一个」
  const visible = selector => evaluate(`[...document.querySelectorAll(${raw(selector)})].some(el => el.getClientRects().length > 0)`);
  const waitVisible = selector => until(() => visible(selector), `界面未显示 ${selector}`);
  const waitHidden = selector => until(async () => !(await visible(selector)), `界面仍显示 ${selector}`);
  const screenshot = async (conn, name) => {
    const { data } = await conn.send('Page.captureScreenshot', { format: 'png' });
    const path = join(artifactsDir, `panel-header-140-${name}.png`);
    writeFileSync(path, Buffer.from(data, 'base64'));
    console.log(`截图：${path}`);
    return path;
  };
  await send('Runtime.enable');
  await send('Page.bringToFront');

  // —— 引导 → 书架 ——
  await waitVisible('.onboarding');
  await evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
  await waitVisible('.bookshelf');

  // —— 造一份带角色 / 设定 / 大纲的项目，保证内容区头部有真实条目可查 ——
  const project = await ipc('POST', '/projects', { type: 'novel', title: '面板头部核验' });
  const pid = project.id;
  const details = await ipc('GET', `/projects/${pid}`);
  const docId = details.documents[0].id;
  await ipc('PUT', `/projects/${pid}/planning`, { generation: 0, content: {
    characterCategories: [{ id: 'ca', name: '主角', color: '#4E8FA3', highlight: true }],
    characters: [{ id: 'c1', name: '阿福', categoryId: 'ca', aliases: [] }],
    settingCategories: [{ id: 'sa', name: '兵器', highlight: true }],
    settings: [{ id: 's1', name: '玄铁剑', categoryId: 'sa', children: [] }],
    outline: { total: '<p>开端</p><p>结局</p>', chapters: { [docId]: '<p>第一章要点</p>' } },
  } });
  await send('Page.reload');
  await until(() => evaluate(`Boolean(document.querySelector('.bookshelf')?.getClientRects().length) || Boolean(document.querySelector('.editor-content .ProseMirror')?.getClientRects().length)`), '重载后无界面');
  await waitVisible('.bookshelf');
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('面板头部核验'))`), '书架未列出新项目');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('面板头部核验')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  console.log('通过：造数据并进入写作窗');

  const railClick = label => evaluate(`(() => {
    const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
    const b = [...(writer ?? document).querySelectorAll('.rail-btn')].find(x => x.title === ${raw(label)});
    if (!b) return false; b.click(); return true;
  })()`);
  const ensurePanel = async (label, cls) => {
    if (!(await visible(cls))) assert.ok(await railClick(label), `图标栏没有「${label}」入口`);
    await waitVisible(cls);
    await sleep(150);
  };
  /** 选中目录里第一个叶子条目，让内容区头部渲染出来 */
  const selectFirstLeaf = cls => evaluate(`(() => {
    const panel = [...document.querySelectorAll(${raw(cls)})].find(p => p.getClientRects().length > 0);
    const row = panel?.querySelector('.tw-tree .tw-leaf-row');
    if (!row) return false; row.click(); return true;
  })()`);

  const OPEN_TITLE = '在独立窗口中打开此面板';
  const assertHeader = (audit, label) => {
    assert.ok(audit, `${label} 面板不可见`);
    assert.equal(audit.control.length, 1, `${label} 控制行应只剩 1 个按钮：${JSON.stringify(audit.control)}`);
    assert.equal(audit.control[0].text, '独立窗', `${label} 控制行按钮文字应为「独立窗」`);
    assert.equal(audit.control[0].title, OPEN_TITLE, `${label} 控制行 title 不符`);
    assert.ok(audit.control[0].cls.includes('tw-text-btn'), `${label} 应为文字按钮而非图标按钮`);
    for (const b of audit.tools) {
      assert.ok(!/^关闭/.test(b.title), `${label} 内容区仍有 X：${b.title}`);
      assert.ok(!/目录$/.test(b.title), `${label} 内容区仍有目录箭头：${b.title}`);
    }
    assert.ok(audit.toggle, `${label} 接缝开关 .tw-side-toggle 不应被删`);
    assert.ok(audit.toggle.visible, `${label} 接缝开关应可见`);
  };

  // —— 1. 三面板头部体检 ——
  for (const [label, cls] of [['大纲', '.tw-panel.outline'], ['角色', '.tw-panel.role'], ['设定', '.tw-panel.set']]) {
    await ensurePanel(label, cls);
    if (cls !== '.tw-panel.outline') {
      assert.ok(await selectFirstLeaf(cls), `${label} 目录里没有可选条目`);
      await until(() => evaluate(`(() => {
        const p = [...document.querySelectorAll(${raw(cls)})].find(x => x.getClientRects().length > 0);
        return Boolean(p?.querySelector('.tw-content-head'));
      })()`), `${label} 内容区头部未渲染`);
    }
    const audit = await evaluate(auditScript(cls));
    assertHeader(audit, label);
    console.log(`通过：${label} 面板头部只剩「独立窗」，无 X / 箭头，接缝开关健在`);
  }
  await screenshot(main, 'settings-light');

  // —— 2. 接缝开关仍能收放目录 ——
  const beforeWidth = (await evaluate(auditScript('.tw-panel.set'))).listWidth;
  assert.ok(beforeWidth > 100, `设定目录初始宽度异常：${beforeWidth}`);
  await evaluate(`(() => {
    const p = [...document.querySelectorAll('.tw-panel.set')].find(x => x.getClientRects().length > 0);
    p.querySelector('.tw-side-toggle').click();
  })()`);
  await until(async () => (await evaluate(auditScript('.tw-panel.set'))).listWidth < 2, '接缝开关未收起目录');
  await evaluate(`(() => {
    const p = [...document.querySelectorAll('.tw-panel.set')].find(x => x.getClientRects().length > 0);
    p.querySelector('.tw-side-toggle').click();
  })()`);
  await until(async () => (await evaluate(auditScript('.tw-panel.set'))).listWidth > 100, '接缝开关未展开目录');
  console.log('通过：目录收放只靠接缝开关，收起 / 展开均正常');

  // —— 3. 面板开合只由图标栏管 ——
  assert.ok(await railClick('设定'));
  await waitHidden('.tw-panel.set');
  assert.ok(await railClick('设定'));
  await waitVisible('.tw-panel.set');
  console.log('通过：图标栏开关面板行为不变（关 → 开）');

  // —— 4. 「独立窗」文字按钮真能开窗，独立窗内无多余头部按钮 ——
  assert.ok(await evaluate(`(() => {
    const p = [...document.querySelectorAll('.tw-panel.set')].find(x => x.getClientRects().length > 0);
    const b = [...p.querySelectorAll('.tw-list-control button')].find(x => x.title === ${raw(OPEN_TITLE)});
    if (!b) return false; b.click(); return true;
  })()`), '设定面板没有「独立窗」按钮');
  await sleep(900); // 等主窗 400ms 防抖落库
  const winTarget = await until(async () => {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl && i.url.includes('view=panel') && i.url.includes('tool=settings'));
  }, '设定独立窗未打开', 15000);
  const win = await connect(winTarget.webSocketDebuggerUrl);
  sockets.set('win', win);
  await win.send('Runtime.enable');
  await win.send('Page.bringToFront');
  await until(() => win.evaluate(`Boolean(document.querySelector('.tw-panel.set')?.getClientRects().length)`), '独立窗设定面板未渲染');
  const winAudit = await win.evaluate(`(() => {
    const panel = document.querySelector('.tw-panel.set');
    const btn = b => ({ text: (b.textContent || '').trim(), title: b.title || '' });
    return {
      control: [...panel.querySelectorAll('.tw-list-control button')].map(btn),
      hasControlRow: Boolean(panel.querySelector('.tw-list-control')),
      tools: [...panel.querySelectorAll('.tw-content-tools button')].map(btn),
      toggle: Boolean(panel.querySelector('.tw-side-toggle')),
      head: [...document.querySelectorAll('.desk-head button')].map(btn),
    };
  })()`);
  assert.equal(winAudit.hasControlRow, false, '独立窗不应渲染控制行（没有可放的东西）');
  assert.equal(winAudit.control.length, 0, '独立窗不应有「独立窗」入口');
  assert.equal(winAudit.tools.length, 0, `独立窗内容区不应有 X / 箭头：${JSON.stringify(winAudit.tools)}`);
  assert.equal(winAudit.toggle, true, '独立窗接缝开关应保留');
  assert.deepEqual(winAudit.head.map(b => b.text), ['回到侧边栏'], `独立窗头部应只有「回到侧边栏」：${JSON.stringify(winAudit.head)}`);
  await screenshot(win, 'window-settings');
  console.log('通过：独立窗头部只有「回到侧边栏」，无 X / 箭头 / 独立窗入口');

  // 回到侧边栏（隐藏独立窗），避免与主窗抢事件
  await win.evaluate(`document.querySelector('.desk-return').click()`);
  await sleep(400);

  // —— 5. 大纲独立窗工作台目录区同样只剩接缝开关 ——
  await send('Page.bringToFront');
  await ensurePanel('大纲', '.tw-panel.outline');
  assert.ok(await evaluate(`(() => {
    const p = [...document.querySelectorAll('.tw-panel.outline')].find(x => x.getClientRects().length > 0);
    const b = [...p.querySelectorAll('.tw-list-control button')].find(x => x.title === ${raw(OPEN_TITLE)});
    if (!b) return false; b.click(); return true;
  })()`), '大纲面板没有「独立窗」按钮');
  await sleep(900);
  const outlineTarget = await until(async () => {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl && i.url.includes('view=panel') && i.url.includes('tool=outline'));
  }, '大纲独立窗未打开', 15000);
  const owin = await connect(outlineTarget.webSocketDebuggerUrl);
  sockets.set('owin', owin);
  await owin.send('Runtime.enable');
  await owin.send('Page.bringToFront');
  await until(() => owin.evaluate(`Boolean(document.querySelector('.os-studio')?.getClientRects().length)`), '大纲工作台未渲染');
  const studioAudit = await owin.evaluate(`(() => {
    const s = document.querySelector('.os-studio');
    return {
      hasControlRow: Boolean(s.querySelector('.tw-list-control')),
      toggle: Boolean(s.querySelector('.tw-side-toggle')),
      width: s.querySelector('.tw-list-area')?.getBoundingClientRect().width ?? -1,
    };
  })()`);
  assert.equal(studioAudit.hasControlRow, false, '大纲工作台不应再有控制行箭头');
  assert.equal(studioAudit.toggle, true, '大纲工作台接缝开关应保留');
  assert.ok(studioAudit.width > 100, `大纲工作台目录宽度异常：${studioAudit.width}`);
  await owin.evaluate(`document.querySelector('.os-studio .tw-side-toggle').click()`);
  await until(() => owin.evaluate(`(document.querySelector('.os-studio .tw-list-area')?.getBoundingClientRect().width ?? 99) < 2`), '大纲工作台目录未收起');
  await owin.evaluate(`document.querySelector('.os-studio .tw-side-toggle').click()`);
  await until(() => owin.evaluate(`(document.querySelector('.os-studio .tw-list-area')?.getBoundingClientRect().width ?? 0) > 100`), '大纲工作台目录未展开');
  await screenshot(owin, 'window-outline');
  console.log('通过：大纲独立窗目录区只剩接缝开关，收放正常');
  await owin.evaluate(`document.querySelector('.desk-return').click()`);
  await sleep(400);

  // —— 6. 其余面板标题栏入口也改文字 ——
  await send('Page.bringToFront');
  for (const [label, selector] of [['灵感', '.panel-title'], ['AI 助手', '.mibi-head']]) {
    await ensurePanel(label, label === '灵感' ? '.insp-search' : '.mibi-panel');
    const info = await evaluate(`(() => {
      const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
      const scope = writer ?? document;
      const head = [...scope.querySelectorAll(${raw(selector)})].find(h => h.getClientRects().length > 0);
      if (!head) return null;
      return [...head.querySelectorAll('button')].map(b => ({ text: (b.textContent || '').trim(), title: b.title || '' }));
    })()`);
    assert.ok(info, `${label} 面板头部不可见`);
    const entry = info.find(b => b.title === OPEN_TITLE);
    assert.ok(entry, `${label} 缺少统一 title 的独立窗入口：${JSON.stringify(info)}`);
    assert.equal(entry.text, '独立窗', `${label} 入口文字应为「独立窗」`);
    assert.ok(!info.some(b => b.text === '⤢'), `${label} 仍有 ⤢ 图标按钮`);
    console.log(`通过：${label} 面板入口已改「独立窗」文字`);
  }

  // —— 7. 左右互换后接缝开关仍在（镜像由 CSS 负责，此处验存在与可用） ——
  await evaluate(`(() => { localStorage.setItem('tw.sidebarSwap', '1'); window.dispatchEvent(new Event('tw:sidebar-swap')); })()`);
  await sleep(300);
  await ensurePanel('设定', '.tw-panel.set');
  const swapAudit = await evaluate(auditScript('.tw-panel.set'));
  assertHeader(swapAudit, '互换后的设定');
  await screenshot(main, 'swapped-light');
  await evaluate(`(() => { localStorage.setItem('tw.sidebarSwap', '0'); window.dispatchEvent(new Event('tw:sidebar-swap')); })()`);
  await sleep(300);
  console.log('通过：左右侧栏互换后头部收敛一致');

  // —— 8. 深色主题（走真实入口：顶栏背景 → 主题下拉「溟夜」，1.7.0 #14） ——
  await ensurePanel('设定', '.tw-panel.set');
  await evaluate(`(() => {
    const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
    [...(writer ?? document).querySelectorAll('button.tb')].find(b => b.title.startsWith('背景')).click();
  })()`);
  await until(() => evaluate(`!!document.querySelector('.tw-bg-theme-select')`), '背景面板未打开');
  await evaluate(`(() => {
    const el = document.querySelector('.tw-bg-theme-select');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, 'deep-night');
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(() => evaluate(`document.documentElement.dataset.theme === 'deep-night'`), '未切到溟夜');
  await evaluate(`[...document.querySelectorAll('.tw-icon-btn')].find(b => b.title === '关闭')?.click()`);
  await sleep(250);
  const darkAudit = await evaluate(auditScript('.tw-panel.set'));
  assertHeader(darkAudit, '深色下的设定');
  const btnColor = await evaluate(`(() => {
    const p = [...document.querySelectorAll('.tw-panel.set')].find(x => x.getClientRects().length > 0);
    const b = p.querySelector('.tw-list-control button');
    const s = getComputedStyle(b);
    return { color: s.color, bg: s.backgroundColor };
  })()`);
  assert.ok(btnColor.color && btnColor.color !== 'rgba(0, 0, 0, 0)', `深色下「独立窗」文字应可见：${JSON.stringify(btnColor)}`);
  await screenshot(main, 'settings-dark');
  console.log('通过：深浅两主题头部一致，深色文字可见');

  success = true;
  console.log('QA panel-header-140 全部通过');
} finally {
  for (const s of sockets.values()) { try { s.ws.close(); } catch { /* 忽略 */ } }
  app.kill();
}
process.exit(success ? 0 : 1);
