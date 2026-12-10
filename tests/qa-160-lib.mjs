// QA 1.6.0 独立验证公共库（qa-160 自建）。
// 双隔离铁律：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER 都指临时目录。
// exe 默认 release/portable-1.6.0/TaleWeaver.exe（可用各脚本 argv[2] 覆盖）。
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const testsDir = resolve(fileURLToPath(new URL('.', import.meta.url)));
export const projectRoot = resolve(testsDir, '..');
export const artifactsDir = join(testsDir, 'artifacts');
mkdirSync(artifactsDir, { recursive: true });

/** 1.6.0 正式包（1.6.0 那批 QA 的默认目标，保持不动以便回归旧版行为） */
export const defaultExe = resolve(projectRoot, 'release/portable-1.6.0/TaleWeaver.exe');

/**
 * 1.7.0 工作树构建（`npx tauri build --no-bundle` 的产物）。
 *
 * **1.7.0 相关的 QA 必须用它**：`defaultExe` 指的是 1.6.0 正式包，
 * 拿旧包跑新用例验的是旧代码，会得出假结论（既有假绿也有假红）。
 */
export const buildExe = resolve(projectRoot, 'src-tauri/target/release/TaleWeaver.exe');

export async function until(read, message, timeout = 25000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const v = await read(); if (v) return v; } catch (e) { last = e; }
    await sleep(150);
  }
  throw new Error(`${message}${last ? `: ${last.message}` : ''}`);
}

export async function freePort() {
  const probe = createServer();
  await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
  const port = probe.address().port;
  await new Promise(res => probe.close(res));
  return port;
}

/**
 * 启动一份双隔离实例。
 *
 * @param {string|null} dataDir 复用已有作品库目录（null 则新建临时目录）
 * @param {string} profileSuffix 同数据目录重开时给 profile 加后缀（WebView2 不允许两个进程共用同一 profile）
 * @param {string|null} profileDir **复用同一个 WebView2 profile 目录**。
 *   用于「整个应用退出后重开」的场景：localStorage 存在 profile 里，
 *   只有复用同一 profile 才能验「明天再开软件，独立窗尺寸不该变大」。
 *   仍然指向临时目录，与本机真实数据双隔离。同一时刻只能有一个进程用它。
 */
export async function launchApp({ exe = defaultExe, tag = 'qa160', dataDir = null, profileSuffix = '', profileDir = null } = {}) {
  const temporary = dataDir ?? mkdtempSync(join(tmpdir(), `taleweaver-${tag}-`));
  const profile = profileDir ?? join(tmpdir(), `taleweaver-${tag}-profile${profileSuffix}-${Date.now()}`);
  const port = await freePort();
  const app = spawn(exe, [], {
    windowsHide: true,
    cwd: projectRoot,
    env: {
      ...process.env,
      TALEWEAVER_DATA_DIR: temporary,
      WEBVIEW2_USER_DATA_FOLDER: profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`,
    },
  });
  return { app, port, dataDir: temporary, profileDir: profile };
}

/** 等进程真正退出（退出后同一 profile 才能被下一个实例接管） */
export async function waitExit(inst, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (inst.app.exitCode !== null || inst.app.signalCode !== null) return true;
    await sleep(150);
  }
  return false;
}

export async function connect(wsUrl) {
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
    if (result.exceptionDetails) {
      const ex = result.exceptionDetails;
      const detail = ex.exception?.description ?? ex.exception?.value ?? ex.exception ?? ex.text;
      throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
    }
    return result.result.value;
  };
  const ipc = (method, path, body = null) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${JSON.stringify(method)}, path: ${JSON.stringify(path)}, body: ${JSON.stringify(body)} })`);
  const visible = selector => evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(el => el.getClientRects().length > 0)`);
  const shot = async name => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    const file = join(artifactsDir, `${name}.png`);
    writeFileSync(file, Buffer.from(data, 'base64'));
    console.log(`截图：${name}.png`);
    return file;
  };
  return { ws, send, evaluate, ipc, visible, shot };
}

/** 等主窗 page target 并连上 */
export async function mainConn(inst) {
  const target = await until(async () => {
    if (inst.app.exitCode !== null) throw new Error(`应用退出 ${inst.app.exitCode}`);
    const r = await fetch(`http://127.0.0.1:${inst.port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl);
  }, '连不上主窗', 30000);
  const conn = await connect(target.webSocketDebuggerUrl);
  await conn.send('Runtime.enable');
  await conn.send('Page.enable');
  await conn.send('Page.bringToFront');
  await conn.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  return conn;
}

