// QA 1.2.3 独立边界回归（任务 #6 回归项 5，自建，不采信工程师自测）：
//   a. 快速连点三章（A→B→C 同宏任务 <50ms，A 有未落盘改稿）：
//      最终停 C、A 改稿完整落盘、B 无串写（验 switchSeqRef + 旧章快照落盘）
//   b. 切章时在途 PUT 挂起（fetch 拦截延迟旧章 PUT 响应 1s）：期间切走再点回，
//      显示与落盘最终一致，切回 loadWork 晚于 PUT 落定（验 saveInFlightRef）
//   c. 真冲突（SQL 推进旧章 generation 后从 UI 触发保存）：Stale 报错不静默
//   d. 无改动切章：generation 不被空推（dirtyRef 防线；IPC 无 PUT + SQLite
//      receipts 数 == 成功 PUT 数双重佐证）
//   e. 删除当前章（例外路径）：打字后 <400ms 同宏任务删当前章，
//      无残留定时器反写已删章、无报错
//
// 双隔离铁律。用法：node tests/qa-switch-boundary-123.mjs [exe]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa-b123-'));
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
  const uncaught = [];
  socket.onmessage = ev => {
    const p = JSON.parse(ev.data);
    if (p.method === 'Runtime.exceptionThrown') uncaught.push(p.params.exceptionDetails);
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
  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.onboarding, .bookshelf, .tree-doc'))`), '应用未就绪');

  // fetch IPC 全量日志 + 可选延迟注入（window.__delayMarker 命中 PUT 正文时延迟 1s）。
  // window 会被 WebView2 周期性重建：守护内自愈数组 / console.error 捕获 / fetch 重包。
  await evaluate(`(() => {
    if (window.__bGuard) return true;
    const heal = () => {
      if (!Array.isArray(window.__bLog)) window.__bLog = [];
      if (!Array.isArray(window.__bErrs)) {
        window.__bErrs = [];
        const oe = console.error.bind(console);
        console.error = (...a) => { (window.__bErrs = window.__bErrs || []).push(a.map(x => { try { return typeof x === 'object' ? JSON.stringify(x) : String(x); } catch { return String(x); } }).join(' ').slice(0, 300)); oe(...a); };
      }
    };
    const textsOf = v => { const out = []; const walk = x => { if (!x || typeof x !== 'object') return; if (typeof x.text === 'string') out.push(x.text); for (const y of Object.values(x)) walk(y); }; walk(v); return out.join('|').slice(0, 200); };
    const wrap = () => {
      if (window.__bWrapped) return;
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
            const m = rec.path.match(/documents\\/([0-9a-f-]+)/);
            rec.doc = m ? m[1] : null;
            if (args.method === 'PUT' && /\\/work$/.test(rec.path)) { rec.gen = args.body?.generation; rec.text = textsOf(args.body?.document); }
          } catch (e) { rec.parseErr = String(e).slice(0, 80); }
          (window.__bLog = window.__bLog || []).push(rec);
          // 挂起注入：仅延迟命中标记字的旧章 PUT 响应（场景 b）
          if (rec.text && window.__delayMarker && rec.text.includes(window.__delayMarker)) {
            rec.delayed = true;
            await new Promise(r => setTimeout(r, 1000));
          }
          const resp = await orig(input, init);
          rec.done = Math.round(performance.now());
          rec.status = resp.status;
          try {
            const txt = await resp.clone().text();
            // Tauri 2 命令级错误（Err(ServiceError)）走 HTTP 400 且体为 {code,message}；
            // 业务成功 = HTTP ok 且体不是错误对象（双重判据，避免把 Stale 当成功）。
            let payload = null; try { payload = JSON.parse(txt); } catch {}
            if (payload && typeof payload.code === 'string' && typeof payload.message === 'string') rec.error = txt.slice(0, 200);
            rec.ok = resp.ok && rec.error === undefined;
            if (rec.text !== undefined) rec.newGen = payload?.generation;
            if (rec.method === 'GET' && /documents\\/[0-9a-f-]+$/.test(rec.path)) {
              try { rec.readText = textsOf(JSON.parse(txt)?.document); rec.readGen = JSON.parse(txt)?.generation; } catch {}
            }
            if (!resp.ok && rec.error === undefined) rec.error = txt.slice(0, 200);
          } catch { rec.ok = resp.ok; }
          return resp;
        }
        return orig(input, init);
      };
      window.__bWrapped = true;
    };
    heal(); wrap();
    window.__bGuard = setInterval(() => { try { heal(); wrap(); } catch {} }, 5);
    return true;
  })()`);
  await until(() => evaluate('Array.isArray(window.__bLog) && Boolean(window.__bGuard)'), 'IPC 钩子未存活');

  const mark = async label => evaluate(`(window.__bLog = window.__bLog || []).push({ mark: ${raw(label)}, t: Math.round(performance.now()) }); true`);
  const logSince = async label => evaluate(`(() => {
    const log = window.__bLog ?? [];
    const i = log.map(r => r.mark).lastIndexOf(${raw(label)});
    return log.slice(i + 1);
  })()`);
  const errsSince = async clear => {
    const errs = await evaluate('window.__bErrs ?? []');
    if (clear) await evaluate('(window.__bErrs || []).length = 0');
    return errs;
  };
  const puts = log => log.filter(r => r.method === 'PUT' && r.text !== undefined);

  // —— 建作品与三章底稿 ——
  await waitVisible('.onboarding');
  await buttonText('.onboarding-actions', '开始创作');
  await waitVisible('.bookshelf');
  await buttonText('.shelf-header-ops', '＋ 新建作品');
  await waitVisible('.modal-mask');
  await reactFill('.modal-form label:first-child input', 'QA边界123');
  assert.equal(await modalButton('新建作品', '创建'), true);
  await waitChapter('第一章');
  await focusEnd(); await type('甲底AAA1');
  await waitEditorText('甲底AAA1'); await waitSaved();
  await buttonText('.tree-actions', '新建章');
  await waitChapter('第二章');
  await focusEnd(); await type('乙底BBB2');
  await waitEditorText('乙底BBB2'); await waitSaved();
  await buttonText('.tree-actions', '新建章');
  await waitChapter('第三章');
  await focusEnd(); await type('丙底CCC3');
  await waitEditorText('丙底CCC3'); await waitSaved();
  // 从 IPC PUT 日志取三章完整 docId（PUT 比 GET 晚发出，避开启动期 window 重建丢日志）
  const docIds = await until(() => evaluate(`(() => {
    const out = {};
    for (const r of (window.__bLog ?? [])) {
      if (r.method === 'PUT' && r.text !== undefined) {
        if (r.text.includes('AAA1')) out.ch1 = r.doc;
        if (r.text.includes('BBB2')) out.ch2 = r.doc;
        if (r.text.includes('CCC3')) out.ch3 = r.doc;
      }
    }
    return (out.ch1 && out.ch2 && out.ch3) ? out : null;
  })()`), '三章 PUT 日志未取全');
  assert.ok(docIds.ch1 && docIds.ch2 && docIds.ch3, `三章 docId 未取全：${JSON.stringify(docIds)}`);
  console.log('docIds:', JSON.stringify(docIds));

  // —— 场景 d：无改动切章，generation 不空推 ——
  await mark('d-start');
  assert.equal(await docRow('第一章'), true);
  await waitChapter('第一章');
  await sleep(600); // 超过防抖窗口，若有空推早该发生
  assert.equal(await docRow('第三章'), true);
  await waitChapter('第三章');
  await sleep(600);
  const dLog = await logSince('d-start');
  assert.equal(puts(dLog).length, 0,
    `边界 d：无改动切章竟发出保存 PUT（dirtyRef 防线失效）：${JSON.stringify(puts(dLog))}`);
  assert.equal((await errsSince(true)).length, 0, '边界 d：无改动切章出现 console.error');
  console.log('通过：边界 d 无改动切章（三→一→三）零 PUT，generation 不空推（SQLite receipts 终检兜底）');

  // —— 场景 a：快速连点三章（同宏任务 A→B→C，A 有未落盘改稿）——
  assert.equal(await docRow('第一章'), true);
  await waitChapter('第一章');
  await waitSaved();
  await mark('a-start');
  await clickEditorEnd(); await focusEnd();
  // 同一 evaluate 内：注入改稿 → 连点第二章、第三章（间隔 <50ms，同宏任务）
  const aChain = await evaluate(`(() => {
    const body = document.querySelector('.editor-content .ProseMirror');
    body.focus();
    const w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let t = null; while (w.nextNode()) t = w.currentNode;
    const r = document.createRange();
    if (t) { r.setStart(t, t.length); r.collapse(true); } else { r.selectNodeContents(body); r.collapse(false); }
    getSelection().removeAllRanges(); getSelection().addRange(r);
    document.execCommand('insertText', false, '连点改稿');
    const rows = [...document.querySelectorAll('.tree-doc')];
    const find = n => rows.find(x => x.querySelector('.tree-doc-name')?.textContent === n);
    const b = find('第二章'); const c = find('第三章');
    if (!b || !c) return 'NO-ROWS';
    const t0 = performance.now();
    b.click(); c.click();
    return Math.round(performance.now() - t0);
  })()`);
  assert.notEqual(aChain, 'NO-ROWS');
  assert.ok(aChain < 50, `连点间隔应 <50ms，实际 ${aChain}ms`);
  await waitChapter('第三章');
  await sleep(1500); // 给任何残留定时器充分时间暴露
  const aLog = await logSince('a-start');
  const aPuts = puts(aLog);
  const aPutsCh1 = aPuts.filter(r => r.doc === docIds.ch1);
  const aPutsCh2 = aPuts.filter(r => r.doc === docIds.ch2);
  assert.equal(aPutsCh1.length, 1, `边界 a：第一章应恰有一笔补落盘，实际 ${JSON.stringify(aPuts)}`);
  assert.ok(aPutsCh1[0].text.includes('连点改稿') && aPutsCh1[0].text.includes('甲底AAA1'),
    `边界 a：第一章补落盘内容不完整：${JSON.stringify(aPutsCh1[0])}`);
  assert.equal(aPutsCh1[0].ok, true, `边界 a：第一章补落盘应成功（无 Stale）：${JSON.stringify(aPutsCh1[0])}`);
  assert.equal(aPutsCh2.length, 0, `边界 a：第二章被串写（switchSeqRef 失效）：${JSON.stringify(aPutsCh2)}`);
  assert.equal(await activeDocName(), '第三章', '边界 a：最终应停在第三章（最后一次点击说了算）');
  // 切回第一章验证显示完整（无改动切章，也顺带再验 d）
  assert.equal(await docRow('第一章'), true);
  await waitChapter('第一章');
  await until(async () => (await editorText()).length > 0, 'a 切回正文未加载');
  assert.equal(await editorText(), '甲底AAA1连点改稿', '边界 a：切回第一章显示丢字');
  assert.equal((await errsSince(true)).length, 0, '边界 a：出现 console.error');
  console.log('通过：边界 a 快速连点三章（同宏任务 <50ms）：停第三章、第一章改稿一笔完整落盘、第二章零串写');

  // —— 1.3.0（FINDING-123-A 修复回归）：补落盘成功后红点必须熄灭 ——
  // 场景 a 走的就是 switchDoc 补落盘路径；修复后成功分支带守卫调
  // onDirty?.(false)，且加载 effect 清 dirtyRef 后不再出现停红。
  {
    const dotOk = await evaluate("Boolean(document.querySelector('.tab-item.active .tab-dot.saved'))");
    if (!dotOk) {
      const diag = await evaluate(`(() => ({
        dot: document.querySelector('.tab-item.active .tab-dot')?.className ?? null,
        toasts: [...document.querySelectorAll('.toast')].map(t => t.textContent),
        errs: (window.__bErrs ?? []).slice(-5),
        tail: (window.__bLog ?? []).slice(-12),
      }))()`);
      console.error('红点取证:', JSON.stringify(diag, null, 1));
    }
    assert.equal(dotOk, true,
      '1.3.0：快速切章补落盘成功后标签圆点应为 saved（FINDING-123-A 未修复会停红）');
  }
  await until(async () => {
    const log = await evaluate('window.__bLog ?? []');
    return puts(log).some(r => r.doc === docIds.ch1 && r.ok === true && (r.text ?? '').includes('连点改稿'));
  }, 'b 前置：第一章连点改稿落盘未完成');
  // —— 快速切走再切回（<400ms 防抖窗口内，两向都走补落盘分支）后圆点仍应 saved ——
  await focusEnd(); await type('红点新字');
  await waitEditorText('红点新字');
  assert.equal(await evaluate("Boolean(document.querySelector('.tab-item.active .tab-dot.dirty'))"), true,
    '1.3.0：打字后圆点应立即变红（未落盘）');
  assert.equal(await docRow('第三章'), true); // 防抖窗口内切走 → 补落盘分支
  await waitChapter('第三章');
  assert.equal(await docRow('第一章'), true); // 立即切回（第三章无改稿，直切）
  await waitChapter('第一章');
  await waitEditorText('红点新字');
  await until(() => evaluate("Boolean(document.querySelector('.tab-item.active .tab-dot.saved'))"),
    '1.3.0：快速切章往返后圆点未熄灭（FINDING-123-A 回归失败）', 8000);
  assert.equal((await errsSince(true)).length, 0, '1.3.0 红点回归：出现 console.error');
  console.log('通过：1.3.0 红点回归（FINDING-123-A）：补落盘成功即熄红，快速往返后圆点 saved');

  // —— 场景 b：在途 PUT 挂起 1s，期间切走再点回旧章 ——
  await until(async () => {
    const log = await evaluate('window.__bLog ?? []');
    return puts(log).some(r => r.doc === docIds.ch1 && r.ok === true && (r.text ?? '').includes('连点改稿'));
  }, 'b 前置：第一章连点改稿落盘未完成');
  await mark('b-start');
  await evaluate(`window.__delayMarker = '挂起新字'; true`);
  await clickEditorEnd(); await focusEnd(); await type('挂起新字');
  await waitEditorText('挂起新字');
  const bDraft = await editorText();
  // 等防抖到期、PUT 已发出且被挂起（rec 已入日志但尚未 done）
  await until(async () => {
    const log = await logSince('b-start');
    return puts(log).some(r => r.text.includes('挂起新字') && r.delayed && r.done === undefined);
  }, 'b 挂起 PUT 未发出', 8000);
  await mark('b-switch');
  assert.equal(await docRow('第三章'), true); // 挂起期间切走
  await sleep(200); // PUT 仍在挂起
  assert.equal(await docRow('第一章'), true); // 挂起期间点回旧章
  // 实测行为记录：switchDoc(ch1) 时 currentDocRef 仍是 ch1（首次切换未完成），
  // 会早退；首次切换（→三章）在 PUT 落定后继续。最终停哪章如实记录。
  await sleep(1600);
  const bMidChapter = await activeDocName();
  console.log('边界 b 实测：挂起期间点回旧章后停在', JSON.stringify(bMidChapter));
  if (bMidChapter !== '第一章') {
    assert.equal(await docRow('第一章'), true);
  }
  await waitChapter('第一章');
  await until(async () => (await editorText()).length > 0, 'b 切回正文未加载');
  await sleep(400);
  assert.equal(await editorText(), bDraft, '边界 b：挂起竞态后第一章显示丢字');
  await evaluate(`window.__delayMarker = null; true`);
  const bLog = await logSince('b-start');
  const bPut = puts(bLog).find(r => r.text.includes('挂起新字'));
  assert.ok(bPut && bPut.ok === true, `边界 b：挂起 PUT 应最终成功：${JSON.stringify(bPut)}`);
  // 切回后的 loadWork GET 必须晚于挂起 PUT 落定（saveInFlightRef 等落定实证）
  const bBackGet = bLog.filter(r => r.method === 'GET' && r.doc === docIds.ch1 && r.readText !== undefined).pop();
  assert.ok(bBackGet && bBackGet.readText.includes('挂起新字'),
    `边界 b：切回 loadWork 读到旧快照（未等在途 PUT 落定）：${JSON.stringify(bBackGet)}`);
  assert.ok(bBackGet.t >= bPut.done, `边界 b：loadWork(${bBackGet.t}) 早于 PUT 落定(${bPut.done})`);
  assert.equal((await errsSince(true)).length, 0, '边界 b：出现 console.error');
  console.log('通过：边界 b 在途 PUT 挂起 1s：最终显示与落盘一致，loadWork 晚于 PUT 落定，无 Stale');

  // —— 场景 e：删除当前章（打字后 <400ms 同宏任务删章，例外路径）——
  assert.equal(await docRow('第二章'), true);
  await waitChapter('第二章');
  // 等第二章正文加载完成再打字（以正文为准，不依赖圆点时序）
  await waitEditorText('乙底BBB2');
  await mark('e-start');
  await clickEditorEnd(); await focusEnd();
  const eChain = await evaluate(`(async () => {
    const body = document.querySelector('.editor-content .ProseMirror');
    body.focus();
    const w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let t = null; while (w.nextNode()) t = w.currentNode;
    const r = document.createRange();
    if (t) { r.setStart(t, t.length); r.collapse(true); } else { r.selectNodeContents(body); r.collapse(false); }
    getSelection().removeAllRanges(); getSelection().addRange(r);
    const t0 = performance.now();
    document.execCommand('insertText', false, '删章改稿');
    const tb = [...document.querySelectorAll('button.tb')].find(b => b.title === '删除');
    if (!tb) return 'NO-DELETE-BUTTON';
    tb.click();
    const tick = () => new Promise(res => setTimeout(res, 0));
    let del = null;
    for (let i = 0; i < 200; i++) {
      const m = [...document.querySelectorAll('.modal-mask .modal')].find(x => x.querySelector('h2')?.textContent.trim() === '删除章节');
      del = m && [...m.querySelectorAll('button')].find(b => b.textContent.trim() === '删除');
      if (del) break;
      await tick();
    }
    if (!del) return 'NO-CONFIRM';
    del.click();
    return Math.round(performance.now() - t0);
  })()`);
  assert.equal(typeof eChain, 'number', `e 删章链未完成：${eChain}`);
  assert.ok(eChain < 400, `e 打字→确认删除应 <400ms，实际 ${eChain}ms`);
  await until(async () => (await evaluate(`[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|')`)).includes('已删除'), 'e 删除未完成', 8000);
  await waitChapter('第一章');
  await sleep(1500); // 残留定时器若有，早该到期反写
  const eLog = await logSince('e-start');
  const eBadPut = puts(eLog).filter(r => r.doc === docIds.ch2 || (r.text ?? '').includes('删章改稿'));
  assert.equal(eBadPut.length, 0, `边界 e：删除后仍有定时器反写已删章：${JSON.stringify(eBadPut)}`);
  const eErrs = await errsSince(true);
  assert.equal(eErrs.length, 0, `边界 e：删章路径出现 console.error：${JSON.stringify(eErrs)}`);
  assert.equal(await evaluate(`document.querySelectorAll('.tree-doc').length`), 2, '边界 e：删章后左树应剩两章');
  console.log('通过：边界 e 打字后 <400ms 删当前章：无残留反写、无报错、正确切到第一章');

  // —— 场景 c：真冲突（SQL 推进第三章 generation，UI 保存应 Stale 报错不静默）——
  assert.equal(await docRow('第三章'), true);
  await waitChapter('第三章');
  await waitEditorText('丙底CCC3');
  // TALEWEAVER_DATA_DIR 本身就是作品库根（作品目录直接在其下，无 projects 子层）
  const projectDir = join(temporary, 'projects', readdirSync(join(temporary, 'projects')).find(n => /^[0-9a-f-]{36}$/.test(n)));
  const dbPath = join(projectDir, 'database', 'project.db');
  {
    const db = new DatabaseSync(dbPath);
    const before = db.prepare('SELECT generation FROM autosave_state WHERE document_id = ?').get(docIds.ch3);
    db.prepare('UPDATE autosave_state SET generation = generation + 7 WHERE document_id = ?').run(docIds.ch3);
    db.close();
    console.log(`边界 c：SQL 推进第三章 generation ${before.generation} → ${before.generation + 7}（模拟别窗写入）`);
  }
  await mark('c-start');
  await clickEditorEnd(); await focusEnd(); await type('冲突改稿');
  await waitEditorText('冲突改稿');
  // 等防抖到期发出 PUT 并被 Stale 拒绝
  const cPut = await until(async () => {
    const p = puts(await logSince('c-start')).find(r => r.text.includes('冲突改稿'));
    return p && p.done !== undefined ? p : null;
  }, 'c 冲突 PUT 未发出', 8000);
  assert.equal(cPut.ok, false, `边界 c：gen 已被推进，PUT 应被拒：${JSON.stringify(cPut)}`);
  assert.ok(/conflict|已经更新/.test(cPut.error ?? ''), `边界 c：应为真冲突 Stale：${JSON.stringify(cPut)}`);
  // 报错不静默：console.error 走既有 reportSaveFailure 链路，且圆点保持未保存
  const cErrs = await until(async () => {
    const errs = await errsSince(false);
    return errs.some(x => /保存失败/.test(x) && /已经更新|conflict/.test(x)) ? errs : null;
  }, 'c 真冲突被静默（无 console.error 报错）', 8000);
  console.log('边界 c console.error:', JSON.stringify(cErrs));
  assert.equal(await evaluate("Boolean(document.querySelector('.tab-item.active .tab-dot.saved'))"), false,
    '边界 c：冲突后圆点不应显示已保存（改动仍未落盘）');
  await errsSince(true);
  console.log('通过：边界 c 真冲突 Stale 被拒 + console.error 报错不静默 + 未保存状态保留');

  // —— 终检：SQLite receipts 与 IPC 成功 PUT 一一对应（d 的落库佐证）——
  const allLog = await evaluate('window.__bLog ?? []');
  const okPuts = puts(allLog).filter(r => r.ok === true);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  // 删章会连带清掉该章 receipts（store.rs 删章事务），故只比对「仍存在的章」的
  // 成功 PUT 数；已删章零反写另由场景 e 的 IPC 断言 + documents/autosave_state 兜底。
  const alive = new Set(db.prepare('SELECT id FROM documents').all().map(r => r.id));
  const okAlivePuts = okPuts.filter(r => alive.has(r.doc));
  const receipts = db.prepare("SELECT COUNT(*) AS n FROM operation_receipts WHERE operation_kind = 'save_working_state'").get().n;
  const gens = Object.fromEntries(db.prepare('SELECT document_id, generation FROM autosave_state').all().map(r => [r.document_id, r.generation]));
  const ch2Row = db.prepare('SELECT COUNT(*) AS n FROM documents WHERE id = ?').get(docIds.ch2).n;
  db.close();
  assert.equal(receipts, okAlivePuts.length,
    `终检：receipts(${receipts}) 应等于存活章成功 PUT 数(${okAlivePuts.length})——不等说明有空推或漏记`);
  assert.equal(ch2Row, 0, '终检：第二章应已从库中删除');
  assert.equal(gens[docIds.ch2], undefined, '终检：已删章不应残留 autosave_state');
  // 第一章：底稿1 + 连点改稿1 + 红点新字1 + 挂起新字1 = 4；第三章：底稿1（c 冲突被拒不推进）+ SQL 推进 7 = 8
  assert.equal(gens[docIds.ch1], 4, `终检：第一章 generation 应为 4（无空推），实际 ${gens[docIds.ch1]}`);
  assert.equal(gens[docIds.ch3], 8, `终检：第三章 generation 应为 8（底稿1+SQL7，冲突不推进），实际 ${gens[docIds.ch3]}`);
  assert.equal(uncaught.length, 0, `全程未捕获异常：${JSON.stringify(uncaught)}`);
  console.log('通过：终检 SQLite receipts == 成功 PUT 数、各章 generation 精确匹配、已删章无残留、全程无未捕获异常');
  console.log('QA 1.2.3 独立边界 a-e 全部通过');
  success = true;
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
  await sleep(600);
  if (!success) console.error('未完成，保留目录:', temporary);
  else console.log('隔离库（可清理）:', temporary);
}
process.exit(success ? 0 : 1);