// QA 预验证（1.2.3 立项前）：k/g 在中文 IME 输入路径下的可达性。
//
// 背景：trusted ASCII 键盘快速定稿不复现 k（PM keydown 同步 forceFlush），但
// 工程师指出中文 IME compositionend 的 compositionPendingChanges 分支走
// Promise.resolve().then 微任务 → k 在 IME 下可能仍可达。本脚本用 CDP
// Input.imeSetComposition（设 composing 文本）+ Input.insertText（提交，触发
// compositionend → DOM 变更）模拟中文 IME，测「IME 提交后立刻点定稿/切章」。
//
//   I1 IME 快速定稿（k 形态）：IME 提交'中文定稿'→ 立即点定稿 → 定稿含不含该词
//   I2 IME 快速切章 S3（g 形态）：两章 gen 错开 → IME 提交'中文切章'→ 切走停留→切回
// 对照：同脚本也跑 execCommand 版确认环境一致。IPC 日志 + 切回内容判定。
//
// 双隔离铁律。用法：node tests/qa-ime-reachability.mjs [exe]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa-ime-'));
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

  // 先等应用渲染就绪：启动早期 WebView2 可能重建 window，此时注入钩子会被整体
  // 丢弃（实测偶发「IPC hook 未就绪」假失败），与其他 QA 脚本口径统一。
  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.onboarding, .bookshelf, .tree-doc'))`), '应用未就绪', 25000);

  // IPC 日志（守护自愈，window 会被 WebView2 重建）
  await evaluate(`(() => {
    if (window.__iGuard) return true;
    window.__iLog = [];
    window.__consoleErrors = [];
    const textsOf = v => { const out = []; const walk = x => { if (!x || typeof x !== 'object') return; if (typeof x.text === 'string') out.push(x.text); for (const y of Object.values(x)) walk(y); }; walk(v); return out.join('|').slice(0, 150); };
    const wrap = () => {
      if (window.__iWrapped) return;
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
          (window.__iLog = window.__iLog || []).push(rec);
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
      window.__iWrapped = true;
    };
    wrap();
    window.__iGuard = setInterval(() => { try {
      if (!Array.isArray(window.__iLog)) window.__iLog = [];
      if (!Array.isArray(window.__consoleErrors)) {
        window.__consoleErrors = [];
        const oe = console.error.bind(console);
        console.error = (...a) => { (window.__consoleErrors = window.__consoleErrors || []).push(a.map(String).join(' ').slice(0, 200)); oe(...a); };
      }
      wrap();
    } catch {} }, 5);
    return true;
  })()`);
  await until(() => evaluate('Array.isArray(window.__iLog)'), 'IPC hook 未就绪', 20000);
  const mark = async label => evaluate(`(window.__iLog = window.__iLog || []).push({ mark: ${raw(label)}, t: Math.round(performance.now()) }); true`);
  const dumpLog = async label => {
    const log = await evaluate('window.__iLog ?? []');
    console.log(`—— ${label} ——`);
    for (const r of log) console.log(' ', JSON.stringify(r));
    await evaluate('(window.__iLog || []).length = 0');
  };

  // 中文 IME 模拟：imeSetComposition 设 composing 文本（触发 compositionstart/
  // update），再 insertText 提交（触发 compositionend + DOM 变更）。两步之间
  // 不留间隔，提交后由调用方决定何时点击。
  const imeCommit = async word => {
    await send('Input.imeSetComposition', { text: word, selectionStart: word.length, selectionEnd: word.length });
    await send('Input.insertText', { text: word });
  };
  const execType = async str => { await evaluate(`document.execCommand('insertText', false, ${raw(str)})`); };

  // 引导 → 新建作品 → 第二章
  await waitVisible('.onboarding');
  await buttonText('.onboarding-actions', '开始创作');
  await waitVisible('.bookshelf');
  await buttonText('.shelf-header-ops', '＋ 新建作品');
  await waitVisible('.modal-mask');
  await reactFill('.modal-form label:first-child input', 'IME可达性');
  assert.equal(await modalButton('新建作品', '创建'), true);
  await waitChapter('第一章');
  await focusEnd(); await execType('甲底');
  await waitEditorText('甲底'); await waitSaved();
  await buttonText('.tree-actions', '新建章');
  await waitChapter('第二章');
  await focusEnd(); await execType('乙底');
  await waitEditorText('乙底'); await waitSaved();

  // 点定稿链（不注入文字，文字已由 IME/exec 在链外提交）：点工具栏→填名→确定
  const clickFinalize = label => evaluate(`(async () => {
    const tick = () => new Promise(res => setTimeout(res, 0));
    const tb = [...document.querySelectorAll('button.tb')].find(b => b.title.startsWith('定稿'));
    if (!tb) return 'NO-FINALIZE-BUTTON';
    window.__fT0 = performance.now();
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
    window.__fDbg = { dom: document.querySelector('.editor-content .ProseMirror')?.textContent };
    ok.click();
    window.__fT1 = performance.now();
    return true;
  })()`);
  const previewOf = async label => {
    await evaluate(`(() => { const p = [...document.querySelectorAll('.rail-btn')].find(b=>b.title==='版本'); if (p && !document.querySelector('.rev-item')) p.click(); })()`);
    await waitVisible('.rev-item');
    await evaluate(`[...document.querySelectorAll('.rev-item')].find(i=>i.textContent.includes(${raw(label)})).click()`);
    await waitVisible('.revision-view');
    await until(async () => (await text('.rev-view-title')).includes(label), `预览未切到 ${label}`);
    const t = await text('.revision-view pre');
    await evaluate(`document.querySelector('.rev-close')?.click()`);
    return t;
  };

  // ===== I1-exec 对照：execCommand 快速定稿 =====
  await mark('I1-exec');
  await clickEditorEnd(); await focusEnd();
  await execType('执行定稿');
  assert.equal(await clickFinalize('exec版'), true);
  await waitGone('.modal-mask');
  await until(async () => (await evaluate(`[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|')`)).includes('已定稿'), 'I1-exec 定稿未成功', 8000);
  await dumpLog('I1-exec IPC');
  const i1exec = await previewOf('exec版');
  console.log('I1-exec 预览:', JSON.stringify(i1exec), '含执行定稿=', i1exec.includes('执行定稿'));

  // ===== I1-ime：中文 IME 提交后立即点定稿（严格快击，零轮询）=====
  await mark('I1-ime');
  await clickEditorEnd(); await focusEnd();
  await imeCommit('中文定稿'); // compositionend → DOM 变更（微任务路径）
  // 不轮询、不 sleep，立即点定稿
  assert.equal(await clickFinalize('ime版'), true);
  await waitGone('.modal-mask');
  await until(async () => (await evaluate(`[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|')`)).includes('已定稿'), 'I1-ime 定稿未成功', 8000);
  console.log('I1-ime 点击前DOM:', JSON.stringify(await evaluate('window.__fDbg')));
  await dumpLog('I1-ime IPC');
  const i1ime = await previewOf('ime版');
  console.log('I1-ime 预览:', JSON.stringify(i1ime), '含中文定稿=', i1ime.includes('中文定稿'));

  // ===== I1-ime-same-task：compositionend DOM 变更与点击同宏任务（严格）=====
  // 上面 I1-ime 是链外 imeCommit→链外 clickFinalize（跨 CDP 往返，微任务已跑完，
  // 不算严格快击，I1-exec 同样未复现佐证）。本段把「模拟 compositionend 的
  // DOM 变更（execCommand insertText，走 MutationObserver 微任务）+ 点定稿」
  // 放进同一 evaluate，复现 k 的精确触发条件，验证 IME 提交路径是否同样滞后。
  await mark('I1-ime-same-task');
  await clickEditorEnd(); await focusEnd();
  const sameTask = await evaluate(`(async () => {
    const body = document.querySelector('.editor-content .ProseMirror');
    body.focus();
    const w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let t = null; while (w.nextNode()) t = w.currentNode;
    const r = document.createRange();
    if (t) { r.setStart(t, t.length); r.collapse(true); } else { r.selectNodeContents(body); r.collapse(false); }
    getSelection().removeAllRanges(); getSelection().addRange(r);
    // 模拟 IME compositionend：先派 compositionend 事件，再 insertText 产生
    // DOM 变更（PM 经 MutationObserver 微任务拾取，与真实 IME 提交同路径）
    body.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '同任务中文' }));
    document.execCommand('insertText', false, '同任务中文');
    window.__stDbg = { domAfterInsert: body.textContent };
    const tick = () => new Promise(res => setTimeout(res, 0));
    const tb = [...document.querySelectorAll('button.tb')].find(b => b.title.startsWith('定稿'));
    if (!tb) return 'NO-FINALIZE-BUTTON';
    tb.click();
    let input = null; let tries = 0;
    for (; tries < 200; tries++) { input = [...document.querySelectorAll('.modal-mask .modal label input')].find(i => i.getClientRects().length); if (input) break; await tick(); }
    if (!input) return 'NO-MODAL-INPUT';
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'same版');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    const modal = [...document.querySelectorAll('.modal-mask .modal')].find(m => m.querySelector('h2')?.textContent.trim() === '定稿');
    const ok = modal && [...modal.querySelectorAll('button')].find(b => b.textContent.trim() === '定稿');
    if (!ok) return 'NO-MODAL-OK';
    window.__stDbg.domBeforeOk = body.textContent;
    ok.click();
    return true;
  })()`);
  assert.equal(sameTask, true, `I1-same-task 链未完成：${sameTask}`);
  await waitGone('.modal-mask');
  await until(async () => (await evaluate(`[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|')`)).includes('已定稿'), 'I1-same-task 定稿未成功', 8000);
  console.log('I1-same-task 调试:', JSON.stringify(await evaluate('window.__stDbg')));
  await dumpLog('I1-ime-same-task IPC');
  const i1same = await previewOf('same版');
  console.log('I1-same-task 预览:', JSON.stringify(i1same), '含同任务中文=', i1same.includes('同任务中文'));
  const i1ime2 = i1same; // 复用结论变量

  // ===== I2：IME 快速切章 S3（两章 gen 错开）=====
  // 先推高第二章 gen：再定稿一次 + 存一笔
  await clickEditorEnd(); await focusEnd(); await execType('垫');
  await waitSaved();
  const switchTest = async (mode, word) => {
    await mark(`I2-${mode}`);
    assert.equal(await docRow('第二章'), true);
    await waitChapter('第二章');
    await clickEditorEnd(); await focusEnd();
    if (mode === 'exec') await execType(word); else await imeCommit(word);
    await until(async () => (await editorText()).includes(word), `I2-${mode} 新字未进编辑器`);
    const draft = await editorText();
    assert.equal(await docRow('第一章'), true);
    await waitChapter('第一章');
    await sleep(1500);
    await dumpLog(`I2-${mode} 切走停留段`);
    assert.equal(await docRow('第二章'), true);
    await waitChapter('第二章');
    await until(async () => (await editorText()).length > 0, 'I2 切回正文未加载');
    await sleep(400);
    const back = await editorText();
    console.log(`I2-${mode} 切回:`, JSON.stringify(back), '含新字=', back.includes(word), '期望=', JSON.stringify(draft));
    console.log(`I2-${mode} consoleErrors:`, JSON.stringify(await evaluate('window.__consoleErrors ?? []')));
    await evaluate('(window.__consoleErrors || []).length = 0');
    return back.includes(word);
  };
  const i2exec = await switchTest('exec', '执行切章');
  const i2ime = await switchTest('ime', '中文切章');

  console.log('===== IME 1.2.3 回归结论 =====');
  console.log('I1 快速定稿丢字：exec(跨往返) 复现=', !i1exec.includes('执行定稿'),
    '| ime(跨往返) 复现=', !i1ime.includes('中文定稿'),
    '| compositionend同宏任务 复现=', !i1ime2.includes('同任务中文'));
  console.log('I2 快速切章丢字：exec 复现=', !i2exec, '| ime 复现=', !i2ime);
  // ✅ 1.2.3 硬断言：I1 三变体定稿全含新字（基线本就不丢，防回归）；
  // I2 exec/ime 快速切章全不丢字（g 主修验收点，基线两者都真丢字）。
  assert.ok(i1exec.includes('执行定稿'),
    `1.2.3 回归：I1-exec 定稿丢字。预览=${JSON.stringify(i1exec)}`);
  assert.ok(i1ime.includes('中文定稿'),
    `1.2.3 回归：I1-ime 定稿丢字。预览=${JSON.stringify(i1ime)}`);
  assert.ok(i1ime2.includes('同任务中文'),
    `1.2.3 回归：I1-ime-same-task 定稿丢字。预览=${JSON.stringify(i1ime2)}`);
  assert.equal(i2exec, true, '1.2.3 回归：I2-exec 快速切章丢字');
  assert.equal(i2ime, true, '1.2.3 回归：I2-ime 快速切章丢字（中文 IME 路径 g 主修验收）');
  console.log('通过：I1 三变体定稿全含新字；I2 exec/ime 快速切章全不丢字');
  console.log('隔离库:', temporary);
  success = true;
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
  await sleep(600);
  if (!success) console.error('未完成，保留目录:', temporary);
}
process.exit(success ? 0 : 1);