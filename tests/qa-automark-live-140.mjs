// QA 1.4.0 #6「自动高亮即时生效」实机核验（CDP，双隔离铁律）。
//
// 原缺陷：Editor.tsx 的自动标记 effect 只依赖名单（characters / settings），
// 正文里新打出的名字不会即时高亮，必须去改一次名单才触发重标。
//
// 本脚本验证：
//   1. 正文里新打出角色名 / 设定名 → 防抖窗口内自动出现自动标记（不去动名单）
//   2. 打字过程中光标不跳、选区不丢，可以继续接着打
//   3. 自动标记不进撤销栈：Ctrl+Z 撤销的是用户输入，不是标记
//   4. 手动标记（右键加的描边标签，format 空）不被自动重标清掉
//   5. 改分类色 / 改名 / 关分类高亮 → 正文即时反映（既有能力不回归）
//   6. 「首次出现 / 每次出现」「下划线 / 仅高亮」两档切换即时生效
//   7. 关掉全局自动高亮开关 → 自动标记清空，手动标记保留
//   8. 自动标记落盘（关标签后重开仍在），且不改一个字
//   9. 性能护栏：超长正文不逐键重扫（打字仍流畅、无异常）
//
// 双隔离：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER 缺一不可。
// 用法：node tests/qa-automark-live-140.mjs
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
const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-automark-'));
const probe = createServer();
await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
const port = probe.address().port;
await new Promise(res => probe.close(res));
const exe = process.argv[2] ?? resolve('src-tauri/target/release/TaleWeaver.exe');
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

/** 正文里全部自动标记（format 非空）与手动标记（format 空） */
const marksScript = `(() => {
  const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
  if (!ed) return null;
  const auto = [], manual = [];
  for (const el of ed.querySelectorAll('span[data-mark]')) {
    const kind = el.getAttribute('data-mark');
    if (kind !== 'character' && kind !== 'setting') continue;
    const item = {
      kind, text: el.textContent, label: el.getAttribute('data-label'),
      ref: el.getAttribute('data-ref'), color: el.getAttribute('data-color'),
      format: el.getAttribute('data-hlformat') || '',
    };
    (item.format ? auto : manual).push(item);
  }
  return { auto, manual, text: ed.textContent };
})()`;