/** 按 URL 特征等独立窗 target（view=panel / view=mindmap） */
export async function windowConn(inst, urlPart, message) {
  const target = await until(async () => {
    const r = await fetch(`http://127.0.0.1:${inst.port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl && i.url.includes(urlPart));
  }, message, 20000);
  const conn = await connect(target.webSocketDebuggerUrl);
  await conn.send('Runtime.enable');
  await conn.send('Page.enable');
  return conn;
}

/** 就绪 → 若落在引导页则点「开始创作」→ 等书架 */
export async function readyBookshelf(conn, { skipOnboarding = true } = {}) {
  await until(() => conn.evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.onboarding, .bookshelf'))`), '应用未就绪');
  if (skipOnboarding && await conn.visible('.onboarding')) {
    await conn.evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
  }
  await until(() => conn.visible('.bookshelf'), '书架未出现');
}

/**
 * 等应用就绪（不要求停在书架）。
 *
 * 为什么需要它：复用同一 WebView2 profile 重开时，localStorage 里的
 * `tw.tabs` / `tw.active` 会被原样恢复——应用**直接落在上次打开的作品标签（写作页）**，
 * 而书架 pane 是 `display:none`（App.tsx 里书架常挂载但隐藏）。
 * 此时 `readyBookshelf` 等 `.bookshelf` 可见永远等不到（假红）。
 *
 * @param {boolean} allowOnboarding 复用 profile 的场景应为 false：
 *   若这时还出现引导页，说明 profile 没复用成功（存值全丢），必须暴露而不是点过去。
 * @returns {Promise<'bookshelf'|'writer'>} 就绪后落在哪一页
 */
export async function readyApp(conn, { allowOnboarding = true } = {}) {
  const READY = `(() => {
    if (document.readyState !== 'complete') return null;
    const vis = sel => [...document.querySelectorAll(sel)].some(el => el.getClientRects().length > 0);
    if (vis('.onboarding')) return 'onboarding';
    if (vis('.editor-content .ProseMirror')) return 'writer';
    if (vis('.bookshelf')) return 'bookshelf';
    return null;
  })()`;
  const where = await until(() => conn.evaluate(READY), '应用未就绪（书架 / 写作页 / 引导页都没出现）');
  if (where === 'onboarding') {
    assertOnboardingAllowed(allowOnboarding);
    await conn.evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
    await until(() => conn.visible('.bookshelf'), '引导完成后书架未出现');
    return 'bookshelf';
  }
  return where;
}

/** 引导页只允许在「全新 profile」场景出现；复用 profile 时出现即视为存值丢失 */
function assertOnboardingAllowed(allowed) {
  if (!allowed) {
    throw new Error('复用同一 profile 重开后仍出现引导页：localStorage 存值丢失（profile 未真正复用）');
  }
}

/**
 * 确保停在书架：已可见就直接返回；落在写作页则点主页标签切回去。
 *
 * 用于「应用退出重开」后接 openProject 的场景——重开必然恢复上次标签，
 * 不能强求首屏是书架。
 */
export async function ensureBookshelf(conn) {
  const where = await readyApp(conn);
  if (where === 'bookshelf') return 'bookshelf';
  await conn.evaluate(`document.querySelector('.tab-home')?.click(); true`);
  await until(() => conn.visible('.bookshelf'), '切回主页后书架未出现');
  return 'bookshelf';
}

/** 建作品（IPC）+ 可选种正文，返回 {pid, doc, generation} */
export async function seedProject(conn, title, lines = null) {
  const proj = await conn.ipc('POST', '/projects', { type: 'novel', title });
  const pid = proj.id;
  const det = await conn.ipc('GET', `/projects/${pid}`);
  const doc = det.documents[0].id;
  let generation = (await conn.ipc('GET', `/projects/${pid}/documents/${doc}`)).generation;
  if (lines) {
    const { randomUUID } = await import('node:crypto');
    const r = await conn.ipc('PUT', `/projects/${pid}/documents/${doc}/work`, {
      generation, operationId: randomUUID(),
      document: { schema_version: 1, document_id: doc, nodes: lines.map((t, i) => ({ id: `p${i}`, type: 'paragraph', content: [{ text: t }] })) },
    });
    generation = r.generation;
  }
  return { pid, doc, generation };
}

/**
 * 打开作品 → 等写作页编辑器可见。
 *
 * 优先走**已打开的标签**：应用退出重开（复用 profile）会原样恢复标签，
 * 此时该作品根本不在书架首屏上，点标签才是真实用户路径。
 * 没有标签时才回书架点卡片（IPC 造的作品需重载后书架才列出）。
 */
export async function openProject(conn, title) {
  const has = () => conn.evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes(${JSON.stringify(title)}))`);
  const editorVisible = () => conn.evaluate(`[...document.querySelectorAll('.editor-content .ProseMirror')].some(e => e.getClientRects().length > 0)`);
  const tabSel = `[...document.querySelectorAll('.tab-item:not(.tab-home)')].find(t => (t.textContent || '').includes(${JSON.stringify(title)}))`;
  if (await conn.evaluate(`Boolean(${tabSel})`)) {
    await conn.evaluate(`${tabSel}.click(); true`);
    await until(editorVisible, `点标签后写作页编辑器未出现（${title}）`);
    return;
  }
  // 书架可能是隐藏的（重开落在写作页）：先切回主页
  await ensureBookshelf(conn);
  if (!(await has())) {
    await conn.send('Page.reload');
    await until(() => conn.evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.bookshelf, .onboarding'))`), '重载未就绪');
    if (await conn.visible('.onboarding')) {
      await conn.evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
    }
    await until(() => conn.visible('.bookshelf'), '重载后书架未出现');
  }
  await until(has, `书架无作品 ${title}`);
  await conn.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${JSON.stringify(title)})).click()`);
  await until(() => conn.evaluate(`[...document.querySelectorAll('.editor-content .ProseMirror')].some(e => e.getClientRects().length > 0)`), '写作页编辑器未出现');
}

/** 写作页顶栏按钮（按 title 前缀），只找可见 writer 实例 */
export const clickTb = (conn, titlePrefix) => conn.evaluate(`(() => {
  const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
  const b = [...(w ?? document).querySelectorAll('button.tb')].find(x => (x.title || '').startsWith(${JSON.stringify(titlePrefix)}));
  if (!b) return false; b.click(); return true;
})()`);

/** 右栏图标栏按钮（按 title） */
export const clickRail = (conn, label) => conn.evaluate(`(() => {
  const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
  const b = [...(w ?? document).querySelectorAll('.rail-btn')].find(x => x.title === ${JSON.stringify(label)});
  if (!b) return false; b.click(); return true;
})()`);

/** 打开设置弹窗并切到某页 */
export async function openSettings(conn, tabLabel = null) {
  const ok = await clickTb(conn, '设置');
  if (!ok) {
    // 书架顶栏的设置入口
    await conn.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent||'').includes('设置') && b.getClientRects().length).click()`);
  }
  await until(() => conn.visible('.tw-modal.tw-settings'), '设置弹窗未打开');
  if (tabLabel) {
    await conn.evaluate(`[...document.querySelectorAll('.tw-settings-tab')].find(b => b.textContent.trim() === ${JSON.stringify(tabLabel)}).click()`);
    await sleep(350);
  }
}

