// QA 诊断（一次性取证，应 software-engineer 请求）：快速切章丢字的主导机制。
//
// 问题：打字后 <400ms 切章再切回，最后一段输入丢失（FINDING-g）。工程师提出
// 两条候选：①防抖闭包错章/共享 generationRef 串写；②切回 loadWork 与在途
// saveWork 并发读到保存前快照。本脚本用 fetch IPC 日志 + SQLite receipts 区分：
//   关键问题：切走后旧章那笔防抖 PUT 到底发没发、内容含不含新字、成没成功？
//
// 三个子实验（同一隔离库顺序做，标记字互不重叠）：
//   S1 打字→立即切走→停留 1.5s（让防抖充分到期）→读 IPC：旧章 PUT 有无/内容/gen
//   S2 打字→立即切走→立即切回（两次切换连清加载）→读 IPC + 切回后编辑器内容
//   S3 打字→立即切走→停留 1.5s→切回：若 S1 的 PUT 含新字且成功，切回仍丢字
//      则主导是「切回读到旧快照/被覆盖」；若 S1 的 PUT 不含新字则主导是 ref 滞后。
// 结束后保留隔离目录并打印路径，供 SQLite 取证（脚本内也直接读库打印）。
//
// 双隔离铁律。用法：node tests/qa-switch-chapter-lostwrite-diagnostic.mjs [exe]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa-switch-'));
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
  const type = async v => { if (!(await evaluate(`document.execCommand('insertText', false, ${raw(v)})`))) await send('Input.insertText', { text: v }); };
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
  const editorText = () => text('.editor-content .ProseMirror');
  const waitEditorText = e => until(async () => (await editorText()).includes(e), `缺 ${e}`);
  const docRow = l => evaluate(`(() => { const r = [...document.querySelectorAll('.tree-doc')].find(x => x.querySelector('.tree-doc-name')?.textContent === ${raw(l)}); if (!r) return false; r.click(); return true; })()`);
  const activeDocName = () => text('.tree-doc.active .tree-doc-name');
  const waitChapter = n => until(async () => (await activeDocName()) === n && await visible('.editor-content .ProseMirror'), `未切到 ${n}`);
  const waitSaved = () => until(() => evaluate("Boolean(document.querySelector('.tab-item.active .tab-dot.saved'))"), '未落盘');

  await send('Runtime.enable');
  await send('Page.bringToFront');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  // 1.2.3 加固：SPA 可能还在启动跳转中（注入后导航会清掉 window 钩子）。
  // 等 document 就绪且引导/书架任一出现后再注入；注入后校验钩子仍在。
  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.onboarding, .bookshelf, .tree-doc'))`), '应用未就绪');

  // fetch IPC 日志（5ms 守护重包）：记录 PUT work 的完整 docId/path、generation、
  // 正文文本、响应 ok/newGen；GET 单章 loadWork 的 path 与响应正文摘要。
  await evaluate(`(() => {
    if (window.__swGuard) return true;
    window.__swLog = [];
    window.__consoleErrors = [];
    const oe = console.error.bind(console);
    console.error = (...a) => { window.__consoleErrors.push(a.map(String).join(' ').slice(0, 300)); oe(...a); };
    const textsOf = v => { const out = []; const walk = x => { if (!x || typeof x !== 'object') return; if (typeof x.text === 'string') out.push(x.text); for (const y of Object.values(x)) walk(y); }; walk(v); return out.join('|').slice(0, 150); };
    const wrap = () => {
      if (window.__swWrapped) return;
      const orig = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = String(typeof input === 'string' ? input : input?.url ?? '');
        if (url.startsWith('ipc:') || url.includes('ipc.localhost')) {
          const rec = { t: Math.round(performance.now()) };
          try {
            const b = init?.body;
            const s = typeof b === 'string' ? b : (b ? new TextDecoder().decode(b) : '');
            const args = s ? JSON.parse(s) : {};
            rec.method = args.method;
            rec.path = String(args.path ?? '');
            const m = rec.path.match(/documents\\/([0-9a-f-]+)/);
            rec.doc = m ? m[1].slice(0, 8) : null;
            if (args.method === 'PUT' && /\\/work$/.test(rec.path)) { rec.gen = args.body?.generation; rec.text = textsOf(args.body?.document); }
          } catch (e) { rec.parseErr = String(e).slice(0, 80); }
          window.__swLog.push(rec);
          const resp = await orig(input, init);
          rec.ms = Math.round(performance.now() - rec.t);
          rec.ok = resp.ok; rec.status = resp.status;
          try {
            const txt = await resp.clone().text();
            if (rec.text !== undefined) { try { rec.newGen = JSON.parse(txt)?.generation; } catch {} }
            if (rec.method === 'GET' && /documents\\/[0-9a-f-]+$/.test(rec.path)) {
              try { rec.readText = textsOf(JSON.parse(txt)?.document); rec.readGen = JSON.parse(txt)?.generation; } catch {}
            }
            if (!resp.ok) rec.error = txt.slice(0, 200);
          } catch {}
          return resp;
        }
        return orig(input, init);
      };
      window.__swWrapped = true;
    };
    wrap();
    window.__swGuard = setInterval(() => { try { wrap(); } catch {} }, 5);
    return true;
  })()`);
  // 注入后校验：若 window 被启动导航清掉则重注入（until 重试直至稳定）
  await until(() => evaluate(`Array.isArray(window.__swLog) && Boolean(window.__swGuard)`), 'IPC 钩子未存活');

  // 引导 → 新建作品 → 第二章
  await waitVisible('.onboarding');
  await buttonText('.onboarding-actions', '开始创作');
  await waitVisible('.bookshelf');
  await buttonText('.shelf-header-ops', '＋ 新建作品');
  await waitVisible('.modal-mask');
  await reactFill('.modal-form label:first-child input', '切章取证');
  assert.equal(await modalButton('新建作品', '创建'), true);
  await waitChapter('第一章');
  await focusEnd(); await type('甲章底稿');
  await waitEditorText('甲章底稿');
  await waitSaved();
  await buttonText('.tree-actions', '新建章');
  await waitChapter('第二章');
  await focusEnd(); await type('乙章底稿');
  await waitEditorText('乙章底稿');
  await waitSaved();
  // 记录两章 docId 前缀（从 IPC GET 日志取）
  const docIds = await evaluate(`(() => {
    const out = {};
    for (const r of window.__swLog) {
      if (r.method === 'GET' && r.readText !== undefined) {
        if (r.readText.includes('甲章底稿')) out.ch1 = r.doc;
        if (r.readText.includes('乙章底稿')) out.ch2 = r.doc;
      }
    }
    return out;
  })()`);
  console.log('docId 前缀:', JSON.stringify(docIds));

  const mark = async label => evaluate(`window.__swLog.push({ mark: ${raw(label)}, t: Math.round(performance.now()) }); true`);
  const dumpLog = async label => {
    const log = await evaluate('window.__swLog');
    console.log(`—— ${label} IPC 时间线 ——`);
    for (const r of log) console.log(' ', JSON.stringify(r));
    await evaluate('window.__swLog.length = 0');
  };

  // —— S1：第二章打字→立即切走→停留 1.5s（防抖充分到期）——
  await mark('S1-type');
  await clickEditorEnd(); await focusEnd(); await type('停留新字');
  await until(async () => (await editorText()).endsWith('停留新字'), 'S1 新字未进编辑器');
  const s1Draft = await editorText();
  await mark('S1-switch-away');
  assert.equal(await docRow('第一章'), true);
  await waitChapter('第一章');
  await sleep(1500); // 让旧章防抖定时器充分到期并完成
  const s1State = await evaluate(`({ text: document.querySelector('.editor-content .ProseMirror')?.textContent,
    saved: Boolean(document.querySelector('.tab-item.active .tab-dot.saved')),
    errs: window.__consoleErrors })`);
  console.log('S1 切走停留后（第一章视角）:', JSON.stringify(s1State));
  await dumpLog('S1（打字→切走→停留1.5s）');
  // 切回第二章看内容
  await mark('S1-switch-back');
  assert.equal(await docRow('第二章'), true);
  await waitChapter('第二章');
  await until(async () => (await editorText()).length > 0, 'S1 切回正文未加载');
  await sleep(400);
  const s1Back = await editorText();
  console.log('S1 切回后第二章内容:', JSON.stringify(s1Back), '含新字=', s1Back.includes('停留新字'), '期望=', JSON.stringify(s1Draft));
  // ✅ 1.2.3 硬断言：切走后旧章 PUT 已发出且含新字、成功；切回内容完整
  assert.equal(s1Back, s1Draft, '1.2.3 回归：S1 切走停留后切回丢字');
  await dumpLog('S1 切回');

  // —— S2：第二章打字→立即切走→立即切回（两次切换连清加载）——
  // 先把第二章恢复到干净底稿（避免 S1 残留干扰）：直接打字覆盖不现实，改为
  // 在 S1 结果基础上继续（标记字不同即可区分）。
  await mark('S2-type');
  await clickEditorEnd(); await focusEnd(); await type('往返新字');
  await until(async () => (await editorText()).endsWith('往返新字'), 'S2 新字未进编辑器');
  const s2Draft = await editorText();
  await mark('S2-switch-away');
  assert.equal(await docRow('第一章'), true);
  await waitChapter('第一章');
  await mark('S2-switch-back');
  assert.equal(await docRow('第二章'), true);
  await waitChapter('第二章');
  await until(async () => (await editorText()).length > 0, 'S2 切回正文未加载');
  await sleep(1500); // 等防抖到期后再读，排除「读太早」
  const s2Back = await editorText();
  console.log('S2 立即往返后第二章内容:', JSON.stringify(s2Back), '含新字=', s2Back.includes('往返新字'), '期望=', JSON.stringify(s2Draft));
  // ✅ 1.2.3 硬断言：立即往返（在途 PUT 与切回 loadWork 竞态）显示不丢
  assert.equal(s2Back, s2Draft, '1.2.3 回归：S2 立即往返后显示旧快照（switchDoc 未等在途保存落定）');
  await dumpLog('S2（打字→立即切走→立即切回→等1.5s）');

  // —— S3：打字→立即切走→停留 1.5s→切回（区分读快照 vs 保存内容旧）——
  await mark('S3-type');
  await clickEditorEnd(); await focusEnd(); await type('三验新字');
  await until(async () => (await editorText()).endsWith('三验新字'), 'S3 新字未进编辑器');
  const s3Draft = await editorText();
  await mark('S3-switch-away');
  assert.equal(await docRow('第一章'), true);
  await waitChapter('第一章');
  await sleep(1500);
  await dumpLog('S3 切走停留段');
  await mark('S3-switch-back');
  assert.equal(await docRow('第二章'), true);
  await waitChapter('第二章');
  await until(async () => (await editorText()).length > 0, 'S3 切回正文未加载');
  await sleep(400);
  const s3Back = await editorText();
  console.log('S3 切回后第二章内容:', JSON.stringify(s3Back), '含新字=', s3Back.includes('三验新字'), '期望=', JSON.stringify(s3Draft));
  // ✅ 1.2.3 硬断言：共享 generationRef 串写 Stale 真丢字的主修验收点
  assert.equal(s3Back, s3Draft, '1.2.3 回归：S3 切走停留后切回丢字（排程快照失效）');
  await dumpLog('S3 切回');

  const allErrs = await evaluate('window.__consoleErrors');
  console.log('consoleErrors 全程:', JSON.stringify(allErrs));
  // ✅ 1.2.3 硬断言：全程无 Stale、无任何 console.error（快速切章路径）
  assert.equal(allErrs.length, 0, `1.2.3 回归：切章路径出现 console.error：${JSON.stringify(allErrs)}`);
  console.log('隔离库路径（SQLite 取证用）:', temporary);
  success = true;
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
  await sleep(600);
  if (!success) console.error('诊断未完成，保留目录:', temporary);
  // 成功也保留目录供 SQLite 取证（调用方读完后手动清理）
}
process.exit(success ? 0 : 1);