/** 光标位置（用 PM 的 selection 更准：读 window.getSelection 的偏移） */
const caretScript = `(() => {
  const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
  const sel = window.getSelection();
  if (!ed || !sel || sel.rangeCount === 0) return null;
  const r = sel.getRangeAt(0);
  return { collapsed: r.collapsed, inEditor: ed.contains(r.startContainer), offset: r.startOffset, nodeText: r.startContainer.textContent ?? '' };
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
  const marks = () => evaluate(marksScript);
  const screenshot = async name => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    const path = join(artifactsDir, `automark-live-140-${name}.png`);
    writeFileSync(path, Buffer.from(data, 'base64'));
    console.log(`截图：${path}`);
  };
  await send('Runtime.enable');
  await send('Page.bringToFront');
  const errors = [];
  main.ws.addEventListener('message', ev => {
    const p = JSON.parse(ev.data);
    if (p.method === 'Runtime.exceptionThrown') errors.push(p.params?.exceptionDetails?.text ?? 'unknown');
  });

  await waitVisible('.onboarding');
  await evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
  await waitVisible('.bookshelf');

  // —— 造数据：一份作品，名单里先有角色「阿福」与设定「玄铁剑」，正文为空 ——
  const project = await ipc('POST', '/projects', { type: 'novel', title: '即时高亮核验' });
  const pid = project.id;
  const details = await ipc('GET', `/projects/${pid}`);
  const docId = details.documents[0].id;
  const paraDoc = (id, lines) => ({
    schema_version: 1, document_id: id,
    nodes: lines.map((text, i) => ({ id: `p${i}`, type: 'paragraph', content: text ? [{ text }] : [] })),
  });
  const putWork = async lines => {
    const gen = (await ipc('GET', `/projects/${pid}/documents/${docId}`)).generation;
    await ipc('PUT', `/projects/${pid}/documents/${docId}/work`, { generation: gen, operationId: randomUUID(), document: paraDoc(docId, lines) });
  };
  const planning = {
    characterCategories: [{ id: 'ca', name: '主角', color: '#4E8FA3', highlight: true }],
    characters: [{ id: 'c1', name: '阿福', categoryId: 'ca', aliases: [] }],
    settingCategories: [{ id: 'sa', name: '兵器', highlight: true }],
    settings: [{ id: 's1', name: '玄铁剑', categoryId: 'sa', children: [] }],
  };
  await ipc('PUT', `/projects/${pid}/planning`, { generation: 0, content: planning });
  await putWork(['']);

  await send('Page.reload');
  await waitVisible('.bookshelf');
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('即时高亮核验'))`), '书架未列出新项目');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('即时高亮核验')).click()`);
  await waitVisible('.editor-content .ProseMirror');

  /**
   * 把光标放到正文末尾（模拟用户正在句尾打字）。
   * 必须落到「最后一个文本节点」内部：超长段落里对元素整体 collapse(false)
   * 会停在块边界，insertText 不生效（本机实测）。
   */
  const caretToEnd = () => evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus();
    const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    let last = null, n;
    while ((n = walker.nextNode())) last = n;
    const sel = window.getSelection(); const r = document.createRange();
    if (last) { r.setStart(last, last.textContent.length); r.collapse(true); }
    else { r.selectNodeContents(ed); r.collapse(false); }
    sel.removeAllRanges(); sel.addRange(r);
    // 让 ProseMirror 同步这次选区（否则 insertText 仍按旧选区走）
    ed.dispatchEvent(new Event('selectionchange', { bubbles: true }));
    document.dispatchEvent(new Event('selectionchange'));
    return Boolean(last);
  })()`);

  // —— 1. 新打出的名字即时高亮（全程不碰名单）——
  await caretToEnd();
  await send('Input.insertText', { text: '阿福推门进来。' });
  // 防抖 350ms：给 1.5s 上限，超了就是没生效
  const first = await until(async () => {
    const m = await marks();
    return m && m.auto.some(x => x.label === '阿福') ? m : null;
  }, '新打出的角色名没有即时高亮（#6 主缺陷）', 3000);
  assert.equal(first.auto.find(x => x.label === '阿福').kind, 'character');
  assert.equal(first.auto.find(x => x.label === '阿福').ref, 'c1', '自动标记缺 refId');
  assert.ok(first.text.includes('阿福推门进来。'), '正文被改动了');
  console.log('通过：正文新打出的角色名在防抖窗口内即时高亮（未动名单）');

  // 设定名同样即时
  await caretToEnd();
  await send('Input.insertText', { text: '玄铁剑在桌上。' });
  const withSetting = await until(async () => {
    const m = await marks();
    return m && m.auto.some(x => x.label === '玄铁剑') ? m : null;
  }, '新打出的设定名没有即时高亮', 3000);
  assert.equal(withSetting.auto.find(x => x.label === '玄铁剑').kind, 'setting');
  console.log('通过：设定名同样即时高亮');

  // —— 2. 光标不跳、可以继续接着打 ——
  await caretToEnd();
  await send('Input.insertText', { text: '阿福' });
  const caretBefore = await evaluate(caretScript);
  await sleep(700); // 等防抖重标跑完
  const caretAfter = await evaluate(caretScript);
  assert.ok(caretAfter && caretAfter.inEditor && caretAfter.collapsed, `重标后光标丢失或留下选区：${JSON.stringify(caretAfter)}`);
  assert.equal(caretAfter.nodeText, caretBefore.nodeText, `重标把光标甩到了别的文本节点：${JSON.stringify({ caretBefore, caretAfter })}`);
  assert.equal(caretAfter.offset, caretBefore.offset, `重标改变了光标偏移：${JSON.stringify({ caretBefore, caretAfter })}`);
  // 继续打字必须接在原处
  await send('Input.insertText', { text: '又走了。' });
  await sleep(600);
  const continued = await marks();
  assert.ok(continued.text.includes('阿福又走了。'), `重标后无法在原处继续输入：${continued.text}`);
  console.log('通过：重标不移动光标，可继续在原处打字');

  // —— 3. 自动标记不进撤销栈 ——
  const textBeforeUndo = (await marks()).text;
  await send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 2, key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90 });
  await sleep(600);
  const afterUndo = await marks();
  assert.notEqual(afterUndo.text, textBeforeUndo, 'Ctrl+Z 没有撤销任何输入（可能撤销的是标记事务）');
  assert.ok(!afterUndo.text.includes('又走了。'), `Ctrl+Z 撤销的不是最后一次输入：${afterUndo.text}`);
  console.log('通过：Ctrl+Z 撤销的是用户输入，自动标记不入撤销栈');

  // —— 4. 手动标记不被自动重标清掉 ——
  // 选中正文里的「桌上」→ 右键 → 高亮（红）；高亮属另一类 mark，验证叠加不被清
  await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    let n; while ((n = walker.nextNode())) {
      const i = n.textContent.indexOf('桌上');
      if (i >= 0) {
        const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 2);
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r); return true;
      }
    }
    return false;
  })()`);
  const rect = await evaluate(`(() => { const r = window.getSelection().getRangeAt(0).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(rect.x), y: Math.round(rect.y), button: 'right', buttons: 2, clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(rect.x), y: Math.round(rect.y), button: 'right', buttons: 0, clickCount: 1 });
  await until(() => evaluate(`Boolean(document.querySelector('.em-menu .em-colors .em-color'))`), '右键菜单未出现高亮色行（选区可能没建立）');
  // 色行第一个是「不高亮」，跳过它点第一个真色块
  assert.ok(await evaluate(`(() => {
    const sw = [...document.querySelectorAll('.em-menu .em-colors .em-color')].filter(b => !b.classList.contains('em-color-none'));
    if (!sw.length) return false; sw[0].click(); return true;
  })()`), '高亮色行里没有色块');
  await sleep(400);
  const hlCount = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    return ed.querySelectorAll('span[data-mark="highlight"]').length;
  })()`);
  assert.ok(hlCount >= 1, '手动高亮没加上（后续断言会失去意义）');
  // 再打一次字触发重标，验证既有高亮不被清
  await caretToEnd();
  await send('Input.insertText', { text: '阿福回头看了一眼。' });
  await sleep(700);
  const hlAfter = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    return ed.querySelectorAll('span[data-mark="highlight"]').length;
  })()`);
  assert.equal(hlAfter, hlCount, `自动重标清掉了其他类型标记：${hlCount} → ${hlAfter}`);
  console.log(`通过：重标不影响其他类型标记（高亮 ${hlAfter} 处保持）`);

  // —— 5. 「每次出现」档：切换后全文同名都标 ——
  // 全部走真实入口：顶栏「设置」→ 左导航「写作」→「自动高亮」区的两个 select。
  // 直接改 localStorage 不会通知订阅者，验不到「即时生效」，必须点真控件。
  const openSettings = async () => {
    await evaluate(`(() => {
      const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
      [...(writer ?? document).querySelectorAll('button.tb')].find(b => b.title.startsWith('设置')).click();
    })()`);
    await until(() => evaluate(`Boolean(document.querySelector('.tw-modal.tw-settings'))`), '设置弹窗未打开');
    await evaluate(`[...document.querySelectorAll('.tw-settings-tab')].find(b => b.textContent.trim() === '写作').click()`);
    await until(() => evaluate(`[...document.querySelectorAll('.tw-set-sec h3')].some(h => h.textContent === '自动高亮')`), '写作页自动高亮区未渲染');
  };
  const closeSettings = async () => {
    await evaluate(`document.querySelector('.tw-modal.tw-settings .tw-modal-head .tw-icon-btn')?.click()`);
    await sleep(300);
  };
  /** 「自动高亮」区里按 option 文案选 select（React 受控 select 需派 change） */
  const pickAutoMarkOption = optionText => evaluate(`(() => {
    const sec = [...document.querySelectorAll('.tw-set-sec')].find(s => s.querySelector('h3')?.textContent === '自动高亮');
    for (const sel of sec.querySelectorAll('select')) {
      const opt = [...sel.options].find(o => o.textContent.trim() === ${raw(optionText)});
      if (!opt) continue;
      sel.value = opt.value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return sel.value;
    }
    return null;
  })()`);

  await openSettings();
  assert.equal(await pickAutoMarkOption('每次出现'), 'every', '设置里找不到「每次出现」选项');
  await sleep(800);
  const everyMarks = await marks();
  const afCount = everyMarks.auto.filter(x => x.label === '阿福').length;
  assert.ok(afCount >= 2, `切「每次出现」后同名只标了 ${afCount} 处`);
  console.log(`通过：切「每次出现」即时生效（阿福 ${afCount} 处全标）`);

  // 切回「首次出现」（1.6.0 #9 文案统一为「单个章节首次出现」，兼容旧短文案）
  assert.equal(await pickAutoMarkOption('单个章节首次出现') ?? await pickAutoMarkOption('首次出现'), 'first');
  await sleep(800);
  const firstMarks = await marks();
  assert.equal(firstMarks.auto.filter(x => x.label === '阿福').length, 1, '切回「首次出现」未收敛');
  console.log('通过：切回「首次出现」即时收敛为一处');

  // —— 6. 呈现档：下划线 → 仅高亮 ——
  assert.equal(await pickAutoMarkOption('仅高亮'), 'only', '设置里找不到「仅高亮」选项');
  await sleep(800);
  const onlyMarks = await marks();
  assert.ok(onlyMarks.auto.length > 0 && onlyMarks.auto.every(x => x.format === 'only'), `呈现档未刷新：${JSON.stringify(onlyMarks.auto.map(x => x.format))}`);
  assert.equal(await pickAutoMarkOption('下划线 + 高亮') ?? await pickAutoMarkOption('下划线高亮'), 'underline');
  await sleep(600);
  const backMarks = await marks();
  assert.ok(backMarks.auto.every(x => x.format === 'underline'), '呈现档切回下划线未刷新');
  console.log('通过：呈现档（下划线 / 仅高亮）切换即时生效');

  // —— 7. 改分类色 → 正文即时换色（走真实入口：角色面板分类右键 → 色板）——
  await evaluate(`(() => {
    const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
    [...(writer ?? document).querySelectorAll('.rail-btn')].find(x => x.title === '角色')?.click();
  })()`);
  await until(() => evaluate(`[...document.querySelectorAll('.tw-panel.role')].some(p => p.getClientRects().length > 0)`), '角色面板未打开');
  const NEW_COLOR = '#8A6BD1';
  const opened = await evaluate(`(() => {
    const panel = [...document.querySelectorAll('.tw-panel.role')].find(p => p.getClientRects().length > 0);
    const row = [...panel.querySelectorAll('.tw-tree .tw-group-row')].find(x => x.querySelector('.tw-row-title')?.textContent === '主角');
    if (!row) return false;
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 400, clientY: 300 }));
    return true;
  })()`);
  assert.ok(opened, '角色树里找不到「主角」分类');
  await until(() => evaluate(`Boolean(document.querySelector('.tw-swatch-row .tw-swatch'))`), '分类右键菜单未出现色板');
  assert.ok(await evaluate(`(() => {
    const sw = [...document.querySelectorAll('.tw-swatch-row .tw-swatch')].find(b => b.title === ${raw(NEW_COLOR)});
    if (!sw) return false; sw.click(); return true;
  })()`), `色板里没有 ${NEW_COLOR}`);
  const recolored = await until(async () => {
    const m = await marks();
    const hit = m?.auto.find(x => x.label === '阿福');
    return hit && hit.color === NEW_COLOR ? m : null;
  }, '改分类色后正文标记未换色', 6000);
  assert.ok(recolored.auto.find(x => x.label === '阿福').color === NEW_COLOR);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(300);
  console.log('通过：改分类色后正文标记即时换色');

  // 关掉该分类的提及高亮 → 该分类角色的自动标记即时消失
  await evaluate(`(() => {
    const panel = [...document.querySelectorAll('.tw-panel.role')].find(p => p.getClientRects().length > 0);
    const row = [...panel.querySelectorAll('.tw-tree .tw-group-row')].find(x => x.querySelector('.tw-row-title')?.textContent === '主角');
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 400, clientY: 300 }));
  })()`);
  await until(() => evaluate(`Boolean(document.querySelector('.tw-cate-switch input[type=checkbox]'))`), '分类高亮开关未出现');
  await evaluate(`document.querySelector('.tw-cate-switch input[type=checkbox]').click()`);
  await until(async () => {
    const m = await marks();
    return m && !m.auto.some(x => x.label === '阿福');
  }, '关掉分类提及高亮后角色标记未消失', 5000);
  assert.ok((await marks()).auto.some(x => x.kind === 'setting'), '关分类高亮误清了设定标记');
  await evaluate(`(() => {
    const panel = [...document.querySelectorAll('.tw-panel.role')].find(p => p.getClientRects().length > 0);
    const row = [...panel.querySelectorAll('.tw-tree .tw-group-row')].find(x => x.querySelector('.tw-row-title')?.textContent === '主角');
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 400, clientY: 300 }));
  })()`);
  await until(() => evaluate(`Boolean(document.querySelector('.tw-cate-switch input[type=checkbox]'))`), '分类高亮开关未出现');
  await evaluate(`document.querySelector('.tw-cate-switch input[type=checkbox]').click()`);
  await until(async () => {
    const m = await marks();
    return m && m.auto.some(x => x.label === '阿福');
  }, '重开分类提及高亮后角色标记未恢复', 5000);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(300);
  console.log('通过：分类提及高亮开关关 / 开，正文标记即时消失 / 恢复');

  // —— 8. 关掉全局自动高亮 → 自动标记清空；重开 → 恢复 ——
  await openSettings();
  // 1.6.0 #9：label.tw-check「角色」→ Toggle「自动高亮角色名」（label.tw-toggle-row），兼容两代
  const toggleRoleAuto = () => evaluate(`(() => {
    const sec = [...document.querySelectorAll('.tw-set-sec')].find(s => s.querySelector('h3')?.textContent === '自动高亮');
    if (!sec) return null;
    const label = [...sec.querySelectorAll('label.tw-toggle-row')].find(l => l.querySelector('.tw-toggle-label')?.textContent.trim() === '自动高亮角色名')
      ?? [...sec.querySelectorAll('label.tw-check')].find(l => l.textContent.trim() === '角色');
    const box = label?.querySelector('input[type=checkbox]');
    if (!box) return null;
    box.click();
    return box.checked;
  })()`);
  assert.equal(await toggleRoleAuto(), false, '找不到「自动高亮角色名」开关');
  await sleep(900);
  const off = await marks();
  assert.equal(off.auto.filter(x => x.kind === 'character').length, 0, '关掉角色自动高亮后标记未清');
  assert.ok(off.auto.some(x => x.kind === 'setting'), '关角色开关误清了设定标记');
  console.log('通过：关掉角色自动高亮即时清空角色标记，设定标记不受影响');
  assert.equal(await toggleRoleAuto(), true);
  await sleep(900);
  const on = await marks();
  assert.ok(on.auto.some(x => x.label === '阿福'), '重新打开自动高亮后未恢复标记');
  console.log('通过：重新打开自动高亮即时恢复标记');
  await closeSettings();
  await screenshot('light');

  // —— 9. 落盘：自动标记进库，正文一字不改 ——
  const plain = (await marks()).text;
  await evaluate(`document.querySelector('.tab-item.active .tab-close')?.click()`);
  await sleep(1500);
  const work = await ipc('GET', `/projects/${pid}/documents/${docId}`);
  const storedDoc = work?.document ?? work;
  const stored = JSON.stringify(storedDoc);
  assert.ok(stored.includes('"character"') || stored.includes('"setting"'), '自动标记未落盘');
  // 标记会把一段文字切成多个 run，所以按 run 拼回纯文本再比对，不能拿字符串直接找
  const storedText = (storedDoc.nodes ?? [])
    .map(n => (n.content ?? []).map(r => r.text ?? '').join(''))
    .join('\n');
  assert.equal(storedText, plain, `落盘正文与编辑器不一致：\n库=${storedText}\n编辑器=${plain}`);
  // 重开作品，标记还在
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('即时高亮核验'))`), '关标签后未回书架');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('即时高亮核验')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await sleep(800);
  const reopened = await marks();
  assert.ok(reopened.auto.some(x => x.label === '阿福'), '重开后自动标记丢失');
  assert.equal(reopened.text, plain, '重开后正文文字变了');
  console.log('通过：自动标记落盘且重开保持，正文一字未改');

  // —— 10. 性能护栏：超长正文打字不卡、不报错 ——
  const long = '这是一段用于压测自动高亮护栏的普通叙述文字。'.repeat(2600); // ≈ 5.7 万字符
  await putWork([long]);
  await send('Page.reload');
  // 重载会按 tw.tabs 恢复作品标签（既有设计），不一定停在书架；
  // 统一先点主页标签回书架，再重开作品，确保读的是刚落库的超长正文。
  await until(() => evaluate(`Boolean(document.querySelector('.tab-home'))`), '重载后无主页标签');
  await evaluate(`document.querySelector('.tab-home').click()`);
  await waitVisible('.bookshelf');
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('即时高亮核验'))`), '重载后书架无项目');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('即时高亮核验')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await until(() => evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    return (ed?.textContent.length ?? 0) > 50000;
  })()`), '超长正文未加载', 30000);
  await caretToEnd();
  const baseLen = (await marks()).text.length;
  const t0 = Date.now();
  for (let i = 0; i < 10; i++) {
    await send('Input.insertText', { text: '阿福' });
    await sleep(30);
  }
  const elapsed = Date.now() - t0;
  await sleep(900);
  const longMarks = await marks();
  // 超长段落里 PM 会在末尾补零宽占位，按「末尾包含 + 长度增量」判丢字更稳
  assert.ok(longMarks.text.trimEnd().endsWith('阿福'.repeat(10)), `超长正文下输入丢字：尾部=${longMarks.text.slice(-40)}`);
  assert.ok(longMarks.text.length >= baseLen + 20, `超长正文下字数增量不足：${baseLen} → ${longMarks.text.length}`);
  assert.ok(elapsed < 15000, `超长正文打字明显卡顿：${elapsed}ms`);
  console.log(`通过：超长正文（${longMarks.text.length} 字符）护栏生效，10 次输入耗时 ${elapsed}ms，无丢字`);

  // —— 10b. P0 回归（1.5.0）：右键「新建角色 / 新建设定」不得饿死自动保存 ——
  //
  // 原缺陷（1.5.0 实机取证，自 1.4.0 潜伏）：名单里新增一个「正文里已经存在的名字」后，
  // refreshAutoMarks 的「先清旧 → 原样加回」虽然内容等价，PM 仍因 mark 数组重排把
  // tr.docChanged 置真 → 每 350ms 推一次 update → scheduleSave(400ms) 被无限重置，
  // **该章 generation 永久冻结，之后打字也不落盘**。修法是 automark 幂等守卫。
  //
  // 本段在**小说形态**独立取证（剧本形态由 qa-script-marks-150 覆盖）：
  // 判落盘只认后端 GET + generation 递增（invoke 钩子装不上，「PUT=[]」不算证据）。
  await putWork(['阿福握着玄铁剑。', '阿福又来了。']);
  await send('Page.reload');
  await until(() => evaluate(`Boolean(document.querySelector('.tab-home'))`), '重载后无主页标签');
  await evaluate(`document.querySelector('.tab-home').click()`);
  await waitVisible('.bookshelf');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('即时高亮核验')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await until(async () => {
    const m = await marks();
    return m && m.text.includes('阿福握着玄铁剑。') && m.auto.some(x => x.label === '阿福');
  }, 'P0 段基线正文 / 基线高亮未就绪', 15000);

  const generation = async () => (await ipc('GET', `/projects/${pid}/documents/${docId}`)).generation;
  /** 轮询等 generation 超过 base；超时打印完整 document 便于定位 */
  const waitSaved = async (base, what, timeout = 8000) => {
    const end = Date.now() + timeout;
    let last = base;
    while (Date.now() < end) {
      last = await generation();
      if (last > base) return last;
      await sleep(150);
    }
    const dump = JSON.stringify(await ipc('GET', `/projects/${pid}/documents/${docId}`));
    throw new Error(`${what}：generation 停在 ${last}（未落盘）。document=${dump}`);
  };

  /**
   * 选中正文里指定文字并右键（同宏任务：focus → 建 Range → 断言非空 → 派 contextmenu）。
   * 小说 EditorMenu 的内部监听是同步初始化，这里用合成 contextmenu 即可；
   * 真实鼠标右键路径由 qa-script-marks-150 覆盖。
   */
  const selectAndRightClick = word => evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    if (!ed) return { ok: false, why: 'no editor' };
    ed.focus();
    const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    let n, hit = null;
    while ((n = walker.nextNode())) {
      const i = n.textContent.indexOf(${raw(word)});
      if (i >= 0) { hit = { node: n, i }; break; }
    }
    if (!hit) return { ok: false, why: 'word not found' };
    const r = document.createRange();
    r.setStart(hit.node, hit.i); r.setEnd(hit.node, hit.i + ${raw(word)}.length);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
    document.dispatchEvent(new Event('selectionchange'));
    const text = sel.toString();
    if (!text) return { ok: false, why: 'collapsed' };
    const box = r.getBoundingClientRect();
    ed.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: Math.round(box.x + box.width / 2), clientY: Math.round(box.y + box.height / 2),
    }));
    return { ok: true, text };
  })()`);

  const clickMenuItem = label => evaluate(`(() => {
    const btn = [...document.querySelectorAll('.em-menu .em-item')].find(b => b.textContent.trim() === ${raw(label)});
    if (!btn || btn.disabled) return false;
    btn.click(); return true;
  })()`);

  // ① 「新建角色」：选中的「阿福」名单里已有 → 走「已存在就复用」分支
  const baseGen1 = await generation();
  const rc1 = await selectAndRightClick('阿福');
  assert.ok(rc1.ok, `P0 段右键选区未建立：${JSON.stringify(rc1)}`);
  await until(() => evaluate(`Boolean(document.querySelector('.em-menu'))`), 'P0 段右键菜单未弹出');
  assert.ok(await clickMenuItem('新建角色'), '右键菜单里「新建角色」不可点');
  await sleep(300);
  // 新建后面板会抢焦点，回到正文继续打字 —— 这一步正是原缺陷丢字的位置
  await caretToEnd();
  await send('Input.insertText', { text: '这一段必须落盘。' });
  const gen1 = await waitSaved(baseGen1, '右键「新建角色」后继续打字未落盘（automark 空转饿死保存）');
  console.log(`通过：右键「新建角色」后继续打字正常落盘（generation ${baseGen1} → ${gen1}）`);

  // ② 「新建设定」：选中的「玄铁剑」名单里已有
  const baseGen2 = await generation();
  const rc2 = await selectAndRightClick('玄铁剑');
  assert.ok(rc2.ok, `P0 段第二次右键选区未建立：${JSON.stringify(rc2)}`);
  await until(() => evaluate(`Boolean(document.querySelector('.em-menu'))`), 'P0 段第二次右键菜单未弹出');
  assert.ok(await clickMenuItem('新建设定'), '右键菜单里「新建设定」不可点');
  await sleep(300);
  await caretToEnd();
  await send('Input.insertText', { text: '设定之后也要落盘。' });
  const gen2 = await waitSaved(baseGen2, '右键「新建设定」后继续打字未落盘（automark 空转饿死保存）');
  console.log(`通过：右键「新建设定」后继续打字正常落盘（generation ${baseGen2} → ${gen2}）`);

  // ③ 静置观察：无用户输入时 automark 不得再产生空转保存（幂等守卫的直接断言）
  await sleep(2500); // > 6 个 automark 周期
  const idleGen = await generation();
  assert.equal(idleGen, gen2, `静置期仍有空转保存（幂等守卫失效）：${gen2} → ${idleGen}`);
  console.log('通过：静置 2.5s 无空转保存，automark 幂等守卫成立');

  // ④ 落盘内容与编辑器一致（不丢字、不多字）
  // 注意口径：PM 的 dom.textContent 把块之间直接拼接（无分隔符），
  // 而落盘 nodes 是数组、拼回时用 '\n'。必须**按块**读 DOM 再同口径拼，否则假红。
  const shownBlocks = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    return [...ed.children].map(p => p.textContent);
  })()`);
  const shown = shownBlocks.join('\n');
  const storedAfter = await ipc('GET', `/projects/${pid}/documents/${docId}`);
  const storedAfterText = ((storedAfter?.document ?? storedAfter).nodes ?? [])
    .map(n => (n.content ?? []).map(r => r.text ?? '').join('')).join('\n');
  assert.equal(storedAfterText, shown, `P0 段落盘正文与编辑器不一致：\n库=${storedAfterText}\n编辑器=${shown}`);
  console.log('通过：P0 段落盘正文与编辑器逐字一致');

  // —— 11. 深色主题截图 + 全程无未捕获异常 ——
  await evaluate(`(() => {
    const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
    [...(writer ?? document).querySelectorAll('button.tb')].find(b => b.title.startsWith('背景')).click();
  })()`);
  // 1.7.0 #14：浅深两档按钮已换成十套主题下拉，深色取样用「溟夜」（旧 dark 的迁移目标）
  await until(() => evaluate(`!!document.querySelector('.tw-bg-theme-select')`), '背景面板未打开');
  await evaluate(`(() => {
    const el = document.querySelector('.tw-bg-theme-select');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, 'deep-night');
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(() => evaluate(`document.documentElement.dataset.theme === 'deep-night'`), '未切到溟夜');
  await evaluate(`[...document.querySelectorAll('.tw-icon-btn')].find(b => b.title === '关闭')?.click()`);
  await sleep(400);
  await screenshot('dark');
  assert.deepEqual(errors, [], `运行期出现未捕获前端异常：${JSON.stringify(errors)}`);
  console.log('通过：深色主题正常，全程无未捕获前端异常');

  console.log('QA automark-live-140 全部通过');
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  app.kill();
  await sleep(500);
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* 占用时忽略 */ }
  console.log('隔离目录已清理');
}