export const closeSettings = conn => conn.evaluate(`document.querySelector('.tw-modal.tw-settings .tw-modal-head .tw-icon-btn')?.click(); true`);

/** 设置页内按文案点按钮（精确 trim 匹配优先，退化 includes） */
export const clickSettingsBtn = (conn, text) => conn.evaluate(`(() => {
  const root = document.querySelector('.tw-modal.tw-settings');
  if (!root) return false;
  const list = [...root.querySelectorAll('button')].filter(b => b.getClientRects().length);
  const el = list.find(b => (b.textContent||'').trim() === ${JSON.stringify(text)}) ?? list.find(b => (b.textContent||'').includes(${JSON.stringify(text)}));
  if (!el) return false; el.click(); return true;
})()`);

/** React 受控 input/textarea 赋值（原生 setter + input 事件） */
export const setInput = (conn, selector, value) => conn.evaluate(`(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return false;
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);

/** 按 label 文案找 .tw-field 里的 input 并赋值（AI 卡片字段）。
 *  注意：必须精确/前缀匹配 label——「留空用模型名」出现在名称字段 label 里，
 *  纯 includes('模型名') 会误命中名称字段。 */
export const setField = (conn, labelPart, value) => conn.evaluate(`(() => {
  const part = ${JSON.stringify(labelPart)};
  const fields = [...document.querySelectorAll('.tw-settings .tw-field')];
  const labelOf = x => (x.querySelector('span')?.textContent || '').trim();
  const f = fields.find(x => labelOf(x) === part)
    ?? fields.find(x => labelOf(x).startsWith(part))
    ?? fields.find(x => labelOf(x).includes(part));
  const el = f?.querySelector('input, textarea, select');
  if (!el) return false;
  const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  return true;
})()`);

/** 赋值并回读确认（React 受控 input 用原生 setter 后 value tracker 可能吞掉
 *  后续同值事件——回读不符时清空重发，确保 draft 真拿到值） */
export async function setFieldVerified(conn, labelPart, value) {
  const read = () => conn.evaluate(`(() => {
    const part = ${JSON.stringify(labelPart)};
    const fields = [...document.querySelectorAll('.tw-settings .tw-field')];
    const labelOf = x => (x.querySelector('span')?.textContent || '').trim();
    const f = fields.find(x => labelOf(x) === part) ?? fields.find(x => labelOf(x).startsWith(part)) ?? fields.find(x => labelOf(x).includes(part));
    return f?.querySelector('input, textarea, select')?.value;
  })()`);
  if (!(await setField(conn, labelPart, value))) throw new Error(`找不到字段 ${labelPart}`);
  await sleep(120);
  if ((await read()) !== value) {
    await setField(conn, labelPart, '');
    await sleep(120);
    await setField(conn, labelPart, value);
    await sleep(120);
  }
  await until(async () => (await read()) === value, `字段 ${labelPart} 赋值未生效`);
}

// ===== 1.7.0 #14 主题切换口径（十套背景主题）=====
// 原「浅色模式 / 深色模式」两档按钮已删除。所有 QA 一律走这里，别再点旧文案。

/** 十套主题 id → 中文名（与 src/theme.ts THEMES 一致，改那边同步这里） */
export const THEME_NAMES = {
  default: '默认',
  porcelain: '瓷白',
  'xuan-paper': '宣纸',
  celadon: '青瓷',
  'warm-note': '暖笺',
  graphite: 'VS Code',
  'black-crystal': '终端',
  'deep-night': '溟夜',
  'candle-night': '烛夜',
  'frost-dawn': '极夜',
};

export const LIGHT_THEME_IDS = ['default', 'porcelain', 'xuan-paper', 'celadon', 'warm-note'];
export const DARK_THEME_IDS = ['graphite', 'black-crystal', 'deep-night', 'candle-night', 'frost-dawn'];
export const ALL_THEME_IDS = [...LIGHT_THEME_IDS, ...DARK_THEME_IDS];

/** 走真实入口切主题：设置 → 外观 → 主题卡片（按中文名匹配）。
 *  这是用户实际点的路径，比直接改 localStorage 更有验证价值。 */
export async function pickTheme(conn, themeId) {
  const name = THEME_NAMES[themeId];
  if (!name) throw new Error(`未知主题 id：${themeId}`);
  await openSettings(conn, '外观');
  await until(() => conn.visible('.tw-theme-grid'), '外观页主题选择器未出现');
  const ok = await conn.evaluate(`(() => {
    const cards = [...document.querySelectorAll('.tw-theme-card')];
    const el = cards.find(c => (c.querySelector('.tw-theme-card-name')?.childNodes[0]?.textContent || '').trim() === ${JSON.stringify(name)});
    if (!el) return false; el.click(); return true;
  })()`);
  if (!ok) throw new Error(`外观页找不到主题卡片「${name}」`);
  await until(async () => (await conn.evaluate(`document.documentElement.dataset.theme`)) === themeId,
    `切主题 ${themeId} 未生效`);
  await closeSettings(conn);
  await sleep(250);
}

/** 走顶栏「背景」面板的下拉切主题（另一条真实入口，写作页专用） */
export async function pickThemeViaBackground(conn, themeId) {
  if (!(await clickTb(conn, '背景'))) throw new Error('顶栏「背景」按钮未找到');
  await until(() => conn.visible('.tw-bg-theme-select'), '背景面板主题下拉未出现');
  await conn.evaluate(`(() => {
    const el = document.querySelector('.tw-bg-theme-select');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, ${JSON.stringify(themeId)});
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await until(async () => (await conn.evaluate(`document.documentElement.dataset.theme`)) === themeId,
    `背景面板切主题 ${themeId} 未生效`);
  await conn.evaluate(`document.querySelector('.tw-pop-head .tw-icon-btn')?.click(); true`);
  await sleep(250);
}

/** 读当前主题关键色槽的 computed 值（QA 断言用） */
export const readThemeSlots = (conn, slots) => conn.evaluate(`(() => {
  const cs = getComputedStyle(document.documentElement);
  const out = { themeId: document.documentElement.dataset.theme };
  for (const k of ${JSON.stringify(slots)}) out[k] = cs.getPropertyValue(k).trim();
  return out;
})()`);

export { sleep };
