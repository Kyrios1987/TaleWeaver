// QA 独立边界回归：1.2.1「恢复后编辑器不刷新」+ 1.2.2「恢复与自动保存竞态」修复。
//
// 不采信工程师自测：本脚本用 release/TaleWeaver-Setup-1.2.2.exe 同源的
// release/portable-1.2.2/TaleWeaver.exe（发布产物）+ 双隔离临时库 + CDP，
// 覆盖 desktop-smoke.mjs 之外的路径：
//   a. 恢复到非最后加载版（对照，旧代码也能过）：A→定稿v1→B→定稿v2→C(不定稿)
//      →恢复v1 应即时显示 A；再恢复v2 应即时显示 B。
//   b. 原缺陷精确复现路径：切章加载某版后打字（不定稿）→恢复该章刚才加载的
//      那一版：编辑器应即时回到加载版内容（1.2.0 及以前在此跳过刷新）。
//   c. 反写检查：恢复后等 ≥1s（过 400ms 防抖），重载读库确认正文=恢复版本。
//   d. 逐键防线无回归：连续打字 20+ 字，无光标跳动/内容重置；字数即时更新。
//   e. 切章往返：恢复后切别章再切回，内容仍正确。
//
// 双隔离铁律（交接文档 §9.1）：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER
// 缺一不可。用法：node tests/qa-restore-refresh-boundary.mjs [exe 路径]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa-restore-'));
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
let launchError;
app.on('error', error => { launchError = error; });

async function until(read, message, timeout = 15000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const value = await read(); if (value) return value; } catch (error) { last = error; }
    await sleep(100);
  }
  throw new Error(`${message}${last ? `: ${last.message}` : ''}`);
}

