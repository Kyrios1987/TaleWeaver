// QA 追加实机验证（qa-140）：架构师审计的 5 条疑似问题 B1–B5。
// 与 1.4.0 回归结论分开记账：这里是审计发现的确认，不计入回归通过/失败。
//
// B1 简洁档面板残留：完整档开「校对」→ 设置→界面→简洁 → 面板是否还在、图标栏是否已无校对
// B2 右键粘贴置灰：外部剪贴板有文字时右键「粘贴」是否可点、点了是否真插入
// B3 清除标记被自动高亮复原：选中自动高亮人名 → 清除标记 → 停手 1.2s 看是否回来
// B4 校对 AI 模式勾选无效：取消全部勾选后 AI 提示词是否仍固定三段（无 Key 时静态确认）
// B5 导图标记伏笔输入框无效：大纲导图节点右键「标记伏笔」→ 输入文字保存 → 文字是否被丢弃
//
// ⚠️ 1.5.0 起本脚本的 B3 / B5 段已【口径过时，判定不可采信】：
//   · B5：1.5.0 把「标记伏笔」改为**直接打标、不再弹输入框**
//     （OutlineStudio.tsx:256 applyMark("foreshadow","",menu.nodeId)，节点文字即伏笔内容）。
//     本脚本仍等 `.os-prompt input`，必然抛「B5 伏笔输入弹窗未出现」——那是探针过时，不是产品缺陷。
//   · B3：本脚本只比「清除前后 span 数量」，而 1.5.0 的排除名单是**按处生效**
//     （同名别处仍应被标，这是正确行为），数量比较会把它误判成「复原」。
//   → B3 / B5 的 1.5.0 权威判定请用 **tests/qa-b3b5-verify-150.mjs**（按位置逐处判定 +
//     直读 localStorage tw.autoMarkExcluded 名单真值 + 伏笔/批注/状态三档分别验落盘）。
//   本脚本的 B1 / B2 / B4 段仍然有效，可继续用于回归。
//
// 双隔离铁律：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER。
// 用法：node tests/qa-audit-followup-140.mjs [exe]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const artifactsDir = resolve(fileURLToPath(new URL('.', import.meta.url)), 'artifacts');
mkdirSync(artifactsDir, { recursive: true });
const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-audit-'));
const probe = createServer();
await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
const port = probe.address().port;
await new Promise(res => probe.close(res));
const exe = process.argv[2] ?? resolve('src-tauri/target/release/taleweaver.exe');
const app = spawn(exe, [], {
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

const sockets = [];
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
    if (result.exceptionDetails) {
      const ex = result.exceptionDetails;
      const detail = ex.exception?.description ?? ex.exception?.value ?? ex.exception ?? ex.text;
      throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
    }
    return result.result.value;
  };
  const conn = { ws, send, evaluate };
  sockets.push(conn);
  return conn;
}
const raw = JSON.stringify;
const results = [];
const record = (id, verdict, detail) => { results.push({ id, verdict, detail }); console.log(`${id} ${verdict}：${detail}`); };

