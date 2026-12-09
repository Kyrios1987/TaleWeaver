// 桌面冒烟验收（现行 UI：引导 → 书架 → 写作窗，2026-12-08 重写）。
//
// 双隔离铁律（交接文档 §9.1）：同时设 TALEWEAVER_DATA_DIR（临时作品库 + 配置）
// 与 WEBVIEW2_USER_DATA_FOLDER（临时 WebView2 profile），缺一不可，绝不污染用户真实数据。
//
// 用法：node tests/desktop-smoke.mjs [exe 路径]
// 默认 exe：src-tauri/target/release/taleweaver.exe
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-smoke-'));
// 找一个空闲端口给 CDP（先占再放，与应用启动之间的竞态窗口极小）
const probe = createServer();
await new Promise((resolve, reject) => probe.listen(0, '127.0.0.1', resolve).once('error', reject));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const app = spawn(resolve(process.argv[2] ?? 'src-tauri/target/release/taleweaver.exe'), [], {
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
    await sleep(110);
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
  }, '无法连接隔离桌面窗口', 22000);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  socket.onmessage = event => {
    const packet = JSON.parse(event.data);
    if (packet.method === 'Runtime.exceptionThrown') errors.push(packet.params.exceptionDetails);
    if (!packet.id || !pending.has(packet.id)) return;
    const { resolve, reject } = pending.get(packet.id);
    pending.delete(packet.id);
    if (packet.error) reject(new Error(packet.error.message)); else resolve(packet.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }
  const raw = JSON.stringify;
  // —— 只读观测钩子（测试侧注入，不修改任何产品源码/行为）——
  // 1) 记录 Tauri invoke 调用与结果（重点看 restore 的 save_work/load_work 是否成功）
  // 2) 捕获 console.error（restoreRevision 失败只 console.error，不上抛）
  await evaluate(`(() => {
    window.__calls = [];
    window.__consoleErrors = [];
    window.__tauriKeys = Object.keys(window).filter(k => k.toLowerCase().includes('tauri'));
    const origError = console.error.bind(console);
    console.error = (...args) => { window.__consoleErrors.push(args.map(String).join(' ').slice(0, 300)); origError(...args); };
    const hook = () => {
      const internals = window.__TAURI_INTERNALS__;
      if (!internals || !internals.invoke || internals.__hooked) return Boolean(internals && internals.__hooked);
      const orig = internals.invoke.bind(internals);
      internals.invoke = async (cmd, args, options) => {
        const record = { cmd, args: JSON.stringify(args ?? {}).slice(0, 400), ok: null };
        window.__calls.push(record);
        try { const result = await orig(cmd, args, options); record.ok = true;
          if (String(cmd).includes('load_work') || String(cmd).includes('save_work')) record.result = JSON.stringify(result).slice(0, 400);
          return result;
        } catch (error) { record.ok = false; record.error = String(error).slice(0, 300); throw error; }
      };
      internals.__hooked = true;
      return true;
    };
    if (!hook()) { const timer = setInterval(() => { if (hook()) clearInterval(timer); }, 50); }
    return true;
  })()`);
  const el = selector => `document.querySelector(${raw(selector)})`;
  const click = selector => evaluate(`${el(selector)}.click()`);
  const text = selector => evaluate(`${el(selector)}?.textContent ?? ''`);
  const visible = selector => evaluate(`Boolean(${el(selector)}?.getClientRects().length)`);
  const waitVisible = selector => until(() => visible(selector), `界面未显示 ${selector}`);
  const waitGone = selector => until(async () => !(await visible(selector)), `界面未隐藏 ${selector}`);
  const waitText = async (selector, expected) => {
    try { await until(async () => (await text(selector)).includes(expected), `缺少 ${expected} 于 ${selector}`); }
    catch (error) { throw new Error(`${error.message}，实际内容「${await text(selector)}」`); }
  };
  // 按「文本全等」找可见按钮并点击（顶栏 / 弹窗 / 书架操作区通用）
  const buttonText = async (container, label) => {
    const clicked = await evaluate(`(() => {
      const button = [...document.querySelectorAll(${raw(`${container} button`)})]
        .find(button => button.textContent.trim() === ${raw(label)} && button.getClientRects().length);
      if (!button) return false;
      button.click(); return true;
    })()`);
    assert.equal(clicked, true, `找不到按钮 ${label}`);
  };
  // React 受控输入框：直接赋 value 不触发 onChange，要走原生 setter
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
  // 中文注入：CDP Input.insertText / imeSetComposition 在本机 WebView2 上对非 ASCII
  // 文本出现过只写入部分字符的问题（composition 状态悬挂）。改用 execCommand('insertText')：
  // 它产生真实 DOM 变更 + input 事件，ProseMirror 的 DOMObserver 会正常拾取并入库，
  // 且可被 Ctrl+Z 撤销。返回 false（极少数禁用场景）时回退 CDP insertText。
  const type = async value => {
    const inserted = await evaluate(`document.execCommand('insertText', false, ${raw(value)})`);
    if (!inserted) await send('Input.insertText', { text: value });
  };
  const key = async (key, windowsVirtualKeyCode, modifiers = 0) => {
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, windowsVirtualKeyCode, modifiers });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode, modifiers });
  };
  // 撤销 / 重做：CDP 合成 Ctrl+Z 在 WebView2 上不会进入 ProseMirror 的 history keymap
  // （execCommand 注入的编辑与 PM 自身 undo 栈也可能错位）。改为向编辑器派发合成
  // keydown（PM 的 keydown 监听不校验 isTrusted），直达 Mod-z keymap。
  const undoKey = () => evaluate(`(() => {
    const body = document.querySelector('.editor-content .ProseMirror');
    body.focus();
    body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', keyCode: 90, which: 90, ctrlKey: true, bubbles: true, cancelable: true }));
  })()`);
  // 光标放到正文最后一个文本节点末尾（Tiptap 内容区是 .editor-content .ProseMirror）。
  // 注意不能用 selectNodeContents(lastElementChild)：那会把光标放在最后一个 <p>
  // 元素之外（块间 gap 位置），随后 insertText 会在正文前/后插入新块而非追加到段尾。
  // 空白新章还没有文本节点时：把光标收进正文容器本身。
  const focusEnd = () => evaluate(`(() => { const body = document.querySelector('.editor-content .ProseMirror');
    body.focus();
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let lastText = null; while (walker.nextNode()) lastText = walker.currentNode;
    const range = document.createRange();
    if (lastText) { range.setStart(lastText, lastText.length); range.collapse(true); }
    else { range.selectNodeContents(body); range.collapse(false); }
    getSelection().removeAllRanges(); getSelection().addRange(range); })()`);
  const editorText = () => text('.editor-content .ProseMirror');
  // 通过 React fiber 拿到 Tiptap 编辑器实例（只读诊断用，不修改产品状态）。
  // fiber 的 stateNode / memoizedProps 里也可能挂实例，hook 可能是 {current} 包装。
  const tiptapOf = `(() => {
    const isEditor = v => v && typeof v === 'object' && v.commands && v.state && typeof v.getJSON === 'function';
    const dom = document.querySelector('.editor-content .ProseMirror');
    if (!dom) return null;
    const key = Object.keys(dom).find(k => k.startsWith('__reactFiber$'));
    let fiber = key ? dom[key] : null;
    while (fiber) {
      if (isEditor(fiber.stateNode)) return fiber.stateNode;
      const props = fiber.memoizedProps;
      if (props) for (const v of Object.values(props)) if (isEditor(v)) return v;
      let hook = fiber.memoizedState;
      while (hook) {
        const value = hook.memoizedState;
        if (isEditor(value)) return value;
        if (value && typeof value === 'object' && isEditor(value.current)) return value.current;
        hook = hook.next;
      }
      fiber = fiber.return;
    }
    return null;
  })()`;
  const waitEditorText = async expected => {
    try { await until(async () => (await editorText()).includes(expected), `正文缺少 ${expected}`); }
    catch (error) {
      const state = await evaluate("({focus:document.hasFocus(),active:document.activeElement.className,text:document.querySelector('.editor-content .ProseMirror')?.textContent})");
      throw new Error(`${error.message}。${JSON.stringify(state)}。${JSON.stringify(errors)}`);
    }
  };
  // 左树章节行按「显示名」（去掉了卷前缀）找
  const docRow = label => evaluate(`(() => {
    const row = [...document.querySelectorAll('.tree-doc')]
      .find(item => item.querySelector('.tree-doc-name')?.textContent === ${raw(label)});
    if (!row) return false;
    row.click(); return true;
  })()`);
  const activeDocName = () => text('.tree-doc.active .tree-doc-name');
  // 等当前章正文就绪（切章会先卸载编辑器再加载）
  const waitChapter = name => until(async () =>
    (await activeDocName()) === name && await visible('.editor-content .ProseMirror'), `未切到 ${name}`);
  // 落盘信号：标签状态点由红（dirty）变绿（saved），400ms 防抖 + IPC 往返
  const waitSaved = () => until(() => evaluate("Boolean(document.querySelector('.tab-item.active .tab-dot.saved'))"), '草稿未落盘（标签圆点未变绿）');

  await send('Runtime.enable');
  await send('Page.bringToFront');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });

  // —— 首次启动引导（临时 profile 必进）：选「小说」（默认已选）→「开始创作」——
  await waitVisible('.onboarding');
  await waitText('.onboarding', '你主要创作什么');
  assert.equal(await evaluate("Boolean(document.querySelector('.ob-option.active')?.textContent.includes('小说'))"), true, '引导默认未选小说');
  await evaluate(`[...document.querySelectorAll('.ob-option')].find(item => item.textContent.includes('小说')).click()`);
  await buttonText('.onboarding-actions', '开始创作');
  await waitGone('.onboarding');
  assert.equal(await evaluate("JSON.parse(localStorage.getItem('tw.onboarding')).done"), true);
  console.log('通过：首次启动引导（临时 profile）');

  // —— 书架：新建作品 → 自动进入写作窗 ——
  await waitVisible('.bookshelf');
  await buttonText('.shelf-header-ops', '＋ 新建作品');
  await until(() => modalWith('新建作品'), '新建作品弹窗未打开');
  await reactFill('.modal-form label:first-child input', '隔离验收作品');
  assert.equal(await modalButton('新建作品', '创建'), true, '找不到创建按钮');
  await waitGone('.modal-mask');
  await waitVisible('.editor-content .ProseMirror');
  await waitText('.tab-item.active .tab-title', '隔离验收作品');
  // 新建小说默认「第一卷-第一章」，左树显示去前缀的「第一章」
  await waitChapter('第一章');
  assert.equal(await visible('.tree-group-title'), true);
  assert.match(await text('.tree-group-name'), /第一卷/);
  console.log('通过：书架新建作品、默认第一卷-第一章');

  // —— 连续正文、字数、全选替换与撤销 ——
  await focusEnd(); await type('第一段故事');
  await waitEditorText('第一段故事');
  await key('Enter', 13); await type('第二段故事');
  await waitText('.word-count', '字数 10 /');
  await until(async () => (await text('.tree-doc.active .tree-doc-count')) === '10', '左树字数未同步');
  // PM history 默认 newGroupDelay=500ms：连续快速编辑会并入同一撤销组，
  // 导致 Ctrl+Z 一次回退多步（实测 4→5 而非 4→10）。等一下让替换成为独立撤销步。
  await sleep(600);
  await key('a', 65, 2); // Ctrl+A：整章全选
  const selection = await evaluate('getSelection().toString()');
  assert.match(selection, /第一段故事/);
  assert.match(selection, /第二段故事/);
  await type('更换正文');
  await waitText('.word-count', '字数 4 /');
  // Ctrl+Z：撤销替换。直接派发合成 keydown（CDP 合成按键会落到浏览器原生编辑
  // 撤销栈，与 ProseMirror history 错位，实测出现字数 4→5 的部分回退）。
  await undoKey();
  await waitText('.word-count', '字数 10 /');
  await waitSaved();
  console.log('通过：连续正文、整章全选替换与撤销、状态栏与左树两处字数、自动保存落盘');

  // —— 目标字数只剩全局值（1.2.0 取消单章覆盖，2026-12-08 用户拍板）——
  // 1) 底部「字数 X / Y」是纯显示（span，非按钮），点击不再弹任何目标弹窗；分母 = 全局默认 4000
  assert.equal(await evaluate("document.querySelector('.word-count')?.tagName"), 'SPAN', '底部字数应为纯显示 span，不再是按钮');
  await waitText('.word-count', '字数 10 / 4000');
  await click('.word-count');
  await sleep(300);
  assert.equal(await modalWith('本章目标字数'), false, '点击字数不应再打开本章目标弹窗');
  assert.equal(await visible('.modal-mask'), false, '点击字数不应弹出任何弹窗');
  // 2) 进度条按全局目标算：10 / 4000 ≈ 0.25%，处于 low 档（三档色逻辑仍按全局走）
  assert.equal(await evaluate("document.querySelector('.status-bar .progress')?.classList.contains('low')"), true, '进度应按全局目标处于 low 档');
  const fillPct = await evaluate("parseFloat(document.querySelector('.progress-fill').style.width)");
  assert.ok(fillPct > 0 && fillPct < 1, `进度百分比应按全局 4000 计算（实际 ${fillPct}%）`);
  // 3) 设置 → 写作：全局目标字数仍在，可改；「单章可覆盖」逐章列表已整块移除
  await evaluate(`[...document.querySelectorAll('button.tb')].find(button => button.title === '设置').click()`);
  await waitVisible('.tw-settings');
  await evaluate(`[...document.querySelectorAll('.tw-settings-tab')].find(button => button.textContent.trim() === '写作').click()`);
  await until(() => evaluate("[...document.querySelectorAll('.tw-settings-content h3')].some(item => item.textContent === '写作提醒')"), '设置里没有写作提醒分组');
  assert.equal(await evaluate("Boolean(document.querySelector('.tw-goal-list'))"), false, '设置里不应再有单章覆盖列表');
  assert.equal(await evaluate("document.querySelector('.tw-settings-content')?.textContent.includes('单章可覆盖')"), false, '设置里不应再出现「单章可覆盖」文案');
  const goalRow = await evaluate(`(() => {
    const row = [...document.querySelectorAll('.tw-settings-content .tw-row')]
      .find(item => item.querySelector('.tw-row-label')?.textContent === '目标字数');
    if (!row) return null;
    row.querySelector('input').classList.add('tw-smoke-goal');
    return row.querySelector('input').value;
  })()`);
  assert.equal(goalRow, '4000', '全局目标字数输入应仍在且为默认 4000');
  // 改全局目标为 100（合法最小值）：底部字数与进度条应立即改按新全局值算（10/100 = 10%）
  await reactFill('.tw-smoke-goal', '100');
  await waitText('.word-count', '字数 10 / 100');
  await until(async () => Math.abs(await evaluate("parseFloat(document.querySelector('.progress-fill').style.width)") - 10) < 0.5, '进度未按新全局目标 100 计算');
  // 关闭设置（Esc），恢复默认 4000 供后续段落使用
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
  await waitGone('.tw-settings');
  await evaluate("localStorage.setItem('tw.writingSettings', JSON.stringify({ ...JSON.parse(localStorage.getItem('tw.writingSettings') ?? '{}'), targetWords: 4000 }))");
  await send('Page.reload');
  await waitVisible('.editor-content .ProseMirror');
  await waitChapter('第一章');
  await waitText('.word-count', '字数 10 / 4000');
  console.log('通过：目标字数只剩全局值（字数纯显示不可点、设置无逐章列表、进度按全局算）');

  // —— 新建章（默认第二章）、双击改名、切章内容隔离 ——
  await buttonText('.tree-actions', '新建章');
  await waitChapter('第二章');
  assert.equal(await editorText(), '');
  await focusEnd(); await type('第二章独有正文');
  await waitEditorText('第二章独有正文');
  await waitSaved();
  await evaluate(`[...document.querySelectorAll('.tree-doc')]
    .find(item => item.querySelector('.tree-doc-name')?.textContent === '第二章')
    .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  await waitVisible('.tree-rename');
  await reactFill('.tree-rename', '第一卷-雨夜');
  await key('Enter', 13);
  await waitGone('.tree-rename');
  await until(async () => (await activeDocName()) === '雨夜', '章节改名未生效');
  assert.equal(await docRow('第一章'), true, '找不到第一章行');
  await waitChapter('第一章');
  await waitEditorText('第一段故事');
  assert.doesNotMatch(await editorText(), /第二章独有正文/);
  assert.equal(await docRow('雨夜'), true);
  await waitChapter('雨夜');
  await waitEditorText('第二章独有正文');
  console.log('通过：新建章、双击改名（去前缀显示）、切章内容隔离');

  // —— 左栏全书搜索：标题过滤 + 正文命中 ——
  await reactFill('.tree-search', '雨夜');
  await until(async () => !(await evaluate("[...document.querySelectorAll('.tree-doc-name')].some(item => item.textContent === '第一章')")), '标题过滤未隐藏第一章');
  await reactFill('.tree-search', '第一段');
  await waitText('.tree-hits-head', '正文命中');
  await waitText('.tree-hits', '第一章');
  await reactFill('.tree-search', '');
  await waitGone('.tree-hits');
  console.log('通过：左栏全书搜索（标题过滤 + 正文命中）');

  // —— 操作助手（顶栏「助手」按钮 → 右侧面板，搜索 FAQ）——
  await evaluate(`[...document.querySelectorAll('button.tb')]
    .find(button => button.title.startsWith('操作助手')).click()`);
  await waitText('.panel-title', '操作助手');
  await waitVisible('.help-search input');
  await reactFill('.help-search input', '导出');
  await buttonText('.help-search', '查询');
  await waitText('.help-answer', '怎么导出作品');
  await waitText('.help-steps', 'docx');
  // 再点一次收起
  await evaluate(`[...document.querySelectorAll('button.tb')]
    .find(button => button.title.startsWith('操作助手')).click()`);
  await waitGone('.help-search');
  console.log('通过：操作助手面板打开、FAQ 检索与收起');

  // —— 定稿 → 版本面板 → 改稿 → 恢复旧版 ——
  await evaluate(`[...document.querySelectorAll('button.tb')].find(button => button.title.startsWith('定稿')).click()`);
  await until(() => modalWith('定稿'), '定稿弹窗未打开');
  await reactFill('.modal-mask .modal label input', '初稿版本');
  assert.equal(await modalButton('定稿', '定稿'), true);
  await waitGone('.modal-mask');
  await until(() => evaluate("Boolean(document.querySelector('.tree-doc.active .tree-doc-status'))"), '章节未标记已定稿');
  await evaluate(`[...document.querySelectorAll('.rail-btn')].find(button => button.title === '版本').click()`);
  await waitText('.panel-title', '版本');
  await waitText('.rev-item', '初稿版本');
  // 点击版本条目会把焦点/选区挪进面板，DOM 设选区不一定被 PM 状态采纳；
  // 先派发真实鼠标点击到最后一个段落末尾（PM 按坐标解析 pos），再兜底 DOM 选区。
  await evaluate(`(() => { const body = document.querySelector('.editor-content .ProseMirror');
    const last = body.lastElementChild ?? body;
    const rect = last.getBoundingClientRect();
    const options = { bubbles: true, cancelable: true, clientX: rect.right - 2, clientY: rect.bottom - 4 };
    last.dispatchEvent(new MouseEvent('mousedown', options));
    last.dispatchEvent(new MouseEvent('mouseup', options));
    last.dispatchEvent(new MouseEvent('click', options)); })()`);
  await focusEnd(); await type('改稿');
  await waitEditorText('改稿');
  // 确认「改稿」确实追加在段尾（而非落到 gap 位置生成前置新块）
  try { await until(async () => (await editorText()).endsWith('改稿'), '改稿未追加到正文末尾', 5000); }
  catch (error) {
    const state = await evaluate(`(() => { const body = document.querySelector('.editor-content .ProseMirror');
      const sel = getSelection();
      return { html: body.innerHTML.slice(0, 600), anchor: sel.anchorNode?.nodeName, offset: sel.anchorOffset,
        anchorText: sel.anchorNode?.textContent, active: document.activeElement.className }; })()`);
    throw new Error(`${error.message}。${JSON.stringify(state)}`);
  }
  await waitSaved();
  await evaluate(`[...document.querySelectorAll('.rev-item')].find(item => item.textContent.includes('初稿版本')).click()`);
  await waitVisible('.revision-view');
  await waitText('.revision-view pre', '第二章独有正文');
  assert.doesNotMatch(await text('.revision-view pre'), /改稿/);
  await buttonText('.revision-view', '恢复这一版为当前稿');
  await waitVisible('.rev-confirm');
  await buttonText('.rev-confirm-ops', '确认恢复');
  // 1.2.1 修复验收：恢复后同章编辑器必须**即时**显示恢复内容（不重载、不切章）。
  // 历史缺陷（1.2.0 及以前）：lastLoadedRef 只比对传入内容，恢复「最后一次外部
  // 加载的那一版」时判等跳过 setContent，正文停留在改稿后的旧内容。
  try {
    await until(async () => {
      const body = await editorText();
      return body.includes('第二章独有正文') && !body.includes('改稿');
    }, '恢复后同章编辑器未即时显示恢复内容', 8000);
  } catch (error) {
    const state = await evaluate(`(() => ({
      text: document.querySelector('.editor-content .ProseMirror')?.textContent ?? null,
      toast: [...document.querySelectorAll('.toast')].map(item => item.textContent),
      consoleErrors: window.__consoleErrors ?? [],
    }))()`);
    throw new Error(`${error.message}。${JSON.stringify(state)}`);
  }
  assert.equal(await activeDocName(), '雨夜', '恢复不应导致切章');
  // 反写风险验证：等过 400ms 防抖窗口，编辑器内容与落盘内容都必须还是恢复后的版本
  await sleep(900);
  assert.doesNotMatch(await editorText(), /改稿/, '恢复后旧内容被反写回编辑器');
  // 反写风险验证（数据侧）：字数必须回到恢复版本的 7 字并保持稳定；
  // 落盘内容 = 恢复版本内容由下一段「重载后读库」直接断言（重载不经过编辑器缓存）。
  await waitText('.word-count', '字数 7 /');
  await sleep(600);
  assert.doesNotMatch(await editorText(), /改稿/, '恢复后旧内容被反写回编辑器（防抖窗口后）');
  await waitText('.word-count', '字数 7 /');
  // 版本面板仍开着（恢复成功后预览自动关闭）：点「版本」收起
  await evaluate(`[...document.querySelectorAll('.rail-btn')].find(button => button.title === '版本').click()`);
  await waitGone('.rev-item');
  console.log('通过：定稿生成正式版本、版本预览与二次确认恢复（编辑器即时刷新，无重载绕行）');

  // —— 重载后恢复：作品标签与正文都还在 ——
  // 注意现行行为：重载回到标签 initialDoc（无则第一章），并不跟随 tw.lastSession
  // 记录的最近章（「继续上次」仅书架入口用，Writer.tsx:590-592）。按真实行为断言。
  await waitSaved();
  await send('Page.reload');
  await waitVisible('.editor-content .ProseMirror');
  await waitText('.tab-item.active .tab-title', '隔离验收作品');
  await waitChapter('第一章');
  await waitEditorText('第一段故事');
  // 手动切回雨夜：验证恢复后的正文已持久化（不含改稿）
  assert.equal(await docRow('雨夜'), true);
  await waitChapter('雨夜');
  await waitEditorText('第二章独有正文');
  assert.doesNotMatch(await editorText(), /改稿/);
  console.log('通过：重载后标签 / 章节内容恢复（重载回第一章为现行设计，切章后正文与库一致）');

  // —— 多标签：主页书架 ↔ 作品标签切换、关闭标签 ——
  await click('.tab-home');
  await waitVisible('.bookshelf');
  await waitText('.shelf-grid', '隔离验收作品');
  await evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')]
    .find(item => item.textContent.includes('隔离验收作品')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await waitEditorText('第二章独有正文');
  await evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')]
    .find(item => item.textContent.includes('隔离验收作品')).querySelector('.tab-close').click()`);
  await waitVisible('.bookshelf');
  await until(async () => !(await evaluate("Boolean(document.querySelector('.tab-item:not(.tab-home)'))")), '作品标签未关闭');
  // 书架卡片重新打开同一作品：onOpen(p.id) 不带章节 → 现行设计回第一章
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(item => item.textContent.includes('隔离验收作品')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await waitChapter('第一章');
  await waitEditorText('第一段故事');
  // 切到雨夜验证正文持久化
  assert.equal(await docRow('雨夜'), true);
  await waitChapter('雨夜');
  await waitEditorText('第二章独有正文');
  console.log('通过：主页书架与作品标签切换、关闭标签后从书架重开');

  // —— 1.3.0 T05：动漫分镜导出冒烟（实物四格式深度核验在 tests/qa-storyboard-export.mjs）——
  // 分镜图经 IPC import_asset 导入（绕过原生文件对话框）；导出经真实导出弹窗。
  await click('.tab-home');
  await waitVisible('.bookshelf');
  await buttonText('.shelf-header-ops', '＋ 新建作品');
  await until(() => modalWith('新建作品'), '新建作品弹窗未打开');
  await reactFill('.modal-form label:first-child input', '分镜冒烟');
  await evaluate(`(() => {
    const select = document.querySelector('.modal-form label:nth-child(2) select');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'animation');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  assert.equal(await modalButton('新建作品', '创建'), true);
  await waitGone('.modal-mask');
  await waitVisible('.sb-card');
  // 造一张最小合法 PNG（8×6，zlib 现做），经 IPC 导入并写入当前 Cut
  const pngPath = join(temporary, 'sb-smoke.png');
  const { deflateSync } = await import('node:zlib');
  const { writeFileSync, readFileSync, existsSync } = await import('node:fs');
  const crc32 = buf => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(8, 0); ihdr.writeUInt32BE(6, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = [];
  for (let y = 0; y < 6; y++) { const row = Buffer.alloc(1 + 24); for (let x = 0; x < 8; x++) { row[1 + x * 3] = 200; row[2 + x * 3] = 60; row[3 + x * 3] = 90; } rows.push(row); }
  writeFileSync(pngPath, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0)),
  ]));
  const sb = await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const list = await invoke('project_request', { method: 'GET', path: '/projects', body: null });
    const summary = list.find(p => p.title === '分镜冒烟');
    const details = await invoke('project_request', { method: 'GET', path: '/projects/' + summary.id, body: null });
    const doc = details.documents[0].id;
    const { asset } = await invoke('project_request', { method: 'POST', path: '/projects/' + summary.id + '/assets', body: { path: ${raw(pngPath)} } });
    const work = await invoke('project_request', { method: 'GET', path: '/projects/' + summary.id + '/documents/' + doc, body: null });
    await invoke('project_request', { method: 'PUT', path: '/projects/' + summary.id + '/documents/' + doc + '/work', body: {
      generation: work.generation, operationId: crypto.randomUUID(),
      document: { schema_version: 1, document_id: doc, nodes: [
        { id: 'picture', type: 'storyboard_picture', attrs: { asset }, content: [] },
        { id: 'c1', type: 'paragraph', content: [{ text: '分镜冒烟说明' }] },
        { id: 'duration', type: 'storyboard_duration', attrs: { in: '00:03', out: '00:07' }, content: [] },
      ] },
    } });
    return { id: summary.id, asset };
  })()`);
  await send('Page.reload');
  await waitVisible('.sb-card');
  await until(() => evaluate("Boolean(document.querySelector('.sb-image'))"), '分镜图未显示在卡片');
  // 真实导出弹窗：md 整本单文件 → 动漫附图提示 + 方案 A 落盘
  const sbOut = join(temporary, 'sb-out');
  // 多作品标签的 Writer 同时挂载（非激活 display:none），必须限定在可见实例内找按钮
  await evaluate(`[...document.querySelectorAll('.writer')].find(w => w.getClientRects().length)
    .querySelector('button.tb[title="导出"]').click()`);
  await until(() => modalWith('导出作品'), '导出弹窗未打开');
  await evaluate(`(() => {
    const select = [...document.querySelectorAll('.modal-mask .modal label')]
      .find(l => l.textContent.includes('格式')).querySelector('select');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'md');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitVisible('.modal-mask .form-hint');
  await waitText('.modal-mask .form-hint', '.assets');
  // 目录输入是只读且无 onChange 的展示控件（dir state 只能由原生对话框写入），
  // 事件注入无效；弹窗内核验格式 select 与附图提示后取消，导出提交走与
  // api.exportWork 完全同形的 IPC（后端路径逐字节一致，原生对话框无法自动化）。
  assert.equal(await modalButton('导出作品', '取消'), true);
  await waitGone('.modal-mask');
  await evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: 'POST', path: '/projects/${sb.id}/export', body: { granularity: 'whole', format: 'md', dir: ${raw(sbOut)}, target: null, cover: false, toc: false } })`);
  await until(() => existsSync(join(sbOut, '分镜冒烟.md')), 'md 导出文件未落盘');
  const sbMd = readFileSync(join(sbOut, '分镜冒烟.md'), 'utf8');
  assert.ok(sbMd.includes(`![分镜图](分镜冒烟.assets/${sb.asset})`), 'md 应相对引用 .assets 附图');
  assert.ok(sbMd.includes('时长：入点 00:03 · 出点 00:07'), 'md 应含分镜时长');
  assert.ok(existsSync(join(sbOut, '分镜冒烟.assets', sb.asset)), '.assets 附图应落盘');
  // txt 整本：占位 + 时长
  await evaluate(`[...document.querySelectorAll('.writer')].find(w => w.getClientRects().length)
    .querySelector('button.tb[title="导出"]').click()`);
  await until(() => modalWith('导出作品'), '导出弹窗未打开');
  await evaluate(`(() => {
    const select = [...document.querySelectorAll('.modal-mask .modal label')]
      .find(l => l.textContent.includes('格式')).querySelector('select');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'txt');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  assert.equal(await modalButton('导出作品', '取消'), true);
  await waitGone('.modal-mask');
  await evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: 'POST', path: '/projects/${sb.id}/export', body: { granularity: 'whole', format: 'txt', dir: ${raw(sbOut)}, target: null, cover: false, toc: false } })`);
  await until(() => existsSync(join(sbOut, '分镜冒烟.txt')), 'txt 导出文件未落盘');
  const sbTxt = readFileSync(join(sbOut, '分镜冒烟.txt'), 'utf8');
  assert.ok(sbTxt.includes('［分镜图］') && sbTxt.includes('时长：入点 00:03 · 出点 00:07'), 'txt 应含占位与时长');
  console.log('通过：动漫分镜导出（md 方案 A 附图 + txt 占位与时长，经真实导出弹窗）');

  assert.equal(errors.length, 0, JSON.stringify(errors));
  console.log('通过：全程无未捕获前端异常');
  success = true;
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
  await sleep(500);
  const isolated = relative(resolve(tmpdir()), resolve(temporary));
  if (success && /^taleweaver-smoke-[^\\/]+$/.test(isolated)) {
    try { rmSync(temporary, { recursive: true, force: true }); } catch { /* Keep test files if WebView still holds them. */ }
  } else console.error(`保留隔离测试目录用于检查：${temporary}`);
}