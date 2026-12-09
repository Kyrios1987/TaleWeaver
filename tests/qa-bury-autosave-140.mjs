// QA 独立取证（qa-140，1.4.0）：右键「新建伏笔」后 400ms 自动保存是否落库。
//
// 现象（qa-independent-edge-140 的 B0 段复现多次）：埋坑后编辑器 DOM 已有
// foreshadow 标记，但 2.5s 内后端工作稿不含新伏笔 id；关标签才落盘。
// 本脚本把变量降到最少，逐项排除干扰：
//   S0 基线：纯打字（execCommand insertText）→ 是否 400ms 内 PUT 落库
//   S1 埋坑（无名单 / 无自动高亮 / 无既有标记）→ 是否落库
//   S2 埋坑 + 名单存在（自动高亮通路活着）→ 是否落库
//   S3 埋坑后继续打字 → 是否连带把伏笔一起落库（判断是否只是「不置脏」）
//   S4 埋坑后关标签 → 是否落库；重开 → 标记是否幸存
// 全程记录 project_request 流水（PUT work 的 ok/err）与 console.error。
//
// 双隔离铁律：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER。
// 用法：node tests/qa-bury-autosave-140.mjs [exe]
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
const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-bury-'));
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

const fsMarksScript = `(() => {
  const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
  if (!ed) return null;
  const items = [...ed.querySelectorAll('span[data-mark="foreshadow"]')].map(el => ({
    text: el.textContent,
    id: el.getAttribute('data-fid') || '',
    resolved: el.getAttribute('data-resolved') === 'true',
    recovery: el.getAttribute('data-recovery') === 'true',
  }));
  return { items, text: ed.textContent };
})()`;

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
  const fsMarks = () => evaluate(fsMarksScript);
  const screenshot = async name => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    const file = join(artifactsDir, `bury-autosave-140-${name}.png`);
    writeFileSync(file, Buffer.from(data, 'base64'));
    console.log(`截图：${file}`);
  };
  await send('Runtime.enable');
  await send('Page.bringToFront');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const installHooks = () => evaluate(`(() => {
    window.__consoleErrors = [];
    const orig = console.error.bind(console);
    console.error = (...args) => { window.__consoleErrors.push(args.map(String).join(' ').slice(0, 300)); orig(...args); };
    window.__puts = window.__puts || [];
    window.__allCalls = window.__allCalls || [];
    const internals = window.__TAURI_INTERNALS__;
    if (internals && internals.invoke && !internals.__hooked) {
      const origInvoke = internals.invoke.bind(internals);
      internals.invoke = async (cmd, args, options) => {
        window.__allCalls.push({ cmd, method: args?.method ?? null, path: String(args?.path ?? '').slice(-60) });
        const isPut = String(args?.method ?? '') === 'PUT' && String(args?.path ?? '').includes('/work');
        const rec = isPut ? { path: args.path, t: Date.now(), ok: null } : null;
        if (rec) window.__puts.push(rec);
        try { const r = await origInvoke(cmd, args, options); if (rec) rec.ok = true; return r; }
        catch (e) { if (rec) { rec.ok = false; rec.err = String(e).slice(0, 200); } throw e; }
      };
      internals.__hooked = true;
    }
    return { hooked: Boolean(internals && internals.__hooked), puts: window.__puts.length };
  })()`);
  await installHooks();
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

  // 种子：单章、单段纯文本、无名单（排除自动高亮干扰）
  const proj = await ipc('POST', '/projects', { type: 'novel', title: '埋坑落盘取证' });
  const pid = proj.id;
  const det = await ipc('GET', `/projects/${pid}`);
  const doc = det.documents[0].id;
  const seedText = '第一段正文甲乙丙丁戊己庚辛壬癸。';
  const gen0 = (await ipc('GET', `/projects/${pid}/documents/${doc}`)).generation;
  await ipc('PUT', `/projects/${pid}/documents/${doc}/work`, {
    generation: gen0, operationId: randomUUID(),
    document: { schema_version: 1, document_id: doc, nodes: [{ id: 'p0', type: 'paragraph', content: [{ text: seedText }] }] },
  });
  await send('Page.reload');
  await until(() => evaluate(`document.readyState === 'complete'`), '重载未就绪');
  console.log(`重载后钩子状态=${JSON.stringify(await installHooks())}`);
  if (await visible('.tab-home')) await evaluate(`document.querySelector('.tab-home').click()`);
  await waitVisible('.bookshelf');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('埋坑落盘取证')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await until(async () => {
    const cur = await fsMarks();
    return cur && cur.text.includes(seedText) ? cur : null;
  }, '种子正文未加载');
  await sleep(1200); // 让初始化 onUpdate / 自动标记等噪声跑完

  const putSnapshot = async () => {
    const puts = await evaluate(`window.__puts.map(p => ({ path: p.path.slice(-46), ok: p.ok, err: p.err ?? null }))`);
    const all = await evaluate(`window.__allCalls.slice(-12)`);
    const hooked = await evaluate(`Boolean(window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.__hooked)`);
    return { puts, hooked, recentCalls: all };
  };
  const clearPuts = () => evaluate(`window.__puts.length = 0`);
  const workHas = async needle => JSON.stringify((await ipc('GET', `/projects/${pid}/documents/${doc}`)).document).includes(needle);

  // 光标放到段末（同宏任务页内链）
  const caretEnd = () => evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus({ preventScroll: true });
    const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    let last = null, n; while ((n = walker.nextNode())) last = n;
    const range = document.createRange();
    range.setStart(last, last.textContent.length); range.collapse(true);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    return { active: document.activeElement.className, collapsed: sel.isCollapsed };
  })()`);
  const typeText = text => evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus({ preventScroll: true });
    return document.execCommand('insertText', false, ${raw(text)});
  })()`);
  const selectNeedle = needle => evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus({ preventScroll: true });
    const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    const nodes = []; let full = '', n;
    while ((n = walker.nextNode())) { nodes.push({ node: n, start: full.length }); full += n.textContent; }
    const at = full.indexOf(${raw(needle)});
    if (at < 0) return { ok: false, why: 'needle-not-found' };
    const locate = off => { for (let i = nodes.length - 1; i >= 0; i--) if (off >= nodes[i].start) return { node: nodes[i].node, offset: off - nodes[i].start }; return null; };
    const s0 = locate(at), e0 = locate(at + ${raw(needle)}.length);
    const range = document.createRange();
    range.setStart(s0.node, s0.offset); range.setEnd(e0.node, e0.offset);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    if (!sel.toString() || sel.isCollapsed) return { ok: false, why: 'empty-selection' };
    const r2 = range.getBoundingClientRect();
    (s0.node.parentElement ?? ed).dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, buttons: 2,
      clientX: Math.round(r2.x + r2.width / 2), clientY: Math.round(r2.y + r2.height / 2),
    }));
    return { ok: true, domText: sel.toString() };
  })()`);
  const clickBury = () => evaluate(`(() => {
    const b = [...document.querySelectorAll('.em-menu .em-item')].find(x => x.textContent.includes('新建伏笔'));
    if (!b || b.disabled) return false; b.click(); return true;
  })()`);

  // ===== S0 基线：纯打字 =====
  await clearPuts();
  await caretEnd();
  assert.ok(await typeText('打字甲'), 'S0 insertText 失败');
  await sleep(1500);
  const s0Puts = await putSnapshot();
  const s0Persisted = await workHas('打字甲');
  console.log(`S0 纯打字：1.5s 内 PUT=${JSON.stringify(s0Puts)}；工作稿含新字=${s0Persisted}`);
  assert.ok(s0Persisted, 'S0 基线失败：连纯打字都不落库，说明探针或环境有问题');
  await sleep(800);

  // ===== S1 埋坑（无名单 / 无自动高亮）=====
  await clearPuts();
  const NEEDLE1 = '第一段正文甲乙';
  const sel1 = await selectNeedle(NEEDLE1);
  assert.ok(sel1.ok, `S1 造选区失败：${JSON.stringify(sel1)}`);
  await until(() => visible('.em-menu'), 'S1 右键菜单未出现');
  assert.ok(await clickBury(), 'S1「新建伏笔」不可用');
  const m1 = await until(async () => {
    const cur = await fsMarks();
    return cur.items.find(x => x.text === NEEDLE1) ? cur : null;
  }, 'S1 标记未出现在 DOM');
  const fid1 = m1.items.find(x => x.text === NEEDLE1).id;
  await sleep(2500);
  const s1Puts = await putSnapshot();
  const s1Persisted = await workHas(fid1);
  const s1Errors = await evaluate(`window.__consoleErrors.slice(-4)`);
  console.log(`S1 埋坑（无名单）：DOM 标记=${NEEDLE1}；2.5s 内 PUT=${JSON.stringify(s1Puts)}；工作稿含伏笔 id=${s1Persisted}；console.error=${JSON.stringify(s1Errors)}`);
  await screenshot('s1-bury-no-autosave');

  // ===== S3 埋坑后继续打字（先于关标签，验证是否只是「不置脏」）=====
  await clearPuts();
  await caretEnd();
  assert.ok(await typeText('打字乙'), 'S3 insertText 失败');
  await sleep(1500);
  const s3Puts = await putSnapshot();
  const s3HasFid = await workHas(fid1);
  const s3HasText = await workHas('打字乙');
  console.log(`S3 埋坑后打字：PUT=${JSON.stringify(s3Puts)}；工作稿含新字=${s3HasText}；工作稿含先前伏笔 id=${s3HasFid}`);

  // ===== S2 埋坑 + 名单（自动高亮通路活着）=====
  const planningGen = (await ipc('GET', `/projects/${pid}/planning`)).generation;
  await ipc('PUT', `/projects/${pid}/planning`, { generation: planningGen, content: {
    characterCategories: [{ id: 'ca', name: '主角', color: '#4E8FA3', highlight: true }],
    characters: [{ id: 'c1', name: '阿福', categoryId: 'ca', aliases: [] }],
    settingCategories: [], settings: [],
  } });
  await sleep(1500);
  await clearPuts();
  await caretEnd();
  assert.ok(await typeText('阿福来了'), 'S2 insertText 失败');
  await sleep(1500);
  await until(async () => (await fsMarks()).text.includes('阿福来了'), 'S2 新字未进正文');
  await clearPuts();
  const NEEDLE2 = '阿福来了';
  const sel2 = await selectNeedle(NEEDLE2);
  assert.ok(sel2.ok, `S2 造选区失败：${JSON.stringify(sel2)}`);
  await until(() => visible('.em-menu'), 'S2 右键菜单未出现');
  assert.ok(await clickBury(), 'S2「新建伏笔」不可用');
  const m2 = await until(async () => {
    const cur = await fsMarks();
    return cur.items.find(x => x.text === NEEDLE2) ? cur : null;
  }, 'S2 标记未出现在 DOM');
  const fid2 = m2.items.find(x => x.text === NEEDLE2).id;
  await sleep(2500);
  const s2Puts = await putSnapshot();
  const s2Persisted = await workHas(fid2);
  console.log(`S2 埋坑（有名单/自动高亮）：2.5s 内 PUT=${JSON.stringify(s2Puts)}；工作稿含伏笔 id=${s2Persisted}`);

  // ===== S4 关标签兜底 + 重开幸存 =====
  await clearPuts();
  await evaluate(`document.querySelector('.tab-item.active .tab-close')?.click()`);
  await sleep(1500);
  const s4Puts = await putSnapshot();
  const s4Has1 = await workHas(fid1);
  const s4Has2 = await workHas(fid2);
  console.log(`S4 关标签：PUT=${JSON.stringify(s4Puts)}；工作稿含 S1 伏笔=${s4Has1}；含 S2 伏笔=${s4Has2}`);
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('埋坑落盘取证'))`), 'S4 未回书架');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('埋坑落盘取证')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  const reopened = await until(async () => {
    const cur = await fsMarks();
    return cur && cur.text.includes(seedText) ? cur : null;
  }, 'S4 重开未加载');
  const survive1 = reopened.items.some(x => x.id === fid1);
  const survive2 = reopened.items.some(x => x.id === fid2);
  console.log(`S4 重开：S1 伏笔幸存=${survive1}；S2 伏笔幸存=${survive2}`);
  await screenshot('s4-after-close-reopen');
  console.log(`前端未捕获异常=${JSON.stringify(errors.slice(0, 3))}`);
  const verdict = s1Persisted && s2Persisted;
  console.log(`结论：${verdict ? '埋坑自动保存正常' : '【疑似缺陷】右键埋坑后 400ms 自动保存未落库（S1=' + s1Persisted + '，S2=' + s2Persisted + '）；打字连带落库=' + s3HasFid + '；关标签兜底=' + (s4Has1 && s4Has2)}`);
} finally {
  for (const c of sockets) { try { c.ws.close(); } catch { /* ignore */ } }
  try { app.kill(); } catch { /* ignore */ }
  await sleep(600);
  try { rmSync(temporary, { recursive: true, force: true }); console.log('隔离目录已清理'); } catch { console.log('隔离目录清理失败（可忽略）'); }
}