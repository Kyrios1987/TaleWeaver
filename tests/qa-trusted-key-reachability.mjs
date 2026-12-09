// QA 预验证（1.2.3 立项前，应 software-engineer 请求）：g/k 缺陷的真人可达性。
//
// 问题：此前 g/k 取证用 execCommand('insertText') 注入中文（合成 DOM 变更，
// PM 靠 MutationObserver 微任务拾取）。工程师问：若改用**真实 trusted 键盘
// 事件**（CDP Input.dispatchKeyEvent，PM keydown 有 forceFlush 同步分支），
// 「打字后立刻点按钮」还复现吗？若不复现，k 的真人可达性要降级重评。
//
// 本脚本用 ASCII 字符（trusted key 可直出，无需 IME）+ 页内一体链（同一宏任务
// 打字→点击），对照 execCommand 路径，测两个形态：
//   K1 快速定稿（k 形态）：trusted 逐字 'FINAL' → 同链点定稿 → 定稿内容含不含 FINAL
//   K2 快速切章 S3（g 形态）：两章 gen 错开 → trusted 逐字 'SWITCH' → 切走停留 → 切回
// 每形态各跑 trusted 与 execCommand 两遍对照。IPC 日志记录 PUT 内容/gen/ok。
//
// ⚠️ 1.2.3 回归构造要点（勿改）：k 硬断言必须用「同宏任务页内链」（finalizeChain
//   模式：同一 evaluate 内 execCommand→点定稿→确认）。跨 CDP 往返链会假绿，
//   不可单独作为 k 回归依据。K1-exec（同宏任务）vs K1-exec-cross（跨往返）是
//   「构造有效性自检」对照：1.2.2 基线下前者丢字后者不丢；1.2.3 修好后两者
//   都必须不丢字（硬断言，只 cross 绿 = 假绿）；若跨往返丢字 = 新滞后路径信号。
//   本脚本已翻为 1.2.3 回归口径：K1/K2 全部硬断言不丢字。
//
// 双隔离铁律。用法：node tests/qa-trusted-key-reachability.mjs [exe]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa-key-'));
const probe = createServer();
await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
const port = probe.address().port;
await new Promise(res => probe.close(res));
const exe = resolve(process.argv[2] ?? 'src-tauri/target/release/taleweaver.exe');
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