try {
  const target = await until(async () => {
    if (app.exitCode !== null) throw new Error(`应用退出 ${app.exitCode}`);
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl);
  }, '连不上窗口', 25000);
  const main = await connect(target.webSocketDebuggerUrl);
  const { send, evaluate } = main;
  const ipc = (method, path, body = null) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${raw(method)}, path: ${raw(path)}, body: ${raw(body)} })`);
  const visible = selector => evaluate(`[...document.querySelectorAll(${raw(selector)})].some(el => el.getClientRects().length > 0)`);
  const waitVisible = selector => until(() => visible(selector), `界面未显示 ${selector}`);
  const screenshot = async name => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    const file = join(artifactsDir, `audit-followup-140-${name}.png`);
    writeFileSync(file, Buffer.from(data, 'base64'));
    console.log(`截图：${file}`);
  };
  await send('Runtime.enable');
  await send('Page.bringToFront');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const errors = [];
  main.ws.addEventListener('message', ev => {
    const p = JSON.parse(ev.data);
    if (p.method === 'Runtime.exceptionThrown') {
      const d = p.params?.exceptionDetails;
      errors.push(d?.exception?.description ?? d?.text ?? 'unknown');
    }
  });

  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.onboarding, .bookshelf'))`), '应用未就绪');
  if (await visible('.onboarding')) {
    await evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
  }
  await waitVisible('.bookshelf');

  // 种子：单章正文含人名「阿福」（触发自动高亮）+ 一处错别字（供本地校对）
  const proj = await ipc('POST', '/projects', { type: 'novel', title: '审计追加验证' });
  const pid = proj.id;
  const det = await ipc('GET', `/projects/${pid}`);
  const doc = det.documents[0].id;
  const gen = (await ipc('GET', `/projects/${pid}/documents/${doc}`)).generation;
  const seedLines = ['阿福走进大厅，四下张望。', '他觉的这件事有些蹊跷。', '阿福又看了一遍。'];
  await ipc('PUT', `/projects/${pid}/documents/${doc}/work`, {
    generation: gen, operationId: randomUUID(),
    document: { schema_version: 1, document_id: doc, nodes: seedLines.map((t, i) => ({ id: `p${i}`, type: 'paragraph', content: [{ text: t }] })) },
  });
  await ipc('PUT', `/projects/${pid}/planning`, { generation: 0, content: {
    characterCategories: [{ id: 'ca', name: '主角', color: '#4E8FA3', highlight: true }],
    characters: [{ id: 'c1', name: '阿福', categoryId: 'ca', aliases: [] }],
    settingCategories: [], settings: [],
    outline: { total: '<p>开端</p><p>结局</p>', chapters: { [doc]: '<p>第一章要点</p>' },
      trees: { total: [
        { id: 'n-a', text: '开端', children: [{ id: 'n-a1', text: '引入人物', children: [], marks: [] }], marks: [] },
        { id: 'n-b', text: '结局', children: [], marks: [] },
      ], [`c:${doc}`]: [{ id: 'n-d', text: '第一章要点', children: [], marks: [] }] } },
  } });
  await send('Page.reload');
  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.bookshelf, .tab-home'))`), '重载未就绪');
  if (await visible('.tab-home')) await evaluate(`document.querySelector('.tab-home').click()`);
  await waitVisible('.bookshelf');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('审计追加验证')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await until(() => evaluate(`(document.querySelector('.editor-content .ProseMirror')?.textContent ?? '').includes('阿福走进大厅')`), '正文未加载');
  await sleep(1200);

  const openSettings = async tabLabel => {
    await evaluate(`(() => {
      const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
      [...(writer ?? document).querySelectorAll('button.tb')].find(b => b.title.startsWith('设置')).click();
    })()`);
    await until(() => visible('.tw-modal.tw-settings'), '设置弹窗未打开');
    await evaluate(`[...document.querySelectorAll('.tw-settings-tab')].find(b => b.textContent.trim() === ${raw(tabLabel)}).click()`);
    await sleep(300);
  };
  const closeSettings = () => evaluate(`document.querySelector('.tw-modal.tw-settings .tw-modal-head .tw-icon-btn')?.click()`);
  const railTitles = () => evaluate(`(() => {
    const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
    return [...(writer ?? document).querySelectorAll('.rail-btn')].filter(b => b.getClientRects().length > 0).map(b => b.title);
  })()`);
  const clickRail = label => evaluate(`(() => {
    const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
    const b = [...(writer ?? document).querySelectorAll('.rail-btn')].find(x => x.title === ${raw(label)} && x.getClientRects().length > 0);
    if (!b) return false; b.click(); return true;
  })()`);

  // ================= B1 简洁档面板残留 =================
  await openSettings('界面');
  assert.ok(await evaluate(`(() => {
    const b = [...document.querySelectorAll('.tw-seg-btn')].find(x => x.textContent.trim() === '完整');
    if (!b) return false; b.click(); return true;
  })()`), 'B1 找不到完整档按钮');
  await sleep(400);
  await closeSettings();
  await sleep(300);
  assert.ok(await clickRail('校对'), 'B1 完整档图标栏没有校对入口');
  await until(() => evaluate(`Boolean(document.querySelector('.panel .proofread')?.getClientRects().length)`), 'B1 校对面板未打开');
  const b1Before = { railHasProofread: (await railTitles()).includes('校对'), panelOpen: await visible('.panel .proofread') };
  await openSettings('界面');
  assert.ok(await evaluate(`(() => {
    const b = [...document.querySelectorAll('.tw-seg-btn')].find(x => x.textContent.trim() === '简洁');
    if (!b) return false; b.click(); return true;
  })()`), 'B1 找不到简洁档按钮');
  await sleep(500);
  await closeSettings();
  await sleep(600);
  const b1After = {
    railHasProofread: (await railTitles()).includes('校对'),
    panelOpen: await visible('.panel .proofread'),
    panelTitle: await evaluate(`document.querySelector('.panel .panel-title span')?.textContent ?? null`),
    railTitles: await railTitles(),
  };
  await screenshot('b1-simple-level-panel');
  record('B1', b1After.panelOpen && !b1After.railHasProofread ? 'FAIL' : 'PASS',
    `完整档开校对=${JSON.stringify(b1Before)}；切简洁后=${JSON.stringify(b1After)}` +
    `（面板仍渲染但图标栏无入口 → 用户无法用图标栏关掉它，只能切回完整档；Writer.tsx:2813 渲染不查 uiLevel，2949 图标栏才查）`);
  // 复位到完整档，后续用例需要校对面板
  await openSettings('界面');
  await evaluate(`[...document.querySelectorAll('.tw-seg-btn')].find(x => x.textContent.trim() === '完整').click()`);
  await sleep(400);
  await closeSettings();
  await sleep(300);

  // ================= B4 校对 AI 模式勾选无效 =================
  if (!(await visible('.panel .proofread'))) await clickRail('校对');
  await until(() => visible('.panel .proofread'), 'B4 校对面板未打开');
  const b4Ai = await evaluate(`(() => {
    const p = document.querySelector('.panel .proofread');
    const aiBtn = [...p.querySelectorAll('.mode-btn')].find(b => b.textContent.includes('AI'));
    return { disabled: aiBtn?.disabled ?? null, title: aiBtn?.title ?? null };
  })()`);
  // 取消全部勾选
  await evaluate(`(() => {
    const p = document.querySelector('.panel .proofread');
    for (const cb of p.querySelectorAll('.check-row input[type=checkbox]')) if (cb.checked) cb.click();
  })()`);
  await sleep(300);
  const b4Checks = await evaluate(`[...document.querySelectorAll('.panel .proofread .check-row input[type=checkbox]')].map(c => c.checked)`);
  // 本地模式对照：全不勾 → 开始校对应无结果（证明 checks 对本地有效）
  await evaluate(`[...document.querySelectorAll('.panel .proofread button')].find(b => b.textContent.trim() === '开始校对')?.click()`);
  await sleep(400);
  const b4Local = await evaluate(`(() => {
    const p = document.querySelector('.panel .proofread');
    return { items: p.querySelectorAll('.proof-item').length, empty: Boolean(p.querySelector('.empty-mini')) };
  })()`);
  await screenshot('b4-proofread-checks');
  record('B4', b4Ai.disabled ? 'PASS(受限)' : 'FAIL',
    `AI 模式按钮 disabled=${b4Ai.disabled}（title=${b4Ai.title}）→ 本机未接入 AI，无法真跑 AI 校对；` +
    `静态确认 ProofreadPanel.tsx:88-96 runAi 的 prompt 是固定三段字符串，完全不读 checks（只有 runLocal 用 checks，第 45-51 行）。` +
    `本地模式对照：全不勾选后点开始校对 → ${JSON.stringify(b4Local)}（勾选对本地有效）。勾选态=${JSON.stringify(b4Checks)}`);

  // ================= B3 清除标记被自动高亮复原 =================
  await clickRail('校对'); // 关面板，正文区更宽
  await sleep(400);
  const autoBefore = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    return [...ed.querySelectorAll('span[data-mark="character"]')].map(el => ({ text: el.textContent, label: el.getAttribute('data-label'), format: el.getAttribute('data-hlformat') }));
  })()`);
  const b3 = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    const span = [...ed.querySelectorAll('span[data-mark="character"]')].find(el => el.getAttribute('data-label') === '阿福');
    if (!span) return { ok: false, why: 'no-auto-mark' };
    ed.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(span);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    if (!sel.toString()) return { ok: false, why: 'empty-selection' };
    const r = range.getBoundingClientRect();
    span.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, buttons: 2,
      clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2) }));
    return { ok: true, selected: sel.toString() };
  })()`);
  assert.ok(b3.ok, `B3 造选区失败：${JSON.stringify(b3)}`);
  await until(() => visible('.em-menu'), 'B3 右键菜单未出现');
  assert.ok(await evaluate(`(() => {
    const b = [...document.querySelectorAll('.em-menu .em-item')].find(x => x.textContent.includes('清除标记'));
    if (!b || b.disabled) return false; b.click(); return true;
  })()`), 'B3「清除标记」不可用');
  const b3Immediate = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    return [...ed.querySelectorAll('span[data-mark="character"]')].map(el => el.textContent);
  })()`);
  await sleep(1500); // 超过 350ms 重标防抖
  const b3Later = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    return [...ed.querySelectorAll('span[data-mark="character"]')].map(el => ({ text: el.textContent, format: el.getAttribute('data-hlformat') }));
  })()`);
  await screenshot('b3-clear-mark-restored');
  // ⚠️ 口径过时：数量比较无法区分「本处复原」与「同名别处仍标（正确行为）」。
  // 1.5.0 权威判定见 tests/qa-b3b5-verify-150.mjs。这里只记录原始取证，判定标为「口径过时」。
  const restored = b3Later.length >= autoBefore.length;
  record('B3', '口径过时(见 qa-b3b5-verify-150)',
    `清除前自动标记=${JSON.stringify(autoBefore)}；清除瞬间=${JSON.stringify(b3Immediate)}；停手 1.5s 后=${JSON.stringify(b3Later)}；` +
    `按旧数量判据 would=${restored ? 'FAIL' : 'PASS'}，但 1.5.0 排除名单按处生效（同名别处仍标是正确的），` +
    `数量比较不成立 → 判定以 qa-b3b5-verify-150.mjs 的按位置判定为准`);

  // ================= B2 右键粘贴置灰 =================
  // 用 Windows 剪贴板写外部文字（clip.exe），模拟从记事本复制
  const { execFileSync } = await import('node:child_process');
  let clipboardSet = false;
  try {
    execFileSync('clip', { input: Buffer.from('外部剪贴板文字ABC', 'utf16le'), windowsHide: true });
    clipboardSet = true;
  } catch (e) { console.log(`B2 写系统剪贴板失败：${String(e).slice(0, 120)}`); }
  await sleep(300);
  const b2Probe = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus({ preventScroll: true });
    const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    let last = null, n; while ((n = walker.nextNode())) last = n;
    const range = document.createRange();
    range.setStart(last, last.textContent.length); range.collapse(true);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    const r = range.getBoundingClientRect();
    (last.parentElement ?? ed).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, buttons: 2,
      clientX: Math.round(r.x + 2), clientY: Math.round(r.y + r.height / 2) }));
    return { collapsed: sel.isCollapsed };
  })()`);
  await until(() => visible('.em-menu'), 'B2 右键菜单未出现');
  await sleep(600); // 等 clipboard.readText 的异步 then
  const b2State = await evaluate(`(() => {
    const b = [...document.querySelectorAll('.em-menu .em-item')].find(x => x.textContent.includes('粘贴'));
    return { found: Boolean(b), disabled: b?.disabled ?? null };
  })()`);
  const b2Read = await evaluate(`navigator.clipboard.readText().then(t => ({ ok: true, text: t.slice(0, 40) })).catch(e => ({ ok: false, err: String(e).slice(0, 160) }))`);
  const b2Perm = await evaluate(`navigator.permissions?.query({ name: 'clipboard-read' }).then(p => p.state).catch(e => 'query-failed: ' + String(e).slice(0, 80))`);
  let b2Pasted = null;
  if (b2State.found && !b2State.disabled) {
    const before = await evaluate(`document.querySelector('.editor-content .ProseMirror').textContent`);
    await evaluate(`[...document.querySelectorAll('.em-menu .em-item')].find(x => x.textContent.includes('粘贴')).click()`);
    await sleep(700);
    const after = await evaluate(`document.querySelector('.editor-content .ProseMirror').textContent`);
    b2Pasted = after.includes('外部剪贴板文字ABC') || after !== before;
  }
  await screenshot('b2-paste-menu');
  record('B2', b2State.disabled ? 'FAIL' : 'PASS',
    `系统剪贴板已写外部文字=${clipboardSet}；右键「粘贴」disabled=${b2State.disabled}；` +
    `页内 clipboard.readText=${JSON.stringify(b2Read)}；clipboard-read 权限=${JSON.stringify(b2Perm)}；点击后正文变化=${b2Pasted}` +
    `（EditorMenu.tsx:146 用 readText 结果决定 hasCopy，读失败即置灰）`);
  await evaluate(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
  await sleep(200);

  // ================= B5 导图标记伏笔输入框无效 =================
  assert.ok(await clickRail('大纲'), 'B5 图标栏没有大纲入口');
  await until(() => visible('.tw-panel.outline'), 'B5 大纲面板未打开');
  assert.ok(await evaluate(`(() => {
    const panel = [...document.querySelectorAll('.tw-panel.outline')].find(p => p.getClientRects().length > 0);
    const b = [...(panel ?? document).querySelectorAll('.tw-list-control button')].find(x => x.title === '在独立窗口中打开此面板');
    if (!b) return false; b.click(); return true;
  })()`), 'B5 大纲面板没有独立窗按钮');
  await sleep(1200);
  const winTarget = await until(async () => {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl && i.url.includes('view=panel') && i.url.includes('tool=outline'));
  }, 'B5 大纲独立窗未打开', 15000);
  const win = await connect(winTarget.webSocketDebuggerUrl);
  await win.send('Runtime.enable');
  await win.send('Page.bringToFront');
  await win.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await until(() => win.evaluate(`Boolean(document.querySelector('.os-mm svg')?.getClientRects().length)`), 'B5 导图未渲染');
  await sleep(1500);
  // 右键一个非根节点：库把节点渲染在 foreignObject 里，取含「引入人物」的最内层元素
  // 先确认当前选中的是哪棵树（默认会跟随当前章 c:<docId>，不是总纲），
  // 右键节点必须取自这棵树，否则拿总纲节点文字找不到 / 打错树。
  const b5SelectedTitle = await win.evaluate(`document.querySelector('.os-title')?.textContent ?? null`);
  const b5NodeTexts = await win.evaluate(`(() => {
    const box = document.querySelector('.os-mm');
    const set = new Set();
    for (const el of box.querySelectorAll('*')) {
      const t = el.textContent.trim();
      if (t && t.length <= 12 && el.children.length === 0) set.add(t);
    }
    return [...set];
  })()`);
  console.log(`B5 当前树=${b5SelectedTitle}；导图节点文字=${JSON.stringify(b5NodeTexts)}`);
  // 右键目标节点：优先取「当前选中树」里的叶子文字，避免打到别的树的同名节点
  const b5CurTreeTexts = await win.evaluate(`(() => {
    const rows = [...document.querySelectorAll('.tw-list-area *')].filter(el => el.children.length === 0 && el.textContent.trim());
    return rows.map(el => el.textContent.trim()).slice(0, 30);
  })()`);
  console.log(`B5 目录区文字=${JSON.stringify(b5CurTreeTexts)}`);
  const B5_NODE = b5NodeTexts.find(t => t !== b5SelectedTitle) ?? b5NodeTexts[0];
  const B5_NODE2 = b5NodeTexts.find(t => t !== b5SelectedTitle && t !== B5_NODE) ?? B5_NODE;
  const nodeRect = await win.evaluate(`(() => {
    const box = document.querySelector('.os-mm');
    const cands = [...box.querySelectorAll('*')].filter(el => el.textContent.trim() === ${raw(B5_NODE)} && el.getClientRects().length > 0);
    const el = cands[cands.length - 1];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), tag: el.tagName };
  })()`);
  assert.ok(nodeRect, `B5 找不到节点「${B5_NODE}」`);
  const rightClickNode = async rect => {
    await win.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'right', buttons: 2, clickCount: 1 });
    await win.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'right', buttons: 0, clickCount: 1 });
    return until(() => win.evaluate(`Boolean(document.querySelector('.tw-menu')?.getClientRects().length)`), '节点右键菜单未出现', 6000).catch(() => null);
  };
  assert.ok(await rightClickNode(nodeRect), 'B5 节点右键菜单未出现');
  const b5Menu = await win.evaluate(`[...document.querySelectorAll('.tw-menu .tw-menu-item')].map(x => x.textContent.trim())`);
  // 根节点菜单里没有「标记伏笔」；有则说明是非根节点。
  // 另取「伏笔回收」弹窗里的当前节点文字，交叉确认右键命中的 nodeId 有效。
  const b5NodeIdentity = await win.evaluate(`(() => {
    const it = [...document.querySelectorAll('.tw-menu .tw-menu-item')].find(x => x.textContent.includes('伏笔回收'));
    if (!it) return { hasRecover: false };
    it.click();
    return { hasRecover: true };
  })()`);
  if (b5NodeIdentity.hasRecover) {
    await sleep(500);
    const hint = await win.evaluate(`document.querySelector('.os-recover .tw-set-hint')?.textContent ?? null`);
    console.log(`B5 右键命中节点交叉确认（回收弹窗提示）：${hint}`);
    await win.evaluate(`document.querySelector('.tw-modal-head .tw-icon-btn')?.click()`);
    await sleep(300);
    assert.ok(await rightClickNode(nodeRect), 'B5 交叉确认后重开菜单失败');
  }
  console.log(`B5 右键目标=${B5_NODE}（rect=${JSON.stringify(nodeRect)}）；菜单=${JSON.stringify(b5Menu)}`);
  // ===== 主路径：导图节点右键「标记伏笔」→ 输入 → 保存 =====
  assert.ok(await win.evaluate(`(() => {
    const it = [...document.querySelectorAll('.tw-menu .tw-menu-item')].find(x => x.textContent.includes('标记伏笔'));
    if (!it) return false; it.click(); return true;
  })()`), 'B5 菜单里没有「标记伏笔」');
  // ⚠️ 1.5.0 口径变更：伏笔改为直接打标、不弹输入框。本脚本后续 B5 分层探针全部依赖
  // 输入框，已不适用 → 在此明确止步并给出指引，不再抛错误导判定。
  await sleep(1400);
  const b5NewTree = JSON.stringify((await ipc('GET', `/projects/${pid}/planning`)).content.outline?.trees ?? {});
  const b5NewOk = b5NewTree.includes('"foreshadow"');
  record('B5', b5NewOk ? 'PASS(新口径)' : 'FAIL',
    `1.5.0 口径：「标记伏笔」直接打标、不弹输入框（节点文字即伏笔内容）→ 伏笔落库=${b5NewOk}。` +
    `本脚本原有的输入框 / 分层 A–H 探针均为 1.4.0 口径，已停用；` +
    `伏笔 mark.text 回填、批注 / 状态弹窗输入落库、关窗幸存等完整判定见 tests/qa-b3b5-verify-150.mjs`);
  console.log(`前端未捕获异常（主窗）=${JSON.stringify(errors.slice(0, 3))}`);
  console.log(`汇总：${results.map(r => `${r.id}=${r.verdict}`).join('，')}`);
  // ↑ 1.5.0 口径闸门：上面已给出 B5 新口径判定并收尾。
  // 下面整段是 1.4.0 的输入框 / 分层 A–H 探针，永久停用（口径已变，跑了只会假红）。
  if (false) {
  await until(() => win.evaluate(`Boolean(document.querySelector('.os-prompt input')?.getClientRects().length)`), 'B5 伏笔输入弹窗未出现');
  const b5PromptMeta = await win.evaluate(`(() => {
    const i = document.querySelector('.os-prompt input');
    return { placeholder: i.placeholder, title: document.querySelector('.tw-modal-head span')?.textContent ?? null };
  })()`);
  const MARK_TEXT = '这里埋一个玉佩的坑';
  await win.evaluate(`(() => {
    const i = document.querySelector('.os-prompt input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(i, ${raw(MARK_TEXT)});
    i.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(() => win.evaluate(`document.querySelector('.os-prompt input')?.value === ${raw(MARK_TEXT)}`), 'B5 输入未生效');
  writeFileSync(join(artifactsDir, 'audit-followup-140-b5-input.png'), Buffer.from((await win.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  // 取证：谁挡住了「保存」按钮？（MiniModal 的 mask onMouseDown=onClose，
  // 若上层有透明遮罩，点击会先关弹窗，保存永远不触发）
  const b5HitTest = await win.evaluate(`(() => {
    const b = [...document.querySelectorAll('.os-prompt button')].find(x => x.textContent.trim() === '保存');
    const r = b.getBoundingClientRect();
    const cx = Math.round(r.x + r.width / 2), cy = Math.round(r.y + r.height / 2);
    const top = document.elementFromPoint(cx, cy);
    const stack = document.elementsFromPoint(cx, cy).slice(0, 6).map(el => el.tagName + '.' + (el.className || ''));
    return { rect: { x: r.x, y: r.y, w: r.width, h: r.height }, cx, cy,
      topIsSaveBtn: top === b, top: top ? top.tagName + '.' + (top.className || '') + '|' + (top.textContent || '').slice(0, 20) : null, stack };
  })()`);
  console.log(`B5 保存按钮命中测试：${JSON.stringify(b5HitTest)}`);
  // 事件级取证：保存按钮上到底有没有收到 click / mousedown？
  await win.evaluate(`(() => {
    window.__ev = [];
    const b = [...document.querySelectorAll('.os-prompt button')].find(x => x.textContent.trim() === '保存');
    for (const t of ['mousedown', 'mouseup', 'click']) {
      b.addEventListener(t, e => window.__ev.push(t + '@btn'), true);
      document.addEventListener(t, e => window.__ev.push(t + '@doc:' + (e.target.tagName || '') + '.' + (e.target.className || '')), true);
    }
  })()`);
  const b5SaveBtn = await win.evaluate(`(() => {
    const btns = [...document.querySelectorAll('.os-prompt button')];
    const b = btns.find(x => x.textContent.trim() === '保存');
    return { found: Boolean(b), all: btns.map(x => x.textContent.trim()), disabled: b?.disabled ?? null };
  })()`);
  console.log(`B5 保存按钮取证：${JSON.stringify(b5SaveBtn)}`);
  // 先用 Enter 提交（input onKeyDown: Enter → applyMark），排除点击链路干扰。
  // 注意：CDP Input.dispatchKeyEvent 在独立窗里可能不落到目标元素（实测 activeElement=BODY），
  // 所以这里同时在页内派发一次原生 keydown（bubbles，React onKeyDown 能收到）。
  await win.evaluate(`(() => {
    const i = document.querySelector('.os-prompt input');
    i.focus();
    i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  })()`);
  await win.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await win.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await sleep(600);
  const b5AfterEnter = await win.evaluate(`(() => ({
    promptStillOpen: Boolean(document.querySelector('.os-prompt')),
    marks: [...document.querySelectorAll('.os-node-mark')].map(el => el.className),
    graphText: (document.querySelector('.os-mm')?.textContent ?? '').slice(0, 160),
  }))()`);
  await sleep(1200);
  const b5EnterTree = JSON.stringify((await ipc('GET', `/projects/${pid}/planning`)).content.outline?.trees ?? {});
  console.log(`B5 Enter 提交：UI=${JSON.stringify(b5AfterEnter)}；含伏笔标记=${b5EnterTree.includes('"foreshadow"')}；含输入文字=${b5EnterTree.includes(MARK_TEXT)}`);
  // 若 Enter 已提交成功，后面点击探针会因弹窗已关而失败 → 重新打开一次
  if (!b5AfterEnter.promptStillOpen) {
    assert.ok(await rightClickNode(nodeRect), 'B5 Enter 后重开右键菜单失败');
    await win.evaluate(`[...document.querySelectorAll('.tw-menu .tw-menu-item')].find(x => x.textContent.includes('标记伏笔')).click()`);
    await until(() => win.evaluate(`Boolean(document.querySelector('.os-prompt input')?.getClientRects().length)`), 'B5 重开输入弹窗失败');
    await win.evaluate(`(() => {
      const i = document.querySelector('.os-prompt input');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(i, ${raw(MARK_TEXT)});
      i.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(300);
  }
  // 用真实鼠标点「保存」（合成 .click() 可能被 MiniModal 的 mousedown 关闭链路干扰）
  const saveRect = await win.evaluate(`(() => {
    const b = [...document.querySelectorAll('.os-prompt button')].find(x => x.textContent.trim() === '保存');
    const r = b.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  await win.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: saveRect.x, y: saveRect.y, button: 'left', buttons: 1, clickCount: 1 });
  await win.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: saveRect.x, y: saveRect.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(500);
  const b5AfterSaveUi = await win.evaluate(`(() => ({
    promptStillOpen: Boolean(document.querySelector('.os-prompt')),
    inputValue: document.querySelector('.os-prompt input')?.value ?? null,
    marks: [...document.querySelectorAll('.os-node-mark')].map(el => el.className),
    graphText: (document.querySelector('.os-mm')?.textContent ?? '').slice(0, 160),
    saveAlert: document.querySelector('.save-alert span')?.textContent ?? null,
  }))()`);
  console.log(`B5 点保存后即时 UI：${JSON.stringify(b5AfterSaveUi)}`);
  console.log(`B5 事件流水：${JSON.stringify(await win.evaluate(`window.__ev`))}`);
  await sleep(1500);
  const b5Planning = await ipc('GET', `/projects/${pid}/planning`);
  const b5Tree = JSON.stringify(b5Planning.content.outline?.trees ?? {});
  const b5HasForeshadow = b5Tree.includes('"foreshadow"');
  const b5HasText = b5Tree.includes(MARK_TEXT);
  console.log(`B5 主路径落库：含伏笔标记=${b5HasForeshadow}；含输入文字=${b5HasText}；树=${b5Tree.slice(0, 420)}`);
  writeFileSync(join(artifactsDir, 'audit-followup-140-b5-after-save.png'), Buffer.from((await win.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await win.evaluate(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
  await sleep(300);
  // 分层取证 A：文本模式行右键（不经导图库的 uid 映射），同样操作看是否落库
  const textModeProbe = async (nodeText, markLabel, text) => {
    await win.evaluate(`[...document.querySelectorAll('.os-mode button')].find(b => b.textContent.includes('文本模式')).click()`);
    await sleep(700);
    const ok = await win.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.os-row')];
      const row = rows.find(r => r.querySelector('.os-row-input')?.value === ${raw(nodeText)});
      if (!row) return { ok: false, rows: rows.map(r => r.querySelector('.os-row-input')?.value) };
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, buttons: 2,
        clientX: Math.round(r.x + 30), clientY: Math.round(r.y + r.height / 2) }));
      return { ok: true };
    })()`);
    if (!ok.ok) return { ok: false, diag: ok };
    const menuOk = await until(() => win.evaluate(`Boolean(document.querySelector('.tw-menu')?.getClientRects().length)`), '文本模式右键菜单未出现', 5000).catch(() => null);
    if (!menuOk) return { ok: false, diag: 'no-menu' };
    const clicked = await win.evaluate(`(() => {
      const items = [...document.querySelectorAll('.tw-menu .tw-menu-item')];
      const it = items.find(x => x.textContent.includes(${raw(markLabel)}));
      if (!it) return { ok: false, items: items.map(x => x.textContent.trim()) };
      it.click(); return { ok: true };
    })()`);
    if (!clicked.ok) return { ok: false, diag: clicked };
    const promptOk = await until(() => win.evaluate(`Boolean(document.querySelector('.os-prompt input')?.getClientRects().length)`), '输入弹窗未出现', 5000).catch(() => null);
    if (!promptOk) return { ok: false, diag: 'no-prompt' };
    await win.evaluate(`(() => {
      const i = document.querySelector('.os-prompt input');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(i, ${raw(text)});
      i.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    // 与主路径同法：真实鼠标点保存
    const sr = await win.evaluate(`(() => {
      const b = [...document.querySelectorAll('.os-prompt button')].find(x => x.textContent.trim() === '保存');
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`);
    await win.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sr.x, y: sr.y, button: 'left', buttons: 1, clickCount: 1 });
    await win.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: sr.x, y: sr.y, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(1400);
    const uiRight = await win.evaluate(`(() => ({
      marks: [...document.querySelectorAll('.os-node-mark')].map(el => ({ cls: el.className, title: el.title })),
      alert: document.querySelector('.save-alert span')?.textContent ?? null,
      inputValue: document.querySelector('.os-prompt input')?.value ?? null,
      promptStillOpen: Boolean(document.querySelector('.os-prompt')),
    }))()`);
    await sleep(1600);
    const p = await ipc('GET', `/projects/${pid}/planning`);
    const tree = JSON.stringify(p.content.outline?.trees ?? {});
    return { ok: true, hasText: tree.includes(text), hasMarkType: tree.includes('"comment"') || tree.includes('"foreshadow"'), uiRight, tree: tree.slice(0, 400) };
  };
  // 分层 A 前先清掉还开着的右键菜单（否则后续右键被旧菜单吞掉）
  await win.evaluate(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
  await sleep(300);
  const b5TextMode = await textModeProbe(B5_NODE, '标记批注', '文本模式批注QQQ');
  console.log(`B5 分层A（文本模式行右键标记批注）：${JSON.stringify(b5TextMode)}`);
  // 分层 A2：文本模式行右键 →「标记伏笔」→ 输入 → 真实鼠标点保存
  // （文本模式的 nodeId 直接来自树，不经导图库 uid 映射，可排除命中问题）
  const b5TextForeshadow = await textModeProbe(B5_NODE, '标记伏笔', '文本模式伏笔WWW');
  console.log(`B5 分层A2（文本模式行右键标记伏笔）：${JSON.stringify(b5TextForeshadow)}`);
  await win.evaluate(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
  await sleep(300);
  // 分层B：文本模式改节点文字 → 是否落库（区分「整棵树的写入通路坏了」还是「只有标记坏了」）
  await win.evaluate(`[...document.querySelectorAll('.os-mode button')].find(b => b.textContent.includes('文本模式')).click()`);
  await sleep(600);
  const renameOk = await win.evaluate(`(() => {
    const i = [...document.querySelectorAll('.os-row-input')].find(x => x.value === ${raw(B5_NODE)});
    if (!i) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(i, '改名验证ZZZ');
    i.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await sleep(1400);
  const b5Rename = renameOk
    ? JSON.stringify((await ipc('GET', `/projects/${pid}/planning`)).content.outline?.trees ?? {}).includes('改名验证ZZZ')
    : null;
  console.log(`B5 分层B（文本模式改节点文字）落库=${b5Rename}`);
  // 分层 D：「＋ 新建」节点弹窗同样用 MiniModal + 保存按钮 —— 若它也不生效，
  // 说明是 MiniModal 提交链路的共性问题，而不是伏笔分支独有。
  await win.evaluate(`document.querySelector('.os-new')?.click()`);
  const newNodePrompt = await until(() => win.evaluate(`Boolean(document.querySelector('.tw-modal-body input')?.getClientRects().length)`), '新建节点弹窗未出现', 5000).catch(() => null);
  let b5NewNode = null;
  if (newNodePrompt) {
    await win.evaluate(`(() => {
      const i = document.querySelector('.tw-modal-body input');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(i, '新建节点验证NNN');
      i.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(300);
    const btns = await win.evaluate(`[...document.querySelectorAll('.tw-modal-body button')].map(b => b.textContent.trim())`);
    const nr = await win.evaluate(`(() => {
      const b = [...document.querySelectorAll('.tw-modal-body button')].find(x => x.textContent.trim() === '新建');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: b.textContent.trim() };
    })()`);
    if (nr) {
      await win.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: nr.x, y: nr.y, button: 'left', buttons: 1, clickCount: 1 });
      await win.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: nr.x, y: nr.y, button: 'left', buttons: 0, clickCount: 1 });
      await sleep(1500);
      b5NewNode = {
        buttons: btns, clicked: nr.label,
        persisted: JSON.stringify((await ipc('GET', `/projects/${pid}/planning`)).content.outline?.trees ?? {}).includes('新建节点验证NNN'),
        modalStillOpen: await win.evaluate(`Boolean(document.querySelector('.tw-modal'))`),
      };
    } else b5NewNode = { buttons: btns, clicked: null };
  }
  console.log(`B5 分层D（＋新建节点弹窗保存）=${JSON.stringify(b5NewNode)}`);
  // 分层 E：怀疑 CDP 鼠标坐标与独立窗 CSS 视口有偏移（DPI 缩放）→
  // 改用键盘 Enter 提交「新建节点」，若成功即证明前面点击类失败是探针坐标问题。
  await win.evaluate(`document.querySelector('.tw-modal-head .tw-icon-btn')?.click()`);
  await sleep(400);
  await win.evaluate(`document.querySelector('.os-new')?.click()`);
  const ePrompt = await until(() => win.evaluate(`Boolean(document.querySelector('.tw-modal-body input')?.getClientRects().length)`), '分层E 弹窗未出现', 5000).catch(() => null);
  let b5EnterNew = null;
  if (ePrompt) {
    await win.evaluate(`(() => {
      const i = document.querySelector('.tw-modal-body input');
      i.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(i, '键盘新建验证KKK');
      i.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(300);
    await win.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await win.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await sleep(1500);
    b5EnterNew = {
      persisted: JSON.stringify((await ipc('GET', `/projects/${pid}/planning`)).content.outline?.trees ?? {}).includes('键盘新建验证KKK'),
      modalStillOpen: await win.evaluate(`Boolean(document.querySelector('.tw-modal'))`),
      activeEl: await win.evaluate(`document.activeElement.tagName + '.' + (document.activeElement.className || '')`),
    };
  }
  console.log(`B5 分层E（键盘 Enter 新建节点）=${JSON.stringify(b5EnterNew)}`);
  // 视口 / DPI 取证：解释鼠标坐标是否可信
  console.log(`B5 独立窗视口=${JSON.stringify(await win.evaluate(`({ iw: window.innerWidth, ih: window.innerHeight, dpr: window.devicePixelRatio, ow: window.outerWidth, oh: window.outerHeight })`))}`);
  // 分层 F：坐标标定 —— 在页面里记录真实收到的 clientX/Y，与 CDP 发送值比对。
  // 若存在固定偏移（DPI 1.25），说明前面所有「点击保存无效」都是探针坐标问题。
  await win.evaluate(`(() => {
    window.__pts = [];
    document.addEventListener('mousedown', e => window.__pts.push({ x: e.clientX, y: e.clientY, target: e.target.tagName + '.' + (e.target.className || '') }), true);
  })()`);
  const calib = await win.evaluate(`(() => {
    const b = document.querySelector('.os-new');
    const r = b.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  await win.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: calib.x, y: calib.y, button: 'left', buttons: 1, clickCount: 1 });
  await win.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: calib.x, y: calib.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(400);
  const pts = await win.evaluate(`window.__pts`);
  console.log(`B5 分层F 坐标标定：发送=${JSON.stringify(calib)}；页面收到=${JSON.stringify(pts)}`);
  const dx = pts.length ? pts[pts.length - 1].x - calib.x : null;
  const dy = pts.length ? pts[pts.length - 1].y - calib.y : null;
  console.log(`B5 分层F 偏移=(${dx}, ${dy})`);
  await win.evaluate(`document.querySelector('.tw-modal-head .tw-icon-btn')?.click()`);
  await sleep(400);
  // 分层 G：用「＋新建」弹窗（已知键盘 Enter 可成功）标定点击是否等效
  await win.evaluate(`document.querySelector('.os-new')?.click()`);
  await until(() => win.evaluate(`Boolean(document.querySelector('.tw-modal-body input')?.getClientRects().length)`), '分层G 弹窗未出现');
  await win.evaluate(`(() => {
    const i = document.querySelector('.tw-modal-body input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(i, '点击新建验证CCC');
    i.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(300);
  const gr = await win.evaluate(`(() => {
    const b = [...document.querySelectorAll('.tw-modal-body button')].find(x => x.textContent.trim() === '新建');
    const r = b.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  await win.evaluate(`window.__pts.length = 0`);
  await win.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: gr.x, y: gr.y, button: 'left', buttons: 1, clickCount: 1 });
  await win.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: gr.x, y: gr.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(1500);
  console.log(`B5 分层G（点击「新建」按钮）：发送=${JSON.stringify(gr)}；收到=${JSON.stringify(await win.evaluate(`window.__pts`))}；落库=${JSON.stringify((await ipc('GET', `/projects/${pid}/planning`)).content.outline?.trees ?? {}).includes('点击新建验证CCC')}`);
  // 分层 H：坐标已证明无偏移、MiniModal 点击链路已证明可用 →
  // 回到「标记伏笔」弹窗，同一套点击手法再走一遍，并记录菜单 nodeId 是否有效。
  await win.evaluate(`document.querySelector('.tw-modal-head .tw-icon-btn')?.click()`);
  await sleep(400);
  await win.evaluate(`[...document.querySelectorAll('.os-mode button')].find(b => b.textContent.includes('导图'))?.click()`);
  await sleep(1200);
  const hRect = await win.evaluate(`(() => {
    const cands = [...document.querySelector('.os-mm').querySelectorAll('*')].filter(el => el.textContent.trim() === ${raw(B5_NODE2)} && el.getClientRects().length > 0);
    const el = cands[cands.length - 1];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  let b5Final = null;
  if (hRect && await rightClickNode(hRect)) {
    // 用真实鼠标点菜单项（此前用 .click() 合成，ContextMenu 的 onClick 里先 onClose() 再 onClick()，
    // setMenu(null) 会让 applyMark 读到 menu=null 直接 return —— 这是产品缺陷的关键嫌疑）
    const miRect = await win.evaluate(`(() => {
      const it = [...document.querySelectorAll('.tw-menu .tw-menu-item')].find(x => x.textContent.includes('标记伏笔'));
      if (!it) return null;
      const r = it.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`);
    if (miRect) {
      await win.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: miRect.x, y: miRect.y, button: 'left', buttons: 1, clickCount: 1 });
      await win.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: miRect.x, y: miRect.y, button: 'left', buttons: 0, clickCount: 1 });
      const hp = await until(() => win.evaluate(`Boolean(document.querySelector('.os-prompt input')?.getClientRects().length)`), '分层H 弹窗未出现', 5000).catch(() => null);
      if (hp) {
        const FINAL_TEXT = '最终伏笔文字FFF';
        await win.evaluate(`(() => {
          const i = document.querySelector('.os-prompt input');
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(i, ${raw(FINAL_TEXT)});
          i.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await sleep(300);
        const fr = await win.evaluate(`(() => {
          const b = [...document.querySelectorAll('.os-prompt button')].find(x => x.textContent.trim() === '保存');
          const r = b.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        })()`);
        await win.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fr.x, y: fr.y, button: 'left', buttons: 1, clickCount: 1 });
        await win.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: fr.x, y: fr.y, button: 'left', buttons: 0, clickCount: 1 });
        await sleep(1600);
        const tree = JSON.stringify((await ipc('GET', `/projects/${pid}/planning`)).content.outline?.trees ?? {});
        const hUi = await win.evaluate(`(() => ({
          promptStillOpen: Boolean(document.querySelector('.os-prompt')),
          inputValue: document.querySelector('.os-prompt input')?.value ?? null,
          menuStillOpen: Boolean(document.querySelector('.tw-menu')),
          modalCount: document.querySelectorAll('.tw-modal').length,
        }))()`);
        b5Final = { hasForeshadow: tree.includes('"foreshadow"'), hasText: tree.includes(FINAL_TEXT), ui: hUi, tree: tree.slice(0, 300) };
      } else b5Final = { diag: 'no-prompt' };
    } else b5Final = { diag: 'no-menu-item' };
  } else b5Final = { diag: 'no-menu' };
  console.log(`B5 分层H（全真实鼠标：右键节点→点菜单→输入→点保存）=${JSON.stringify(b5Final)}`);
  await win.evaluate(`document.querySelector('.tw-modal-head .tw-icon-btn')?.click()`);
  await sleep(300);
  // 分层C：主窗侧边栏大纲面板（非独立窗）改字是否落库 —— 排除独立窗专属问题
  const mainPanelRename = await evaluate(`(() => {
    const p = [...document.querySelectorAll('.tw-panel.outline')].find(x => x.getClientRects().length > 0);
    return { hasPanel: Boolean(p), html: (p?.textContent ?? '').slice(0, 120) };
  })()`);
  console.log(`B5 分层C（主窗大纲面板状态）=${JSON.stringify(mainPanelRename)}`);
  await win.evaluate(`[...document.querySelectorAll('.os-mode button')].find(b => b.textContent.includes('导图')).click()`);
  await sleep(1200);
  // 对照组：另一个节点用「标记批注」输入文字，验证「输入框→落库」通路对批注是通的
  await win.evaluate(`[...document.querySelectorAll('.os-mode button')].find(b => b.textContent.includes('导图')).click()`);
  await sleep(900);
  const rect2 = await win.evaluate(`(() => {
    const box = document.querySelector('.os-mm');
    const cands = [...box.querySelectorAll('*')].filter(el => el.textContent.trim() === ${raw(B5_NODE2)} && el.getClientRects().length > 0);
    const el = cands[cands.length - 1];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  let b5Control = null;
  console.log(`B5 对照组节点=${B5_NODE2}；rect=${JSON.stringify(rect2)}`);
  if (rect2) {
    await win.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect2.x, y: rect2.y, button: 'right', buttons: 2, clickCount: 1 });
    await win.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect2.x, y: rect2.y, button: 'right', buttons: 0, clickCount: 1 });
    const ctrlMenuOk = await until(() => win.evaluate(`Boolean(document.querySelector('.tw-menu')?.getClientRects().length)`), 'B5 对照组右键菜单未出现', 6000).catch(() => null);
    if (!ctrlMenuOk) {
      const diag = await win.evaluate(`(() => ({
        mode: [...document.querySelectorAll('.os-mode button')].map(b => b.textContent + ':' + b.className),
        mmText: (document.querySelector('.os-mm')?.textContent ?? '').slice(0, 120),
        modal: Boolean(document.querySelector('.tw-modal')),
      }))()`);
      console.log(`B5 对照组取证（菜单未出现）：${JSON.stringify(diag)}`);
    }
    if (ctrlMenuOk) {
    await win.evaluate(`[...document.querySelectorAll('.tw-menu .tw-menu-item')].find(x => x.textContent.includes('标记批注')).click()`);
    await until(() => win.evaluate(`Boolean(document.querySelector('.os-prompt input')?.getClientRects().length)`), 'B5 对照组输入弹窗未出现');
    const CTRL_TEXT = '对照批注文字XYZ';
    await win.evaluate(`(() => {
      const i = document.querySelector('.os-prompt input');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(i, ${raw(CTRL_TEXT)});
      i.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await win.evaluate(`[...document.querySelectorAll('.os-prompt button')].find(b => b.textContent.trim() === '保存').click()`);
    await sleep(1200);
    const p2 = await ipc('GET', `/projects/${pid}/planning`);
    b5Control = JSON.stringify(p2.content.outline?.trees ?? {}).includes(CTRL_TEXT);
    console.log(`B5 对照组（标记批注同样输入文字）落库=${b5Control}`);
    }
  }
  const b5Marks = await win.evaluate(`(() => {
    const rows = [...document.querySelectorAll('.os-mm')].map(x => x.textContent).join('|');
    return { graphText: rows.slice(0, 200) };
  })()`);
  // 文本模式看标记 title（伏笔标记渲染成「伏」，title = m.text || 默认标签）
  await win.evaluate(`[...document.querySelectorAll('.os-mode button')].find(b => b.textContent.includes('文本模式')).click()`);
  await sleep(600);
  const b5Titles = await win.evaluate(`[...document.querySelectorAll('.os-node-mark')].map(el => ({ cls: el.className, title: el.title, text: el.textContent }))`);
  const shotOut = await win.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(artifactsDir, 'audit-followup-140-b5-after-save.png'), Buffer.from(shotOut.data, 'base64'));
  const kept = b5HasText;
  record('B5', kept ? 'PASS' : 'FAIL',
    `弹窗标题=${b5PromptMeta.title}、输入框 placeholder=${JSON.stringify(b5PromptMeta.placeholder)}（伏笔档沿用「状态标签」提示）；` +
    `输入「${MARK_TEXT}」保存后：伏笔标记本身落库=${b5HasForeshadow}，输入文字落库=${kept}；` +
    `保存后即时 UI=${JSON.stringify(b5AfterSaveUi)}；` +
    `分层A 文本模式标记批注=${JSON.stringify(b5TextMode)}；分层B 文本模式改节点文字落库=${b5Rename}；` +
    `对照组导图标记批注输入文字落库=${b5Control}；文本模式标记 title=${JSON.stringify(b5Titles)}` +
    `（OutlineStudio.tsx:135-138 applyMark 伏笔分支只写 {type,resolved:false}，丢弃 text）`);
  console.log(`前端未捕获异常（主窗）=${JSON.stringify(errors.slice(0, 3))}`);
  console.log(`汇总：${results.map(r => `${r.id}=${r.verdict}`).join('，')}`);
  } // end if (false) —— 1.4.0 B5 旧探针段结束
} finally {
  for (const c of sockets) { try { c.ws.close(); } catch { /* ignore */ } }
  try { app.kill(); } catch { /* ignore */ }
  await sleep(800);
  try { rmSync(temporary, { recursive: true, force: true }); console.log('隔离目录已清理'); } catch { console.log('隔离目录清理失败（可忽略）'); }
}