let socket;
let success = false;
const errors = [];
try {
  const target = await until(async () => {
    if (launchError) throw launchError;
    if (app.exitCode !== null) throw new Error(`桌面应用退出 ${app.exitCode}`);
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await response.json()).find(item => item.type === 'page' && item.webSocketDebuggerUrl);
  }, '无法连接隔离桌面窗口', 25000);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    socket.addEventListener('open', res, { once: true });
    socket.addEventListener('error', rej, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  socket.onmessage = event => {
    const packet = JSON.parse(event.data);
    if (packet.method === 'Runtime.exceptionThrown') errors.push(packet.params.exceptionDetails);
    if (!packet.id || !pending.has(packet.id)) return;
    const { resolve: res, reject } = pending.get(packet.id);
    pending.delete(packet.id);
    if (packet.error) reject(new Error(packet.error.message)); else res(packet.result);
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { resolve: res, reject: rej });
    socket.send(JSON.stringify({ id, method, params }));
  });
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }
  const raw = JSON.stringify;
  // 只读观测：console.error 捕获（restoreRevision 失败只 console.error）
  await evaluate(`(() => {
    window.__consoleErrors = [];
    const origError = console.error.bind(console);
    console.error = (...args) => { window.__consoleErrors.push(args.map(String).join(' ').slice(0, 300)); origError(...args); };
    return true;
  })()`);
  const el = selector => `document.querySelector(${raw(selector)})`;
  const text = selector => evaluate(`${el(selector)}?.textContent ?? ''`);
  const visible = selector => evaluate(`Boolean(${el(selector)}?.getClientRects().length)`);
  const waitVisible = selector => until(() => visible(selector), `界面未显示 ${selector}`);
  const waitGone = selector => until(async () => !(await visible(selector)), `界面未隐藏 ${selector}`);
  const buttonText = async (container, label) => {
    const clicked = await evaluate(`(() => {
      const button = [...document.querySelectorAll(${raw(`${container} button`)})]
        .find(button => button.textContent.trim() === ${raw(label)} && button.getClientRects().length);
      if (!button) return false;
      button.click(); return true;
    })()`);
    assert.equal(clicked, true, `找不到按钮 ${label}`);
  };
  const reactFill = (selector, value) => evaluate(`(() => {
    const input = ${el(selector)};
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, ${raw(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input.value;
  })()`);
  const modalWith = heading => evaluate(`(() => {
    const modal = [...document.querySelectorAll('.modal-mask .modal')]
      .find(item => item.querySelector('h2')?.textContent.trim() === ${raw(heading)} && item.getClientRects().length);
    return Boolean(modal);
  })()`);
  const modalButton = (heading, label) => evaluate(`(() => {
    const modal = [...document.querySelectorAll('.modal-mask .modal')]
      .find(item => item.querySelector('h2')?.textContent.trim() === ${raw(heading)});
    const button = modal && [...modal.querySelectorAll('button')].find(item => item.textContent.trim() === ${raw(label)});
    if (!button) return false;
    button.click(); return true;
  })()`);
  // 中文注入用 DOM execCommand('insertText')（真实 DOM 变更 + input 事件，PM 正常拾取）
  const type = async value => {
    const inserted = await evaluate(`document.execCommand('insertText', false, ${raw(value)})`);
    if (!inserted) await send('Input.insertText', { text: value });
  };
  const key = async (keyName, code) => {
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: keyName, windowsVirtualKeyCode: code });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, windowsVirtualKeyCode: code });
  };
  const focusEnd = () => evaluate(`(() => { const body = document.querySelector('.editor-content .ProseMirror');
    body.focus();
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let lastText = null; while (walker.nextNode()) lastText = walker.currentNode;
    const range = document.createRange();
    if (lastText) { range.setStart(lastText, lastText.length); range.collapse(true); }
    else { range.selectNodeContents(body); range.collapse(false); }
    getSelection().removeAllRanges(); getSelection().addRange(range); })()`);
  // 面板点击会把选区挪走：派发真实鼠标事件到末段（PM 按坐标解析 pos）再兜底 DOM 选区
  const clickEditorEnd = () => evaluate(`(() => { const body = document.querySelector('.editor-content .ProseMirror');
    const last = body.lastElementChild ?? body;
    const rect = last.getBoundingClientRect();
    const options = { bubbles: true, cancelable: true, clientX: rect.right - 2, clientY: rect.bottom - 4 };
    last.dispatchEvent(new MouseEvent('mousedown', options));
    last.dispatchEvent(new MouseEvent('mouseup', options));
    last.dispatchEvent(new MouseEvent('click', options)); })()`);
  const editorText = () => text('.editor-content .ProseMirror');
  const selectionInEditor = () => evaluate(`(() => {
    const body = document.querySelector('.editor-content .ProseMirror');
    const sel = getSelection();
    return Boolean(sel.anchorNode && body && body.contains(sel.anchorNode));
  })()`);
  const waitEditorText = async (expected, timeout = 10000) => {
    try { await until(async () => (await editorText()).includes(expected), `正文缺少 ${expected}`, timeout); }
    catch (error) {
      const state = await evaluate(`({ text: document.querySelector('.editor-content .ProseMirror')?.textContent,
        toasts: [...document.querySelectorAll('.toast')].map(item => item.textContent),
        consoleErrors: window.__consoleErrors ?? [] })`);
      throw new Error(`${error.message}。${JSON.stringify(state)}`);
    }
  };
  const docRow = label => evaluate(`(() => {
    const row = [...document.querySelectorAll('.tree-doc')]
      .find(item => item.querySelector('.tree-doc-name')?.textContent === ${raw(label)});
    if (!row) return false;
    row.click(); return true;
  })()`);
  const activeDocName = () => text('.tree-doc.active .tree-doc-name');
  const waitChapter = name => until(async () =>
    (await activeDocName()) === name && await visible('.editor-content .ProseMirror'), `未切到 ${name}`);
  const waitSaved = () => until(() => evaluate("Boolean(document.querySelector('.tab-item.active .tab-dot.saved'))"), '草稿未落盘');
  const openVersions = async () => {
    if (!(await visible('.rev-item'))) {
      await evaluate(`[...document.querySelectorAll('.rail-btn')].find(button => button.title === '版本').click()`);
      await waitVisible('.rev-item');
    }
    await waitText2('.panel-title', '版本');
  };
  const waitText2 = async (selector, expected) =>
    until(async () => (await text(selector)).includes(expected), `缺少 ${expected} 于 ${selector}`);
  // 恢复指定名称的版本并断言「即时」刷新（不 reload、不切章）
  const restoreVersion = async (name, expectedText, forbidden) => {
    await openVersions();
    await evaluate(`[...document.querySelectorAll('.rev-item')].find(item => item.textContent.includes(${raw(name)})).click()`);
    await waitVisible('.revision-view');
    await buttonText('.revision-view', '恢复这一版为当前稿');
    await waitVisible('.rev-confirm');
    await buttonText('.rev-confirm-ops', '确认恢复');
    await until(async () => {
      const body = await editorText();
      return body.includes(expectedText) && (!forbidden || !body.includes(forbidden));
    }, `恢复「${name}」后同章编辑器未即时刷新`, 8000);
  };
  const commitVersion = async name => {
    await evaluate(`[...document.querySelectorAll('button.tb')].find(button => button.title.startsWith('定稿')).click()`);
    await until(() => modalWith('定稿'), '定稿弹窗未打开');
    await reactFill('.modal-mask .modal label input', name);
    assert.equal(await modalButton('定稿', '定稿'), true);
    await waitGone('.modal-mask');
  };

  await send('Runtime.enable');
  await send('Page.bringToFront');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });

  // —— 引导 → 新建作品（两章）——
  await waitVisible('.onboarding');
  await buttonText('.onboarding-actions', '开始创作');
  await waitGone('.onboarding');
  await waitVisible('.bookshelf');
  await buttonText('.shelf-header-ops', '＋ 新建作品');
  await until(() => modalWith('新建作品'), '新建作品弹窗未打开');
  await reactFill('.modal-form label:first-child input', 'QA边界回归');
  assert.equal(await modalButton('新建作品', '创建'), true);
  await waitGone('.modal-mask');
  await waitChapter('第一章');
  console.log('通过：引导与新建作品（release 1.2.2 exe，双隔离临时库）');

  // —— 场景 a：恢复到非最后加载版（对照路径）——
  // 第一章：写 A → 定稿 v1 → 改 B → 定稿 v2 → 改 C（不定稿）
  await focusEnd(); await type('青山初稿内容甲');
  await waitEditorText('青山初稿内容甲');
  await waitSaved();
  await commitVersion('甲版');
  await clickEditorEnd(); await focusEnd(); await type('乙');
  await until(async () => (await editorText()).endsWith('乙'), '乙未追加到段尾');
  await waitSaved();
  await commitVersion('乙版');
  await clickEditorEnd(); await focusEnd(); await type('丙');
  await until(async () => (await editorText()).endsWith('丙'), '丙未追加到段尾');
  await waitSaved();
  const draftC = await editorText();
  assert.equal(draftC, '青山初稿内容甲乙丙');
  // 恢复 v1（非最后加载版）：应即时显示 A，无乙丙
  await restoreVersion('甲版', '青山初稿内容甲', '乙');
  assert.equal(await editorText(), '青山初稿内容甲', '恢复甲版后正文应精确等于甲版');
  assert.equal(await activeDocName(), '第一章', '恢复不应导致切章');
  console.log('通过：场景 a-1 恢复非最后加载版（甲版）即时显示 A（对照路径）');
  // 反写检查（数据侧）：等 ≥1s 过防抖 → 重载读库
  await sleep(1200);
  assert.equal(await editorText(), '青山初稿内容甲', '防抖窗口后编辑器被反写');
  await send('Page.reload');
  await waitVisible('.editor-content .ProseMirror');
  await waitChapter('第一章');
  await waitEditorText('青山初稿内容甲');
  assert.equal(await editorText(), '青山初稿内容甲', '重载读库：落盘应为甲版内容，无乙丙回流');
  console.log('通过：场景 c-1 恢复甲版后重载读库，落盘=甲版，无旧内容反写');
  // 再恢复 v2：应即时显示 B（此时编辑器/缓存均为甲版，v2 是「非最后加载版」）
  await restoreVersion('乙版', '青山初稿内容甲乙', '丙');
  assert.equal(await editorText(), '青山初稿内容甲乙', '恢复乙版后正文应精确等于乙版');
  await sleep(1200);
  assert.equal(await editorText(), '青山初稿内容甲乙', '防抖窗口后编辑器被反写（乙版）');
  console.log('通过：场景 a-2 再恢复乙版即时显示 B');

  // —— 场景 b：原缺陷精确复现路径 ——
  // 新建第二章 → 写加载版内容 → 定稿 → 切走再切回（编辑器外部加载该版）→
  // 打字（不定稿，work state 不回写、lastLoadedRef 过时）→ 恢复「刚才加载的那一版」
  await buttonText('.tree-actions', '新建章');
  await waitChapter('第二章');
  await focusEnd(); await type('夜航定稿正文');
  await waitEditorText('夜航定稿正文');
  await waitSaved();
  await commitVersion('夜航初版');
  await waitSaved();
  // 切走再切回：确保「夜航初版」是编辑器最后一次外部加载的内容
  assert.equal(await docRow('第一章'), true);
  await waitChapter('第一章');
  await waitEditorText('青山初稿内容甲乙');
  assert.equal(await docRow('第二章'), true);
  await waitChapter('第二章');
  await waitEditorText('夜航定稿正文');
  // 打字不定稿（关键：不 waitSaved，让编辑器内容 ≠ work state、lastLoadedRef 过时）。
  // 版本面板先开好（开面板动作在打字前完成），打字后只需 预览→恢复→确认 三次
  // 点击，正常 UI 手速即可落在 400ms 防抖窗口内 —— 这正是 1.2.1 修复的目标路径。
  //
  // 历史缺陷（1.2.1 及以前，QA 取证）：restoreRevision 未清在途防抖 saveTimer，
  // 快速恢复被防抖闭包用新 generation 反写落盘、慢速恢复被 Stale 拒绝。
  // ✅ 1.2.2 已修复（restoreRevision 开头 clearTimeout）：本段 b/c-2 现在
  // 直接断言快速恢复后落盘=恢复版，不再有 KNOWN-ISSUE 绕行。
  // 面板预开 + 版本预览预开（打字前完成，不占防抖窗口）
  await openVersions();
  await evaluate(`[...document.querySelectorAll('.rev-item')].find(item => item.textContent.includes('夜航初版')).click()`);
  await waitVisible('.revision-view');
  // 页内一体链：光标末段→打字→（同帧微任务内）恢复→确认，全程 <400ms 防抖。
  // 这是原缺陷的精确触发条件：打字未落盘（work/lastLoadedRef 停在加载版），
  // 恢复的恰是加载版，且恢复时防抖定时器仍在途（1.2.2 应将其作废）。
  const chainResult = await evaluate(`(async () => {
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
    window.__chainT0 = performance.now();
    document.execCommand('insertText', false, '临时改稿字样');
    window.__chainT1 = performance.now();
    // 打字已进 PM。立即在同一任务链里点恢复确认（防抖计时器尚未到期）。
    // React 状态刷新走 MessageChannel 宏任务：用 setTimeout(0) 让出主循环
    // 使确认按钮渲染出来（仍远小于 400ms 防抖）。
    const find = (sel, label) => [...document.querySelectorAll(sel)]
      .find(item => item.textContent.includes(label) && item.getClientRects().length);
    const tick = () => new Promise(res => setTimeout(res, 0));
    const restoreBtn = find('.revision-view button', '恢复这一版为当前稿');
    if (!restoreBtn) return 'NO-RESTORE-BUTTON';
    restoreBtn.click();
    // React 渲染确认框需要让出主循环（MessageChannel 宏任务）
    const confirmBtn = () => [...document.querySelectorAll('.rev-confirm-ops button')]
      .find(item => item.textContent.trim() === '确认恢复' && item.getClientRects().length);
    let tries = 0;
    for (; tries < 200 && !confirmBtn(); tries++) await tick();
    const btn = confirmBtn();
    if (!btn) return 'NO-CONFIRM-BUTTON';
    btn.click();
    window.__chainT2 = performance.now();
    return true;
  })()`);
  assert.equal(chainResult, true, `页内快速恢复链未完成：${chainResult}`);
  console.log('链耗时(ms):', JSON.stringify(await evaluate(`({
    type: Math.round(window.__chainT1 - window.__chainT0),
    clicks: Math.round(window.__chainT2 - window.__chainT1),
    total: Math.round(window.__chainT2 - window.__chainT0),
  })`)));
  await until(async () => {
    const body = await editorText();
    return body.includes('夜航定稿正文') && !body.includes('临时改稿字样');
  }, '原缺陷路径：恢复后同章编辑器未即时刷新', 8000);
  assert.equal(await editorText(), '夜航定稿正文', '原缺陷路径：恢复后应立即回到加载版内容');
  assert.equal(await activeDocName(), '第二章', '恢复不应导致切章');
  const restoreToast = await evaluate(`[...document.querySelectorAll('.toast')].map(t => t.textContent).join('|')`);
  assert.match(restoreToast, /已恢复到「夜航初版」/, `恢复流程未真正完成（toast=${restoreToast}）`);
  console.log('通过：场景 b 原缺陷精确复现路径（切章加载→打字不定稿→恢复该版）即时刷新');
  // 反写检查：等 ≥1s（过 400ms 防抖）→ 重载读库
  await sleep(1200);
  const editorAfterDebounce = await editorText();
  await send('Page.reload');
  await waitVisible('.editor-content .ProseMirror');
  await waitChapter('第一章');
  assert.equal(await docRow('第二章'), true);
  await waitChapter('第二章');
  await until(async () => (await editorText()).length > 0, '重载后第二章正文未加载');
  await sleep(300); // 让可能的异步加载稳定，读到最终落盘内容
  const persistedAfterRestore = await editorText();
  // 1.2.2 竞态修复后直接断言：快速恢复（在途防抖被 clearTimeout 作废）
  // 落盘必须=恢复版，不允许改稿回流（1.2.1 及以前此处被在途防抖反写）。
  assert.equal(editorAfterDebounce, '夜航定稿正文', '防抖窗口后编辑器被改稿反写');
  assert.equal(persistedAfterRestore, '夜航定稿正文',
    '快速恢复后落盘应为恢复版（1.2.2 已清在途防抖），检测到改稿回流即竞态修复回归');
  console.log('通过：场景 c-2 快速恢复后重载读库，落盘=恢复版，无在途防抖反写（1.2.2 竞态修复）');

  // —— 场景 j：连续两次快速恢复（甲版→乙版，每次都打字后 <400ms 恢复）——
  // 验证 clearTimeout 不留残留定时器：两次快速恢复都应即时刷新且落盘干净。
  // c-2 重载停在第二章，先切回第一章（甲版/乙版所在章）再开版本面板。
  assert.equal(await docRow('第一章'), true);
  await waitChapter('第一章');
  await waitEditorText('青山初稿内容甲乙');
  await openVersions();
  // 第一次快速恢复：打字→页内一体链恢复甲版
  await evaluate(`[...document.querySelectorAll('.rev-item')].find(item => item.textContent.includes('甲版')).click()`);
  await waitVisible('.revision-view');
  const quickChain = async injectText => evaluate(`(async () => {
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
    document.execCommand('insertText', false, ${raw(injectText)});
    const find = (sel, label) => [...document.querySelectorAll(sel)]
      .find(item => item.textContent.includes(label) && item.getClientRects().length);
    const tick = () => new Promise(res => setTimeout(res, 0));
    const restoreBtn = find('.revision-view button', '恢复这一版为当前稿');
    if (!restoreBtn) return 'NO-RESTORE-BUTTON';
    restoreBtn.click();
    const confirmBtn = () => [...document.querySelectorAll('.rev-confirm-ops button')]
      .find(item => item.textContent.trim() === '确认恢复' && item.getClientRects().length);
    let tries = 0;
    for (; tries < 200 && !confirmBtn(); tries++) await tick();
    const btn = confirmBtn();
    if (!btn) return 'NO-CONFIRM-BUTTON';
    btn.click();
    return true;
  })()`);
  assert.equal(await quickChain('快改一'), true, '第一次快速恢复链未完成');
  await until(async () => (await editorText()) === '青山初稿内容甲', '第一次快速恢复未即时刷新', 8000);
  // 第二次快速恢复：紧接着打字→恢复乙版（上一恢复的定时器若残留会在此反写）
  await evaluate(`[...document.querySelectorAll('.rev-item')].find(item => item.textContent.includes('乙版')).click()`);
  await waitVisible('.revision-view');
  assert.equal(await quickChain('快改二'), true, '第二次快速恢复链未完成');
  await until(async () => (await editorText()) === '青山初稿内容甲乙', '第二次快速恢复未即时刷新', 8000);
  await sleep(1200); // 过两次防抖窗口
  assert.equal(await editorText(), '青山初稿内容甲乙', '连续快速恢复后编辑器被残留定时器反写');
  await send('Page.reload');
  await waitVisible('.editor-content .ProseMirror');
  await waitChapter('第一章');
  await waitEditorText('青山初稿内容甲乙');
  assert.equal(await editorText(), '青山初稿内容甲乙', '连续快速恢复后重载读库应=乙版，无快改回流');
  console.log('通过：场景 j 连续两次快速恢复（甲→乙）每次干净，无残留定时器反写');
  // 回第二章继续
  assert.equal(await docRow('第二章'), true);
  await waitChapter('第二章');
  await waitEditorText('夜航定稿正文');

  // —— 场景 h：慢速恢复（改稿已落盘 gen+1 后再恢复）——
  // 上轮取证的慢速路径是「防抖在途时 restore 拿旧 generation 被 Stale 拒」；
  // 本段构造更明确的慢速：打字→等绿点（改稿已完整落盘、generationRef 已推进）
  // →再恢复。1.2.2 应成功无「恢复失败」，重载读库=恢复版。
  await clickEditorEnd(); await focusEnd(); await type('慢速改稿');
  await until(async () => (await editorText()).endsWith('慢速改稿'), '慢速改稿未进编辑器');
  await waitSaved(); // 改稿已落盘 gen+1（防抖定时器已到期完成）
  await sleep(600);
  await restoreVersion('夜航初版', '夜航定稿正文', '改稿');
  assert.equal(await editorText(), '夜航定稿正文', '慢速恢复后正文应=恢复版');
  const slowToast = await evaluate(`[...document.querySelectorAll('.toast')].map(t => t.textContent).join('|')`);
  assert.match(slowToast, /已恢复到「夜航初版」/, `慢速恢复不应失败（toast=${slowToast}）`);
  assert.doesNotMatch(slowToast, /恢复失败/, '慢速恢复误报失败（Stale 回归）');
  await sleep(1200);
  await send('Page.reload');
  await waitVisible('.editor-content .ProseMirror');
  await waitChapter('第一章');
  assert.equal(await docRow('第二章'), true);
  await waitChapter('第二章');
  await waitEditorText('夜航定稿正文');
  assert.equal(await editorText(), '夜航定稿正文', '慢速恢复后重载读库应=恢复版，无改稿回流');
  console.log('通过：场景 h 慢速恢复（改稿已落盘 gen+1 后恢复）成功无失败，落盘=恢复版');

  // —— 场景 i：恢复失败保底（CDP 故障注入，验证工程师声称的不丢字）——
  // 拦 window.fetch 的 ipc: 帧：仅把「PUT …/work 且正文不含目标标记」的
  // 恢复提交改为 rejected Response（{code:'storage',…}，与后端 ServiceError
  // 同构），其余请求原样放行。恢复应失败（toast「恢复失败，请重试」）、
  // 编辑器改稿原样保留；解除注入后再打一字 → 自动保存应把完整改稿落盘。
  await clickEditorEnd(); await focusEnd(); await type('保底改稿');
  await until(async () => (await editorText()).endsWith('保底改稿'), '保底改稿未进编辑器');
  const draftForFailure = await editorText();
  await evaluate(`(() => {
    if (window.__failGuard) return true;
    window.__failHits = 0;
    const textsOf = v => { const out = []; const walk = x => { if (!x || typeof x !== 'object') return; if (typeof x.text === 'string') out.push(x.text); for (const y of Object.values(x)) walk(y); }; walk(v); return out.join('|'); };
    const wrap = () => {
      if (window.__failWrapped) return;
      const orig = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = String(typeof input === 'string' ? input : input?.url ?? '');
        if (window.__failRestore && (url.startsWith('ipc:') || url.includes('ipc.localhost'))) {
          try {
            const b = init?.body;
            const s = typeof b === 'string' ? b : (b ? new TextDecoder().decode(b) : '');
            const args = s ? JSON.parse(s) : {};
            if (args.method === 'PUT' && /\\/work$/.test(String(args.path ?? ''))) {
              const text = textsOf(args.body?.document);
              if (!text.includes('保底改稿')) { // 恢复提交的是干净版 → 注入失败
                window.__failHits++;
                return new Response(JSON.stringify({ code: 'storage', message: 'QA 注入：模拟恢复落盘失败' }), { status: 500 });
              }
            }
          } catch { /* 解析失败原样放行 */ }
        }
        return orig(input, init);
      };
      window.__failWrapped = true;
    };
    wrap();
    window.__failGuard = setInterval(() => { try { if (!window.__failWrapped) { window.__failWrapped = false; wrap(); } } catch {} }, 5);
    return true;
  })()`);
  await evaluate('window.__failRestore = true; window.__failHits = 0; true');
  // 走正常 UI 恢复：restore 的 PUT 会被注入失败（reload 后面板已重置，需重开）
  await openVersions();
  await evaluate(`[...document.querySelectorAll('.rev-item')].find(item => item.textContent.includes('夜航初版')).click()`);
  await waitVisible('.revision-view');
  await buttonText('.revision-view', '恢复这一版为当前稿');
  await waitVisible('.rev-confirm');
  await buttonText('.rev-confirm-ops', '确认恢复');
  await until(() => evaluate(`window.__failHits > 0`), '故障注入未命中恢复 PUT（hook 失效？）', 8000);
  await until(async () => (await evaluate(`[...document.querySelectorAll('.toast')].map(t => t.textContent).join('|')`)).includes('恢复失败'), '恢复失败 toast 未出现', 8000);
  assert.equal(await editorText(), draftForFailure, '恢复失败后编辑器改稿应原样保留（不丢字）');
  // 解除注入 → 再打一字触发自动保存 → 完整改稿应落盘
  await evaluate('window.__failRestore = false; clearInterval(window.__failGuard); true');
  await clickEditorEnd(); await focusEnd(); await type('续');
  await until(async () => (await editorText()).endsWith('续'), '续字未进编辑器');
  const draftAfterRetry = await editorText();
  await waitSaved();
  await sleep(600);
  await send('Page.reload');
  await waitVisible('.editor-content .ProseMirror');
  await waitChapter('第一章');
  assert.equal(await docRow('第二章'), true);
  await waitChapter('第二章');
  await waitEditorText('保底改稿');
  assert.equal(await editorText(), draftAfterRetry, '恢复失败后下次编辑的自动保存应把完整改稿落盘（失败保底）');
  console.log('通过：场景 i 恢复失败（故障注入）改稿保留，下次编辑自动保存完整落盘，不丢字');
  // 清场：把第二章恢复回干净版，供后续场景使用
  await restoreVersion('夜航初版', '夜航定稿正文', '改稿');
  await waitSaved();

  // —— 场景 e：恢复后切章往返 ——
  assert.equal(await docRow('第一章'), true);
  await waitChapter('第一章');
  await waitEditorText('青山初稿内容甲乙');
  assert.doesNotMatch(await editorText(), /丙|夜航/);
  assert.equal(await docRow('第二章'), true);
  await waitChapter('第二章');
  await waitEditorText('夜航定稿正文');
  assert.doesNotMatch(await editorText(), /临时改稿/);
  console.log('通过：场景 e 恢复后切章往返，两章内容各自正确');

  // —— 场景 d：逐键防线无回归（连续 26 字，光标不丢、内容不重置、字数即时）——
  await clickEditorEnd(); await focusEnd();
  const chars = '春风又绿江南岸明月何时照我还千山鸟飞绝万径人踪灭孤舟蓑笠翁独钓寒江雪'.slice(0, 26);
  const base = await editorText();
  for (let i = 0; i < chars.length; i++) {
    await type(chars[i]);
    // 每键之后：内容必须是「底稿 + 已输入前缀」精确前缀增长（无重置/丢字/重排）
    const expected = base + chars.slice(0, i + 1);
    const actual = await editorText();
    assert.equal(actual, expected, `第 ${i + 1} 键后正文异常（疑似逐键重置防线回归）`);
    assert.equal(await selectionInEditor(), true, `第 ${i + 1} 键后光标丢出编辑器`);
  }
  await waitText2('.word-count', `字数 ${base.length + 26} /`);
  await waitSaved();
  console.log('通过：场景 d 连续逐键 26 字无重置无光标丢失，字数即时更新并落盘（恢复后自动保存正常）');

  // —— 场景 k：打字后 <400ms 内立即定稿（flushSave 先行，定稿应含刚打的字）——
  // 页内一体链：打字→点定稿工具栏→填版本名→点定稿，全程远小于 400ms 防抖。
  // finalize 先 await flushSave（清定时器+落盘最新稿）再 createRevision，
  // 定稿内容必须含刚打的字，无 Stale、无「定稿失败」。
  // 同时挂 fetch IPC 记录（5ms 守护重包），取证 flushSave 的 PUT 内容。
  await evaluate(`(() => {
    if (window.__kLogGuard) return true;
    window.__kLog = [];
    const textsOf = v => { const out = []; const walk = x => { if (!x || typeof x !== 'object') return; if (typeof x.text === 'string') out.push(x.text); for (const y of Object.values(x)) walk(y); }; walk(v); return out.join('|').slice(0, 120); };
    const wrap = () => {
      if (window.__kWrapped) return;
      const orig = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = String(typeof input === 'string' ? input : input?.url ?? '');
        if (url.startsWith('ipc:') || url.includes('ipc.localhost')) {
          try {
            const b = init?.body;
            const s = typeof b === 'string' ? b : (b ? new TextDecoder().decode(b) : '');
            const args = s ? JSON.parse(s) : {};
            const rec = { t: Math.round(performance.now()), method: args.method, path: String(args.path ?? '').slice(-30) };
            if (args.method === 'PUT' && /\\/work$/.test(String(args.path ?? ''))) { rec.gen = args.body?.generation; rec.text = textsOf(args.body?.document); }
            if (args.method === 'POST' && /\\/revisions$/.test(String(args.path ?? ''))) { rec.gen = args.body?.generation; rec.label = args.body?.label; }
            window.__kLog.push(rec);
            const resp = await orig(input, init);
            rec.ok = resp.ok; rec.status = resp.status;
            return resp;
          } catch (e) { window.__kLog.push({ err: String(e).slice(0, 80) }); }
        }
        return orig(input, init);
      };
      window.__kWrapped = true;
    };
    wrap();
    window.__kLogGuard = setInterval(() => { try { wrap(); } catch {} }, 5);
    return true;
  })()`);
  const finalizeChain = await evaluate(`(async () => {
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
    window.__finT0 = performance.now();
    document.execCommand('insertText', false, '快定稿');
    window.__finDbg = { textAfterType: body.textContent };
    const tick = () => new Promise(res => setTimeout(res, 0));
    const tb = [...document.querySelectorAll('button.tb')].find(b => b.title.startsWith('定稿'));
    if (!tb) return 'NO-FINALIZE-BUTTON';
    tb.click();
    let input = null; let tries = 0;
    for (; tries < 200; tries++) {
      input = [...document.querySelectorAll('.modal-mask .modal label input')].find(i => i.getClientRects().length);
      if (input) break;
      await tick();
    }
    if (!input) return 'NO-MODAL-INPUT';
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '快定版');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    const modal = [...document.querySelectorAll('.modal-mask .modal')].find(m => m.querySelector('h2')?.textContent.trim() === '定稿');
    const ok = modal && [...modal.querySelectorAll('button')].find(b => b.textContent.trim() === '定稿');
    if (!ok) return 'NO-MODAL-OK';
    window.__finDbg.textBeforeOk = body.textContent;
    ok.click();
    window.__finT1 = performance.now();
    return true;
  })()`);
  assert.equal(finalizeChain, true, `快速定稿链未完成：${finalizeChain}`);
  console.log('定稿链耗时(ms):', await evaluate('Math.round(window.__finT1 - window.__finT0)'));
  console.log('定稿链调试:', JSON.stringify(await evaluate('window.__finDbg')));
  await waitGone('.modal-mask');
  const finToast = await evaluate(`[...document.querySelectorAll('.toast')].map(t => t.textContent).join('|')`);
  console.log('定稿后即时状态:', JSON.stringify(await evaluate(`({
    toast: [...document.querySelectorAll('.toast')].map(t => t.textContent),
    text: document.querySelector('.editor-content .ProseMirror')?.textContent,
    wc: document.querySelector('.word-count')?.textContent,
    saved: Boolean(document.querySelector('.tab-item.active .tab-dot.saved')),
    consoleErrors: window.__consoleErrors ?? [],
  })`)));
  await until(async () => (await evaluate(`[...document.querySelectorAll('.toast')].map(t => t.textContent).join('|')`)).includes('已定稿'), '快速定稿未成功', 8000);
  assert.doesNotMatch(await evaluate(`[...document.querySelectorAll('.toast')].map(t => t.textContent).join('|')`), /定稿失败|失败/, '快速定稿误报失败');
  // 版本面板预览「快定版」：内容必须含刚打的「快定稿」
  await openVersions();
  await evaluate(`[...document.querySelectorAll('.rev-item')].find(item => item.textContent.includes('快定版')).click()`);
  await waitVisible('.revision-view');
  await until(async () => (await text('.rev-view-title')).includes('快定版'), '预览未切到快定版');
  const finPreview = await text('.revision-view pre');
  const kLog = await evaluate('window.__kLog ?? []');
  console.log('场景 k IPC 时间线:');
  for (const r of kLog) console.log(' ', JSON.stringify(r));
  // ✅ 1.2.3 已修复（取稿出口 forceFlush）：FINDING 分支翻为硬断言。
  // 双重断言：①版本预览含刚打的字；②IPC 里定稿前最后一笔 PUT 的正文也含
  // 刚打的字（防「预览对但落盘旧稿」的假绿）。构造保持同宏任务页内链。
  assert.match(finPreview, /快定稿/,
    `1.2.3 回归：快速定稿丢字（预览不含刚打的字）。预览=${JSON.stringify(finPreview)} 编辑器=${JSON.stringify(await editorText())}`);
  const kPuts = kLog.filter(r => r.method === 'PUT' && r.text !== undefined);
  const kLastPut = kPuts[kPuts.length - 1];
  assert.ok(kLastPut && /快定稿/.test(kLastPut.text ?? ''),
    `1.2.3 回归：定稿前最后一笔 PUT 不含刚打的字（latestJsonRef 滞后回归）。lastPut=${JSON.stringify(kLastPut)}`);
  assert.equal(kLastPut.ok, true, '定稿前最后一笔 PUT 应成功（无 Stale）');
  assert.doesNotMatch(finToast, /Stale/i);
  console.log('通过：场景 k 打字后 <400ms 立即定稿，预览与 IPC PUT 双重断言均含刚打的字，无失败无 Stale（1.2.3 出口防御）');
  await evaluate('clearInterval(window.__kLogGuard); true');
  // 收起预览回列表，避免影响后续面板状态
  await evaluate(`document.querySelector('.rev-close')?.click()`);

  // —— 场景 f：关标签 flush 无回归 ——
  // 打字后立即关作品标签（在途防抖未到期）：requestClose → flushSave 必须把
  // 改稿完整落盘（clearTimeout + latestJsonRef），重开作品不丢字。
  const draftBeforeClose = await editorText();
  await clickEditorEnd(); await focusEnd(); await type('关签前改稿');
  await until(async () => (await editorText()).endsWith('关签前改稿'), '关签前改稿未进编辑器');
  const fullDraft = await editorText();
  await evaluate(`document.querySelector('.tab-item.active .tab-close')?.click()`);
  await until(async () => !(await evaluate(`Boolean(document.querySelector('.tab-item.active .tab-close'))`)), '作品标签未关闭');
  await waitVisible('.bookshelf');
  // 重开作品：读库应为完整草稿（含关签前改稿），证明关标签 flush 落盘无丢字
  assert.equal(await evaluate(`(() => { const card = [...document.querySelectorAll('.shelf-card')]
    .find(item => item.textContent.includes('QA边界回归')); if (!card) return false; card.click(); return true; })()`),
    true, '书架上找不到 QA边界回归 作品卡');
  // 书架普通入口回第一章（现行设计）；「继续上次」入口才回最近章。等树就绪后显式点行。
  await waitVisible('.tree-doc');
  await until(async () => (await activeDocName()).length > 0 && await visible('.editor-content .ProseMirror'), '重开作品后正文区未就绪');
  if ((await activeDocName()) !== '第一章') assert.equal(await docRow('第一章'), true);
  await waitChapter('第一章');
  assert.equal(await docRow('第二章'), true);
  await waitChapter('第二章');
  await waitEditorText('关签前改稿');
  assert.equal(await editorText(), fullDraft, '关标签 flush 后重开读库应为完整草稿（不丢字）');
  assert.notEqual(fullDraft, draftBeforeClose);
  console.log('通过：场景 f 打字后立即关标签 → flushSave 完整落盘，重开作品无丢字');

  // —— 场景 g：快速切章不丢字探测（相邻风险，独立取证）——
  // 打字后立即切章（防抖在途）：树行 onClick 直接 setCurrentDoc，不 flush、
  // 不清 saveTimer；加载 effect 先 setWork(null)，切章与在途防抖的先后不确定。
  // 实测（release 1.2.2）：切回后最后一段输入丢失，且无 console.error /
  // 无 Stale —— 保存链路"成功"但落盘的不是完整改稿。机制待工程师定位。
  await clickEditorEnd(); await focusEnd(); await type('切章前改稿');
  await until(async () => (await editorText()).endsWith('切章前改稿'), '切章前改稿未进编辑器');
  const draftBeforeSwitch = await editorText();
  // 取证：此刻标签圆点应为红（有未落盘改动）。若已是绿点，说明输入根本没有
  // 进入保存链路（onChange 未触发），丢字机制就不是防抖竞态而是输入丢失。
  console.log('场景 g 取证：切走前绿点=', await evaluate(`Boolean(document.querySelector('.tab-item.active .tab-dot.saved'))`),
    '字数=', await text('.word-count'));
  assert.equal(await docRow('第一章'), true); // 立即切走，不等防抖
  await waitChapter('第一章');
  await sleep(1200); // 给在途防抖定时器充分时间触发（无论成败）
  assert.equal(await docRow('第二章'), true);
  await waitChapter('第二章');
  await until(async () => (await editorText()).length > 0, '切回后第二章正文未加载');
  await sleep(300);
  const afterSwitch = await editorText();
  const errsNow = await evaluate('window.__consoleErrors ?? []');
  console.log('场景 g 取证：切回后绿点=', await evaluate(`Boolean(document.querySelector('.tab-item.active .tab-dot.saved'))`),
    '字数=', await text('.word-count'), 'toasts=', JSON.stringify(await evaluate(`[...document.querySelectorAll('.toast')].map(t => t.textContent)`)));
  // ✅ 1.2.3 已修复（scheduleSave 排程快照 + switchDoc 切章收口）：
  // FINDING 分支翻为硬断言，不再补字兜底。
  assert.equal(afterSwitch, draftBeforeSwitch,
    `1.2.3 回归：快速切章丢字。切走前=${JSON.stringify(draftBeforeSwitch)} 切回后=${JSON.stringify(afterSwitch)} consoleErrors=${JSON.stringify(errsNow)}`);
  assert.equal(errsNow.filter(x => /stale/i.test(String(x))).length, 0,
    '快速切章不应出现 Stale（快照 generation 串写回归）');
  console.log('通过：场景 g 快速切章后切回，改稿未丢、无 Stale（1.2.3 快照 + switchDoc 收口）');

  assert.equal(errors.length, 0, `前端未捕获异常：${JSON.stringify(errors)}`);
  const consoleErrors = await evaluate('window.__consoleErrors ?? []');
  // 注：Page.reload 会重置 window，__consoleErrors 只覆盖最后一次 reload 之后的阶段；
  // 全程未捕获异常由 Runtime.exceptionThrown（errors）跨导航兜底。
  // 场景 g 若实测命中快速切章丢字（既有缺陷候选，单独上报），其 Stale console.error
  // 属预期取证输出，从本断言剔除；其余 console.error 一律零容忍。
  // 场景 i 故障注入的预期 console.error（restoreRevision catch 打印）也剔除。
  const unexpectedErrors = consoleErrors.filter(item =>
    !/stale|过期|已被更新|QA 注入/i.test(String(item)));
  assert.equal(unexpectedErrors.length, 0, `console.error：${JSON.stringify(unexpectedErrors)}`);
  console.log('通过：全程无未捕获异常、无 console.error');
  success = true;
  console.log('QA 独立边界回归完成（a-k 场景全硬断言；1.2.2 恢复竞态 + 1.2.3 g/k 修复断言全过）');
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
  await sleep(600);
  const isolated = relative(resolve(tmpdir()), resolve(temporary));
  if (success && /^taleweaver-qa-restore-[^\\/]+$/.test(isolated)) {
    try { rmSync(temporary, { recursive: true, force: true }); } catch { /* WebView 占用则保留 */ }
  } else console.error(`保留隔离测试目录用于检查：${temporary}`);
}
process.exit(success ? 0 : 1);