let socket;
let success = false;
try {
  const target = await until(async () => {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl);
  }, '连不上窗口', 25000);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { socket.addEventListener('open', res, { once: true }); socket.addEventListener('error', rej, { once: true }); });
  let seq = 0; const pending = new Map();
  socket.onmessage = ev => {
    const p = JSON.parse(ev.data);
    if (!p.id || !pending.has(p.id)) return;
    const { resolve: r, reject } = pending.get(p.id); pending.delete(p.id);
    if (p.error) reject(new Error(p.error.message)); else r(p.result);
  };
  const send = (m, params = {}) => new Promise((r, rej) => { const id = ++seq; pending.set(id, { resolve: r, reject: rej }); socket.send(JSON.stringify({ id, method: m, params })); });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const raw = JSON.stringify;
  const el = s => `document.querySelector(${raw(s)})`;
  const text = s => evaluate(`${el(s)}?.textContent ?? ''`);
  const visible = s => evaluate(`Boolean(${el(s)}?.getClientRects().length)`);
  const waitVisible = s => until(() => visible(s), `未显示 ${s}`);
  const waitGone = s => until(async () => !(await visible(s)), `未隐藏 ${s}`);
  const buttonText = async (c, l) => assert.equal(await evaluate(`(() => { const b = [...document.querySelectorAll(${raw(`${c} button`)})].find(x => x.textContent.trim() === ${raw(l)} && x.getClientRects().length); if (!b) return false; b.click(); return true; })()`), true, `找不到 ${l}`);
  const reactFill = (s, v) => evaluate(`(() => { const i = ${el(s)}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${raw(v)}); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const modalButton = (h, l) => evaluate(`(() => { const m = [...document.querySelectorAll('.modal-mask .modal')].find(x => x.querySelector('h2')?.textContent.trim() === ${raw(h)}); const b = m && [...m.querySelectorAll('button')].find(x => x.textContent.trim() === ${raw(l)}); if (!b) return false; b.click(); return true; })()`);
  const editorText = () => text('.editor-content .ProseMirror');
  const waitEditorText = e => until(async () => (await editorText()).includes(e), `缺 ${e}`);
  const docRow = l => evaluate(`(() => { const r = [...document.querySelectorAll('.tree-doc')].find(x => x.querySelector('.tree-doc-name')?.textContent === ${raw(l)}); if (!r) return false; r.click(); return true; })()`);
  const activeDocName = () => text('.tree-doc.active .tree-doc-name');
  const waitChapter = n => until(async () => (await activeDocName()) === n && await visible('.editor-content .ProseMirror'), `未切到 ${n}`);
  const waitSaved = () => until(() => evaluate("Boolean(document.querySelector('.tab-item.active .tab-dot.saved'))"), '未落盘');
  const clickEditorEnd = () => evaluate(`(() => { const body = document.querySelector('.editor-content .ProseMirror');
    const last = body.lastElementChild ?? body; const rect = last.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, clientX: rect.right - 2, clientY: rect.bottom - 4 };
    last.dispatchEvent(new MouseEvent('mousedown', o));
    last.dispatchEvent(new MouseEvent('mouseup', o));
    last.dispatchEvent(new MouseEvent('click', o)); })()`);
  const focusEnd = () => evaluate(`(() => { const b = document.querySelector('.editor-content .ProseMirror'); b.focus();
    const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT); let t = null; while (w.nextNode()) t = w.currentNode;
    const r = document.createRange(); if (t) { r.setStart(t, t.length); r.collapse(true); } else { r.selectNodeContents(b); r.collapse(false); }
    getSelection().removeAllRanges(); getSelection().addRange(r); })()`);

  await send('Runtime.enable');
  await send('Page.bringToFront');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });

  // IPC 日志
  await evaluate(`(() => {
    if (window.__kGuard) return true;
    window.__kLog = [];
    window.__consoleErrors = [];
    const oe = console.error.bind(console);
    console.error = (...a) => { window.__consoleErrors.push(a.map(String).join(' ').slice(0, 200)); oe(...a); };
    const textsOf = v => { const out = []; const walk = x => { if (!x || typeof x !== 'object') return; if (typeof x.text === 'string') out.push(x.text); for (const y of Object.values(x)) walk(y); }; walk(v); return out.join('|').slice(0, 150); };
    const wrap = () => {
      if (window.__kWrapped) return;
      const orig = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = String(typeof input === 'string' ? input : input?.url ?? '');
        if (url.startsWith('ipc:') || url.includes('ipc.localhost')) {
          const rec = { t: Math.round(performance.now()) };
          try {
            const b = init?.body;
            const s = typeof b === 'string' ? b : (b ? new TextDecoder().decode(b) : '');
            const args = s ? JSON.parse(s) : {};
            rec.method = args.method; rec.path = String(args.path ?? '');
            if (args.method === 'PUT' && /\\/work$/.test(rec.path)) { rec.gen = args.body?.generation; rec.text = textsOf(args.body?.document); }
            if (args.method === 'POST' && /\\/revisions$/.test(rec.path)) { rec.gen = args.body?.generation; rec.label = args.body?.label; }
          } catch {}
          window.__kLog.push(rec);
          const resp = await orig(input, init);
          rec.ok = resp.ok; rec.status = resp.status;
          try { const txt = await resp.clone().text();
            if (rec.text !== undefined) { try { rec.newGen = JSON.parse(txt)?.generation; } catch {} }
            if (!resp.ok) rec.error = txt.slice(0, 150);
          } catch {}
          return resp;
        }
        return orig(input, init);
      };
      window.__kWrapped = true;
    };
    wrap();
    // window 会被 WebView2 周期性重建（__kLog/__consoleErrors/__kWrapped 全丢）。
    // 守护里自愈数组与错误捕获，保证日志不中断（历史可能丢，但当前段完整）。
    window.__kGuard = setInterval(() => { try {
      if (!Array.isArray(window.__kLog)) window.__kLog = [];
      if (!Array.isArray(window.__consoleErrors)) {
        window.__consoleErrors = [];
        const oe2 = console.error.bind(console);
        console.error = (...a) => { (window.__consoleErrors = window.__consoleErrors || []).push(a.map(String).join(' ').slice(0, 200)); oe2(...a); };
      }
      wrap();
    } catch {} }, 5);
    return true;
  })()`);

  // trusted 逐字键入（CDP Input.dispatchKeyEvent，char 事件直出 ASCII）
  const trustedType = async str => {
    for (const ch of str) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch, windowsVirtualKeyCode: ch.charCodeAt(0) });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, windowsVirtualKeyCode: ch.charCodeAt(0) });
    }
  };
  const execType = async str => { await evaluate(`document.execCommand('insertText', false, ${raw(str)})`); };
  // 等 IPC hook 就绪（bundle 加载可能重置 window，守护会重建 __kLog）
  await until(() => evaluate('Array.isArray(window.__kLog)'), 'IPC hook __kLog 未就绪', 20000);
  const mark = async label => evaluate(`(window.__kLog = window.__kLog || []).push({ mark: ${raw(label)}, t: Math.round(performance.now()) }); true`);
  const dumpLog = async label => {
    const log = await evaluate('window.__kLog ?? []');
    console.log(`—— ${label} ——`);
    for (const r of log) console.log(' ', JSON.stringify(r));
    await evaluate('(window.__kLog || []).length = 0');
  };

  // 引导 → 新建作品 → 第二章
  await waitVisible('.onboarding');
  await buttonText('.onboarding-actions', '开始创作');
  await waitVisible('.bookshelf');
  await buttonText('.shelf-header-ops', '＋ 新建作品');
  await waitVisible('.modal-mask');
  await reactFill('.modal-form label:first-child input', '键盘可达性');
  assert.equal(await modalButton('新建作品', '创建'), true);
  await waitChapter('第一章');
  await focusEnd(); await execType('甲底');
  await waitEditorText('甲底'); await waitSaved();
  await buttonText('.tree-actions', '新建章');
  await waitChapter('第二章');
  await focusEnd(); await execType('乙底');
  await waitEditorText('乙底'); await waitSaved();

  // 页内一体链：打字（注入方式参数化）→ 同宏任务点定稿工具栏→填名→确定
  const finalizeChain = (mode, word, label) => evaluate(`(async () => {
    const body = document.querySelector('.editor-content .ProseMirror');
    const last = body.lastElementChild ?? body; const rect = last.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, clientX: rect.right - 2, clientY: rect.bottom - 4 };
    last.dispatchEvent(new MouseEvent('mousedown', o));
    last.dispatchEvent(new MouseEvent('mouseup', o));
    last.dispatchEvent(new MouseEvent('click', o));
    body.focus();
    const w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let t = null; while (w.nextNode()) t = w.currentNode;
    const r = document.createRange();
    if (t) { r.setStart(t, t.length); r.collapse(true); } else { r.selectNodeContents(body); r.collapse(false); }
    getSelection().removeAllRanges(); getSelection().addRange(r);
    window.__cT0 = performance.now();
    if (${raw(mode)} === 'exec') document.execCommand('insertText', false, ${raw(word)});
    // trusted 模式：字符已由 CDP 在链外键入（见调用方），这里只点击
    const tick = () => new Promise(res => setTimeout(res, 0));
    const tb = [...document.querySelectorAll('button.tb')].find(b => b.title.startsWith('定稿'));
    if (!tb) return 'NO-FINALIZE-BUTTON';
    tb.click();
    let input = null; let tries = 0;
    for (; tries < 200; tries++) { input = [...document.querySelectorAll('.modal-mask .modal label input')].find(i => i.getClientRects().length); if (input) break; await tick(); }
    if (!input) return 'NO-MODAL-INPUT';
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${raw(label)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    const modal = [...document.querySelectorAll('.modal-mask .modal')].find(m => m.querySelector('h2')?.textContent.trim() === '定稿');
    const ok = modal && [...modal.querySelectorAll('button')].find(b => b.textContent.trim() === '定稿');
    if (!ok) return 'NO-MODAL-OK';
    window.__cDbg = { textBeforeOk: body.textContent };
    ok.click();
    window.__cT1 = performance.now();
    return true;
  })()`);

  // ===== K1-exec：execCommand 快速定稿（对照，应复现 k 丢字）=====
  await mark('K1-exec');
  await clickEditorEnd(); await focusEnd();
  assert.equal(await finalizeChain('exec', 'EXECA', 'exec版'), true);
  await waitGone('.modal-mask');
  await until(async () => (await evaluate(`[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|')`)).includes('已定稿'), 'K1-exec 定稿未成功', 8000);
  console.log('K1-exec 链耗时:', await evaluate('Math.round(window.__cT1-window.__cT0)'), '点击前DOM:', JSON.stringify(await evaluate('window.__cDbg')));
  await dumpLog('K1-exec IPC');
  await evaluate(`[...document.querySelectorAll('.rail-btn')].find(b=>b.title==='版本').click()`);
  await waitVisible('.rev-item');
  await evaluate(`[...document.querySelectorAll('.rev-item')].find(i=>i.textContent.includes('exec版')).click()`);
  await waitVisible('.revision-view');
  await until(async () => (await text('.rev-view-title')).includes('exec版'), '预览未切到 exec版');
  const k1execPreview = await text('.revision-view pre');
  console.log('K1-exec 定稿预览:', JSON.stringify(k1execPreview), '含EXECA=', k1execPreview.includes('EXECA'));
  await evaluate(`document.querySelector('.rev-close')?.click()`);

  // ===== K1-exec-cross：跨 CDP 往返 exec 定稿（构造有效性自检对照）=====
  // ⚠️ 构造有效性自检（1.2.3 回归必读，勿删）：
  //   k 的触发条件是「纯合成 DOM 变更 + 同宏任务立即点击」。K1-exec 用同一
  //   evaluate 内 execCommand→点击（同宏任务）→ 应复现丢字；本变体把 execType
  //   与 clickFinalize 拆成两次 CDP 往返（间隔 ~50ms，微任务已跑完）→ 应**不**
  //   复现。两者对照证明「同宏任务」构造有效。
  //   自检规则：若本跨往返变体某天也丢字，说明出现了新的滞后路径（微任务之外
  //   的延迟），是新缺陷信号，应报警而非视为 k 修复失败。
  //   1.2.3 修好后：K1-exec（同宏任务）应转为不丢字（硬断言），本跨往返变体
  //   保持不丢字（对照）。跨往返链**不可**单独作为 k 回归依据（会假绿）。
  await mark('K1-exec-cross');
  await clickEditorEnd(); await focusEnd();
  await execType('CROSS'); // 链外注入（第一次 CDP 往返）
  await until(async () => (await editorText()).includes('CROSS'), 'CROSS 未进编辑器');
  // 链外点定稿（第二次 CDP 往返，与注入不同宏任务）
  assert.equal(await finalizeChain('trusted', '', 'cross版'), true);
  await waitGone('.modal-mask');
  await until(async () => (await evaluate(`[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|')`)).includes('已定稿'), 'K1-cross 定稿未成功', 8000);
  await dumpLog('K1-exec-cross IPC');
  await evaluate(`[...document.querySelectorAll('.rev-item')].find(i=>i.textContent.includes('cross版')).click()`);
  await waitVisible('.revision-view');
  await until(async () => (await text('.rev-view-title')).includes('cross版'), '预览未切到 cross版');
  const k1crossPreview = await text('.revision-view pre');
  console.log('K1-cross 定稿预览:', JSON.stringify(k1crossPreview), '含CROSS=', k1crossPreview.includes('CROSS'));
  await evaluate(`document.querySelector('.rev-close')?.click()`);

  // ===== K1-trusted：trusted 键盘快速定稿 =====
  // trusted 字符必须在链外先键入（CDP 往返），但「最后一字→点击」间隔要极短。
  // 做法：先 trusted 键入 'TRUSTE'，再页内链只点定稿（链内不注入）。最后一字
  // 键入到点击的间隔 = 一次 CDP 往返（~1-5ms），模拟真人快击。
  await mark('K1-trusted');
  await clickEditorEnd(); await focusEnd();
  await trustedType('TRUSTE');
  await until(async () => (await editorText()).includes('TRUSTE'), 'trusted 字符未进编辑器');
  // 立即页内链点定稿（链内 mode=trusted 不注入，只点击）
  assert.equal(await finalizeChain('trusted', '', 'trust版'), true);
  await waitGone('.modal-mask');
  await until(async () => (await evaluate(`[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|')`)).includes('已定稿'), 'K1-trusted 定稿未成功', 8000);
  console.log('K1-trusted 点击前DOM:', JSON.stringify(await evaluate('window.__cDbg')));
  await dumpLog('K1-trusted IPC');
  await evaluate(`[...document.querySelectorAll('.rev-item')].find(i=>i.textContent.includes('trust版')).click()`);
  await waitVisible('.revision-view');
  await until(async () => (await text('.rev-view-title')).includes('trust版'), '预览未切到 trust版');
  const k1trustedPreview = await text('.revision-view pre');
  console.log('K1-trusted 定稿预览:', JSON.stringify(k1trustedPreview), '含TRUSTE=', k1trustedPreview.includes('TRUSTE'));
  await evaluate(`document.querySelector('.rev-close')?.click()`);

  // ===== K2：快速切章 S3 形态（两章 gen 错开）=====
  // 先把第二章 gen 推高：再定稿一次（trust版已 gen+1），并多存几笔
  await clickEditorEnd(); await focusEnd(); await execType('垫');
  await waitSaved();
  // 第一章 gen 仍低。切到第二章打字→切走停留→切回
  const switchTest = async (mode, word) => {
    await mark(`K2-${mode}`);
    assert.equal(await docRow('第二章'), true);
    await waitChapter('第二章');
    await clickEditorEnd(); await focusEnd();
    if (mode === 'exec') { await execType(word); }
    else { await trustedType(word); }
    await until(async () => (await editorText()).includes(word), `K2-${mode} 新字未进编辑器`);
    const draft = await editorText();
    assert.equal(await docRow('第一章'), true); // 立即切走
    await waitChapter('第一章');
    await sleep(1500); // 防抖充分到期
    await dumpLog(`K2-${mode} 切走停留段`);
    assert.equal(await docRow('第二章'), true);
    await waitChapter('第二章');
    await until(async () => (await editorText()).length > 0, 'K2 切回正文未加载');
    await sleep(400);
    const back = await editorText();
    console.log(`K2-${mode} 切回:`, JSON.stringify(back), '含新字=', back.includes(word), '期望=', JSON.stringify(draft));
    console.log(`K2-${mode} consoleErrors:`, JSON.stringify(await evaluate('window.__consoleErrors ?? []')));
    await evaluate('(window.__consoleErrors || []).length = 0');
    return back.includes(word);
  };
  const k2exec = await switchTest('exec', 'SWEX');
  const k2trusted = await switchTest('trusted', 'SWTR');

  // ===== K1-trusted-tight：最后一字与点击之间不留轮询间隔（严格快击）=====
  // 上面 K1-trusted 在键入后 until 轮询了编辑器（~100ms+），微任务已跑完，
  // 不算严格快击。本段：trusted 键入最后一字后**立即**页内链点定稿，中间
  // 只隔一次 CDP evaluate 往返（~1-5ms），逼近真人「打完最后一个字立刻点」。
  await mark('K1-trusted-tight');
  await clickEditorEnd(); await focusEnd();
  await trustedType('TIGHT'); // 逐字键入（每字 CDP 往返）
  // 不轮询、不 sleep，立即点定稿（链内 trusted 不注入）
  assert.equal(await finalizeChain('trusted', '', 'tight版'), true);
  await waitGone('.modal-mask');
  await until(async () => (await evaluate(`[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|')`)).includes('已定稿'), 'K1-tight 定稿未成功', 8000);
  console.log('K1-tight 点击前DOM:', JSON.stringify(await evaluate('window.__cDbg')));
  await dumpLog('K1-trusted-tight IPC');
  await evaluate(`[...document.querySelectorAll('.rev-item')].find(i=>i.textContent.includes('tight版')).click()`);
  await waitVisible('.revision-view');
  await until(async () => (await text('.rev-view-title')).includes('tight版'), '预览未切到 tight版');
  const k1tightPreview = await text('.revision-view pre');
  console.log('K1-tight 定稿预览:', JSON.stringify(k1tightPreview), '含TIGHT=', k1tightPreview.includes('TIGHT'));
  await evaluate(`document.querySelector('.rev-close')?.click()`);

  console.log('===== 1.2.3 回归结论 =====');
  const k1execLost = !k1execPreview.includes('EXECA');
  const k1crossLost = !k1crossPreview.includes('CROSS');
  console.log('K1 快速定稿丢字：exec(同宏任务) 复现=', k1execLost,
    '| exec(跨往返自检) 复现=', k1crossLost,
    '| trusted(带轮询) 复现=', !k1trustedPreview.includes('TRUSTE'),
    '| trusted(严格快击) 复现=', !k1tightPreview.includes('TIGHT'));
  console.log('K2 快速切章丢字：exec 复现=', !k2exec, '| trusted 复现=', !k2trusted);
  // ✅ 1.2.3 硬断言（k：取稿出口 forceFlush 纵深防御）：
  // K1-exec（同宏任务，k 的精确触发构造）必须不丢字 —— 这是修复成功的主信号；
  // K1-exec-cross（跨往返对照）保持不丢字。两者同绿才算修复成功（只 cross 绿 = 假绿）。
  assert.equal(k1execLost, false,
    `1.2.3 回归：K1-exec（同宏任务）快速定稿仍丢字（flushEditorDom 出口防御失效）。预览=${JSON.stringify(k1execPreview)}`);
  assert.equal(k1crossLost, false,
    `1.2.3 回归：K1-exec-cross（跨往返）定稿丢字 —— 新滞后路径信号。预览=${JSON.stringify(k1crossPreview)}`);
  assert.ok(k1trustedPreview.includes('TRUSTE'),
    `1.2.3 回归：K1-trusted 定稿丢字（基线本就不丢，回归失败）。预览=${JSON.stringify(k1trustedPreview)}`);
  assert.ok(k1tightPreview.includes('TIGHT'),
    `1.2.3 回归：K1-trusted-tight 定稿丢字。预览=${JSON.stringify(k1tightPreview)}`);
  // ✅ 1.2.3 硬断言（g：排程快照 + switchDoc 收口）：K2 两模式都不丢字
  assert.equal(k2exec, true, '1.2.3 回归：K2-exec 快速切章丢字');
  assert.equal(k2trusted, true, '1.2.3 回归：K2-trusted 快速切章丢字');
  console.log('通过：K1 四变体（exec同宏任务/exec跨往返/trusted带轮询/trusted严格快击）定稿全含新字；K2 exec/trusted 切章全不丢字');
  console.log('隔离库:', temporary);
  success = true;
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
  await sleep(600);
  if (!success) console.error('未完成，保留目录:', temporary);
}
process.exit(success ? 0 : 1);