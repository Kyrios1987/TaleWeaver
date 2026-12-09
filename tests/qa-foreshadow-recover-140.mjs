// QA 1.4.0 #5「伏笔回收：正文标记 + 弹窗选择」实机核验（CDP，双隔离铁律）。
//
// 原缺陷两条：
//   ① 回收伏笔后只改原伏笔（埋坑处），填坑处正文没有任何 mark；
//   ② 选哪条伏笔在右键菜单子列表里选，伏笔一多菜单爆长。
//
// 本脚本验证：
//   1. 右键「伏笔回收」打开的是独立弹窗（搜索框 + 可滚动列表），不再是菜单子列表
//   2. 弹窗打开即聚焦搜索框；输入按伏笔文字 / 章名过滤（不分大小写）
//   3. ↑↓ 移动高亮、Enter 确认、Esc 取消（取消不产生任何改动）
//   4. 确认后：填坑处正文出现 mark（recovery=true + resolved=true + 配对 id），
//      原伏笔（埋坑处）resolved 变 true 并记下 recoveredDoc / recoveredText
//   5. 同章路径：改完立即落盘（关标签重开两处标记都在，正文一字不改）
//   6. 跨章路径：先落本章再改别章；别章工作稿里埋坑标记已回收，本章填坑标记落盘
//   7. markers 索引：填坑处 recovery=true；待回收列表不再包含已回收的坑
//   8. 空态：全书没有待回收伏笔时列表显示空态文案、确认按钮置灰
//   9. 大纲面板：填坑处标「回收处」、埋坑处标「已回收」+ 跳转回收位置按钮
//  10. 全程无未捕获前端异常；深浅主题截图
//
// 双隔离：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER 缺一不可。
// 用法：node tests/qa-foreshadow-recover-140.mjs [exe]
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
const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-foreshadow-'));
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

/** 正文里全部伏笔标记（含埋坑 / 填坑），带关键属性 */
const fsMarksScript = `(() => {
  const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
  if (!ed) return null;
  const items = [...ed.querySelectorAll('span[data-mark="foreshadow"]')].map(el => ({
    text: el.textContent,
    id: el.getAttribute('data-fid') || '',
    resolved: el.getAttribute('data-resolved') === 'true',
    recovery: el.getAttribute('data-recovery') === 'true',
    recoveredDoc: el.getAttribute('data-recovered-doc') || '',
    recoveredText: el.getAttribute('data-recovered-text') || '',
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
    const path = join(artifactsDir, `foreshadow-recover-140-${name}.png`);
    writeFileSync(path, Buffer.from(data, 'base64'));
    console.log(`截图：${path}`);
  };
  await send('Runtime.enable');
  await send('Page.bringToFront');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const errors = [];
  main.ws.addEventListener('message', ev => {
    const p = JSON.parse(ev.data);
    if (p.method === 'Runtime.exceptionThrown') errors.push(p.params?.exceptionDetails?.text ?? 'unknown');
  });

  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.onboarding, .bookshelf'))`), '应用未就绪');
  if (await visible('.onboarding')) {
    await evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
  }
  await waitVisible('.bookshelf');

  // —— 造数据：两章。第一章埋两个坑（其一「祖传玉佩」），第二章为填坑章 ——
  const project = await ipc('POST', '/projects', { type: 'novel', title: '伏笔回收核验' });
  const pid = project.id;
  let details = await ipc('GET', `/projects/${pid}`);
  const ch1 = details.documents[0].id;
  const created = await ipc('POST', `/projects/${pid}/documents`, { title: '第二章' });
  const ch2 = created.id;
  details = await ipc('GET', `/projects/${pid}`);
  assert.equal(details.documents.length, 2);

  const FID_A = randomUUID(); // 祖传玉佩（跨章回收用）
  const FID_B = randomUUID(); // 旧信（同章回收用）
  const paraDoc = (id, runsByLine) => ({
    schema_version: 1, document_id: id,
    nodes: runsByLine.map((runs, i) => ({ id: `p${i}`, type: 'paragraph', content: runs })),
  });
  const fsMark = fid => ({ type: 'foreshadow', attrs: { id: fid, resolved: false, recovery: false, recoveredDoc: '', recoveredText: '' } });
  const putWork = async (docId, doc) => {
    const gen = (await ipc('GET', `/projects/${pid}/documents/${docId}`)).generation;
    await ipc('PUT', `/projects/${pid}/documents/${docId}/work`, { generation: gen, operationId: randomUUID(), document: doc });
  };
  await putWork(ch1, paraDoc(ch1, [
    [{ text: '他摸了摸怀里的' }, { text: '祖传玉佩', marks: [fsMark(FID_A)] }, { text: '，没有说话。' }],
    [{ text: '抽屉深处压着一封' }, { text: '旧信', marks: [fsMark(FID_B)] }, { text: '。' }],
  ]));
  await putWork(ch2, paraDoc(ch2, [
    [{ text: '多年以后，玉佩终于交还到了主人手里。' }],
    [{ text: '那封信也终于寄了出去。' }],
  ]));

  await send('Page.reload');
  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.bookshelf, .tab-home'))`), '重载未就绪');
  if (await visible('.tab-home')) await evaluate(`document.querySelector('.tab-home').click()`);
  await waitVisible('.bookshelf');
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('伏笔回收核验'))`), '书架未列出新项目');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('伏笔回收核验')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  // 新章可能排在左树最前且被默认打开：显式切回第一章再断言
  assert.ok(await evaluate(`(() => {
    const r = [...document.querySelectorAll('.tree-doc')].find(x => x.querySelector('.tree-doc-name')?.textContent === '第一章');
    if (!r) return false; r.click(); return true;
  })()`), '左树找不到第一章');
  await until(async () => {
    const cur = await fsMarks();
    return cur && cur.items.length === 2 && cur.text.includes('祖传玉佩') ? cur : null;
  }, '第一章两处伏笔未加载');

  // —— 工具：选中正文里的一段文字 → 右键 → 点「伏笔回收」 ——
  //
  // 本项目 k 类回归已知坑（实机踩过两次，务必保持这个形态）：
  //   ① 造选区必须与「触发右键」在**同一宏任务**里完成——跨 CDP 往返选区会丢；
  //   ② 必须**先 focus 编辑器、再造 DOM 选区**：ProseMirror 在 focus 时会把它
  //      自己存的旧选区写回 DOM，先造选区后 focus 会被覆盖成上一段交互的旧位置
  //      （症状：菜单显示「已选：2 字」= 上一条伏笔，回收标记打在埋坑处）；
  //   ③ 用**合成 contextmenu**而不是 CDP 真实鼠标右键：真实右键先走 Chromium
  //      默认「右键重设选区」把选区折叠到点击点。合成事件不动选区，与产品
  //      onContext 的 DOM→PM 同步兜底正好衔接。坐标只用于菜单定位。
  /** 正文里是否存在某段文字（只查存在性，不建选区） */
  const needleExists = needle => evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    if (!ed) return false;
    const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    let n; while ((n = walker.nextNode())) { if (n.textContent.includes(${raw(needle)})) return true; }
    return false;
  })()`);
  /** 当前要选中的文字（重试时重建选区用） */
  let lastNeedle = '';
  const selectText = async needle => {
    lastNeedle = needle;
    return needleExists(needle);
  };
  /** 同宏任务页内链：focus → 造选区 → 自检非空 → 派发合成 contextmenu */
  const rightClickSelection = async (needle = lastNeedle) => {
    lastNeedle = needle;
    const diag = await evaluate(`(() => {
      const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
      if (!ed) return { ok: false, why: 'no-visible-editor' };
      ed.focus({ preventScroll: true });
      const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
      let node = null, at = -1, n;
      while ((n = walker.nextNode())) {
        const i = n.textContent.indexOf(${raw(needle)});
        if (i >= 0) { node = n; at = i; break; }
      }
      if (!node) return { ok: false, why: 'needle-not-found', needle: ${raw(needle)} };
      const range = document.createRange();
      range.setStart(node, at); range.setEnd(node, at + ${raw(needle)}.length);
      const sel = window.getSelection();
      sel.removeAllRanges(); sel.addRange(range);
      const domText = sel.toString();
      if (!domText || sel.isCollapsed) return { ok: false, why: 'dom-selection-empty', domText };
      const rect = range.getBoundingClientRect();
      if (rect.top < 80 || rect.bottom > window.innerHeight - 40) {
        node.parentElement?.scrollIntoView({ block: 'center' });
      }
      const r2 = window.getSelection().getRangeAt(0).getBoundingClientRect();
      const target = node.parentElement ?? ed;
      target.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, button: 2, buttons: 2,
        clientX: Math.round(r2.x + r2.width / 2), clientY: Math.round(r2.y + r2.height / 2),
      }));
      return { ok: true, domText };
    })()`);
    if (!diag?.ok) throw new Error(`造选区 / 右键失败：${JSON.stringify(diag)}`);
    await until(() => visible('.em-menu'), '右键菜单未出现');
    return diag;
  };
  const clickMenuRecover = async () => {
    // 菜单置灰 = 右键瞬间 PM/DOM 选区都没取到：关掉菜单重跑整条页内链（最多 3 轮），
    // 仍失败才带取证抛错。产品侧右键兜底本身会同步 DOM 选区，这里只兜渲染时序。
    for (let attempt = 0; attempt < 3; attempt++) {
      await sleep(200);
      const ok = await evaluate(`(() => {
        const b = [...document.querySelectorAll('.em-menu .em-item')].find(x => x.textContent.includes('伏笔回收'));
        if (!b || b.disabled) return false; b.click(); return true;
      })()`);
      if (ok) return;
      if (attempt < 2) {
        await key('Escape', 'Escape', 27);
        await sleep(200);
        await rightClickSelection();
      }
    }
    const diag = await evaluate(`(() => {
      const sel = window.getSelection();
      const items = [...document.querySelectorAll('.em-menu .em-item')].map(b => ({ t: b.textContent.trim(), d: b.disabled }));
      const status = document.querySelector('.em-status')?.textContent ?? null;
      return { selText: sel?.toString() ?? '', collapsed: sel?.isCollapsed ?? null, status, items };
    })()`);
    throw new Error(`「伏笔回收」菜单项不可用；取证=${JSON.stringify(diag)}`);
  };
  const pickerState = () => evaluate(`(() => {
    const box = document.querySelector('.tw-fspick');
    if (!box || !box.getClientRects().length) return null;
    const items = [...box.querySelectorAll('.tw-fspick-item')].map(el => ({
      where: el.querySelector('.tw-fspick-where')?.textContent ?? '',
      text: el.querySelector('.tw-fspick-text')?.textContent ?? '',
      active: el.classList.contains('active'),
    }));
    const input = box.querySelector('.tw-fspick-search');
    const btn = box.querySelector('.tw-fspick-foot .btn-primary');
    return {
      items,
      empty: box.querySelector('.tw-fspick-empty')?.textContent ?? null,
      count: box.querySelector('.tw-fspick-count')?.textContent ?? '',
      lead: box.querySelector('.tw-fspick-target')?.textContent ?? '',
      searchFocused: document.activeElement === input,
      confirmDisabled: btn?.disabled ?? null,
    };
  })()`);
  const pickerType = text => evaluate(`(() => {
    const input = document.querySelector('.tw-fspick-search');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${raw(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input.value;
  })()`);
  const key = async (k, code, vk, modifiers = 0) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
  };

  // —— 1+2. 弹窗替代子列表；聚焦搜索框；列表 = 全书两条待回收 ——
  assert.equal(await selectText('旧信'), true, '第一章找不到「旧信」');
  await rightClickSelection();
  await clickMenuRecover();
  const opened = await until(pickerState, '伏笔回收弹窗未打开（#5 主缺陷②）');
  assert.equal(await evaluate(`Boolean(document.querySelector('.em-menu'))`), false, '弹窗打开后右键菜单应已关闭');
  assert.equal(opened.items.length, 2, `弹窗应列出全书 2 条待回收伏笔：${JSON.stringify(opened.items)}`);
  assert.ok(opened.searchFocused, '弹窗打开后搜索框未自动聚焦');
  assert.ok(opened.lead.includes('旧信'), `弹窗未展示当前填坑文字：${opened.lead}`);
  assert.equal(opened.confirmDisabled, false);
  await screenshot('picker-open');
  console.log('通过：右键「伏笔回收」打开独立弹窗（2 条待回收、搜索框自动聚焦、展示填坑文字）');

  // —— 3. 搜索过滤（按伏笔文字与章名）——
  await pickerType('玉佩');
  let st = await until(async () => { const s = await pickerState(); return s && s.items.length === 1 ? s : null; }, '按伏笔文字过滤失败');
  assert.ok(st.items[0].text.includes('祖传玉佩'));
  assert.ok(st.count.startsWith('1 / 2'), `计数行不对：${st.count}`);
  await pickerType('第一章');
  st = await until(async () => { const s = await pickerState(); return s && s.items.length === 2 ? s : null; }, '按章名过滤失败');
  await pickerType('不存在的词');
  st = await until(async () => { const s = await pickerState(); return s && s.items.length === 0 ? s : null; }, '无匹配时空态未出现');
  assert.equal(st.empty, '没有匹配的伏笔');
  assert.equal(st.confirmDisabled, true, '无匹配时确认按钮应置灰');
  await pickerType('');
  await until(async () => { const s = await pickerState(); return s && s.items.length === 2 ? s : null; }, '清空搜索后列表未还原');
  console.log('通过：搜索按伏笔文字 / 章名过滤，无匹配空态 + 确认置灰');

  // —— 4. Esc 取消：无任何改动 ——
  await key('Escape', 'Escape', 27);
  await until(async () => !(await visible('.tw-fspick')), 'Esc 未关闭弹窗');
  let m = await fsMarks();
  assert.ok(m.items.every(x => !x.resolved && !x.recovery), 'Esc 取消后不应有任何回收改动');
  console.log('通过：Esc 取消不产生任何改动');

  // —— 5. 同章回收「旧信」：填坑处打 mark（recovery=true）+ 埋坑处已回收 ——
  assert.equal(await selectText('那封信也终于寄了出去'), false, '第一章不该有第二章的句子（自检）');
  // 填坑演示位选第一段句尾正文「没有说话」（与「旧信」同章不同段）
  assert.equal(await selectText('没有说话'), true);
  const sel5 = await rightClickSelection();
  assert.equal(sel5.domText, '没有说话', `页内链建立的选区文字不对：${JSON.stringify(sel5)}`);
  // 菜单必须显示 4 字（曾踩坑：focus 覆盖选区 → 显示上一条伏笔的 2 字）
  const status5 = await evaluate(`document.querySelector('.em-status')?.textContent ?? null`);
  assert.equal(status5, '已选：4 字', `右键菜单选区字数不对：${status5}`);
  await clickMenuRecover();
  const st5 = await until(pickerState, '弹窗未打开');
  assert.ok(st5.lead.includes('没有说话'), `弹窗未展示本次填坑文字：${st5.lead}`);
  await pickerType('旧信');
  await until(async () => { const s = await pickerState(); return s && s.items.length === 1 && s.items[0].active ? s : null; }, '过滤旧信后未高亮唯一条目');
  await key('Enter', 'Enter', 13);
  await until(async () => !(await visible('.tw-fspick')), 'Enter 确认后弹窗未关闭');
  m = await until(async () => {
    const cur = await fsMarks();
    const rec = cur.items.find(x => x.recovery && x.text === '没有说话');
    const src = cur.items.find(x => !x.recovery && x.text === '旧信');
    return rec && src?.resolved ? cur : null;
  }, '同章回收后两处标记未就位（#5 主缺陷①）', 5000).catch(async () => {
    const cur = await fsMarks();
    const toasts = await evaluate(`[...document.querySelectorAll('.toast')].map(t => t.textContent)`);
    throw new Error(`同章回收后两处标记未就位；编辑器=${JSON.stringify(cur)}；toast=${JSON.stringify(toasts)}`);
  });
  const recSame = m.items.find(x => x.recovery);
  const srcSame = m.items.find(x => !x.recovery && x.text === '旧信');
  assert.equal(recSame.id, FID_B, '填坑处配对 id 与原伏笔不一致');
  assert.equal(recSame.resolved, true);
  assert.equal(srcSame.recoveredDoc, ch1, '同章回收 recoveredDoc 应为当前章');
  assert.equal(srcSame.recoveredText, '没有说话');
  assert.ok(m.items.find(x => x.text === '祖传玉佩' && !x.resolved), '不该动到未回收的另一条伏笔');
  console.log('通过：同章回收——填坑处 recovery=true 标记 + 埋坑处已回收并记回收位置');

  // markers 索引：填坑处 recovery=true；待回收只剩「祖传玉佩」
  const markers1 = await until(async () => {
    const list = await ipc('GET', `/projects/${pid}/markers`);
    return list.some(x => x.type === 'foreshadow' && x.recovery === true && x.text === '没有说话') ? list : null;
  }, 'markers 索引未包含填坑处（recovery=true）', 6000);
  const pending1 = markers1.filter(x => x.type === 'foreshadow' && x.note !== true && x.recovery !== true);
  assert.equal(pending1.length, 1, `待回收应只剩祖传玉佩：${JSON.stringify(pending1)}`);
  assert.equal(pending1[0].foreshadowId, FID_A);
  console.log('通过：markers 索引 recovery=true；待回收列表剔除已回收的坑');

  // —— 6. 落盘：关标签重开，两处标记都在、正文一字不改 ——
  const plainBefore = m.text;
  await evaluate(`document.querySelector('.tab-item.active .tab-close')?.click()`);
  await sleep(1500);
  const stored1 = await ipc('GET', `/projects/${pid}/documents/${ch1}`);
  const storedJson = JSON.stringify(stored1.document);
  assert.ok(storedJson.includes('"recovery":true'), '同章回收后未立即落盘（recovery 标记缺失）');
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('伏笔回收核验'))`), '关标签后未回书架');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('伏笔回收核验')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  // 重开可能落在第二章（最近编辑）：显式切回第一章
  assert.ok(await evaluate(`(() => {
    const r = [...document.querySelectorAll('.tree-doc')].find(x => x.querySelector('.tree-doc-name')?.textContent === '第一章');
    if (!r) return false; r.click(); return true;
  })()`), '重开后左树找不到第一章');
  m = await until(async () => {
    const cur = await fsMarks();
    return cur.items.some(x => x.recovery) && cur.items.find(x => x.text === '旧信')?.resolved ? cur : null;
  }, '重开后回收标记丢失');
  assert.equal(m.text, plainBefore, '重开后正文文字变了');
  console.log('通过：同章回收立即落盘，重开保持，正文一字未改');

  // —— 7. 跨章回收「祖传玉佩」：切第二章，选填坑句 → 弹窗选第一章的坑 ——
  assert.ok(await evaluate(`(() => {
    const r = [...document.querySelectorAll('.tree-doc')].find(x => x.querySelector('.tree-doc-name')?.textContent === '第二章');
    if (!r) return false; r.click(); return true;
  })()`), '左树找不到第二章');
  await until(async () => (await fsMarks())?.text.includes('玉佩终于交还'), '未切到第二章', 10000);
  assert.equal(await selectText('玉佩终于交还到了主人手里'), true);
  await rightClickSelection();
  await clickMenuRecover();
  st = await until(pickerState, '跨章弹窗未打开');
  assert.equal(st.items.length, 1, `此时全书待回收应只剩祖传玉佩：${JSON.stringify(st.items)}`);
  assert.ok(st.items[0].where.includes('第一章'), '弹窗条目应标出原伏笔所在章');
  // 点列表项 = 选中并立即确认
  assert.ok(await evaluate(`document.querySelector('.tw-fspick-item').click() || true`));
  await until(async () => !(await visible('.tw-fspick')), '点选后弹窗未关闭');
  m = await until(async () => {
    const cur = await fsMarks();
    return cur.items.some(x => x.recovery && x.id === FID_A && x.text === '玉佩终于交还到了主人手里') ? cur : null;
  }, '跨章回收后本章填坑标记未出现', 5000);
  console.log('通过：跨章回收——本章填坑处即时出现 recovery 标记');

  // 别章（第一章）工作稿：埋坑已回收 + 回收位置指向第二章
  const cross = await until(async () => {
    const w = await ipc('GET', `/projects/${pid}/documents/${ch1}`);
    const runs = (w.document.nodes ?? []).flatMap(n => n.content ?? []);
    const hit = runs.flatMap(r => r.marks ?? []).find(mk => mk.type === 'foreshadow' && mk.attrs?.id === FID_A && mk.attrs?.recovery !== true);
    return hit && hit.attrs.resolved === true ? hit : null;
  }, '跨章回收未写回第一章工作稿', 8000);
  assert.equal(cross.attrs.recoveredDoc, ch2);
  assert.equal(cross.attrs.recoveredText, '玉佩终于交还到了主人手里');
  // 本章落盘：第二章工作稿含 recovery 标记。
  // 1.5.0 时序说明（qa-cross-chapter-persist-150 实测）：跨章分支先 flushSave 本章
  // （此时还没打填坑标记），随后打的填坑 mark 走 addToHistory:false 的 tr，
  // 由 400ms 保存防抖带下去 —— 别章写回完成的那一刻本章可能还没落盘（实测 T1 fill=null、
  // T2 静置 2.5s 后 fill 就位）。原断言「立即查」是等待不足，改为轮询等落定。
  const ch2Work = await until(async () => {
    const w = await ipc('GET', `/projects/${pid}/documents/${ch2}`);
    return JSON.stringify(w.document).includes('"recovery":true') ? w : null;
  }, '跨章回收后本章填坑标记未落盘（已等 8s）', 8000);
  console.log('通过：跨章回收写回别章工作稿 + 本章先落盘（recoveredDoc / recoveredText 正确）');

  // 切回第一章验证埋坑处实线（resolved=true）与「已回收」
  assert.ok(await evaluate(`(() => {
    const r = [...document.querySelectorAll('.tree-doc')].find(x => x.querySelector('.tree-doc-name')?.textContent === '第一章');
    if (!r) return false; r.click(); return true;
  })()`));
  m = await until(async () => {
    const cur = await fsMarks();
    return cur.items.find(x => x.text === '祖传玉佩')?.resolved ? cur : null;
  }, '切回第一章后埋坑处未显示已回收', 10000);
  assert.equal(m.items.find(x => x.text === '祖传玉佩').recoveredDoc, ch2);
  console.log('通过：切回原章，埋坑处已回收且回收位置指向第二章');

  // —— 8. 空态：全书已无待回收伏笔 ——
  assert.equal(await selectText('他摸了摸怀里的'), true);
  await rightClickSelection();
  await clickMenuRecover();
  st = await until(pickerState, '空态弹窗未打开');
  assert.equal(st.items.length, 0);
  assert.equal(st.empty, '还没有待回收的伏笔');
  assert.equal(st.confirmDisabled, true);
  await key('Escape', 'Escape', 27);
  await until(async () => !(await visible('.tw-fspick')), 'Esc 未关闭空态弹窗');
  console.log('通过：全书无待回收伏笔时空态文案 + 确认置灰');

  // —— 9. 大纲面板：回收处 / 已回收 + 跳转按钮 ——
  await evaluate(`(() => {
    const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
    [...(writer ?? document).querySelectorAll('.rail-btn')].find(x => x.title === '大纲')?.click();
  })()`);
  await until(() => evaluate(`[...document.querySelectorAll('.tw-panel.outline')].some(p => p.getClientRects().length > 0)`), '大纲面板未打开');
  const outlineState = await until(() => evaluate(`(() => {
    const panel = [...document.querySelectorAll('.tw-panel.outline')].find(p => p.getClientRects().length > 0);
    const text = panel.textContent;
    if (!text.includes('回收处') || !text.includes('已回收')) return null;
    return { hasRecoveryTag: text.includes('回收处'), hasResolvedTag: text.includes('已回收'),
      hasJump: Boolean(panel.querySelector('.tw-mark-recovered')) };
  })()`), '大纲面板未显示回收处 / 已回收标记', 8000);
  assert.ok(outlineState.hasJump, '已回收条目缺「跳转回收位置」按钮');
  await screenshot('outline-tags');
  console.log('通过：大纲面板标「回收处」/「已回收」+ 回收位置跳转按钮');

  // —— 10. 深色主题 + 无异常 ——
  await evaluate(`(() => {
    const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
    [...(writer ?? document).querySelectorAll('button.tb')].find(b => b.title.startsWith('背景')).click();
  })()`);
  // 1.7.0 #14：改走十套主题下拉，深色取样用「溟夜」（旧 dark 的迁移目标）
  await until(() => evaluate(`!!document.querySelector('.tw-bg-theme-select')`), '背景面板未打开');
  await evaluate(`(() => {
    const el = document.querySelector('.tw-bg-theme-select');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, 'deep-night');
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(() => evaluate(`document.documentElement.dataset.theme === 'deep-night'`), '未切到溟夜');
  await evaluate(`[...document.querySelectorAll('.tw-icon-btn')].find(b => b.title === '关闭')?.click()`);
  await sleep(400);
  // 深色下再开一次弹窗截图（新埋一个坑保证列表非空）
  assert.equal(await selectText('他摸了摸怀里的'), true);
  await rightClickSelection();
  assert.ok(await evaluate(`(() => {
    const b = [...document.querySelectorAll('.em-menu .em-item')].find(x => x.textContent.includes('新建伏笔'));
    if (!b || b.disabled) return false; b.click(); return true;
  })()`));
  await sleep(600);
  assert.equal(await selectText('抽屉深处压着一封'), true);
  await rightClickSelection();
  await clickMenuRecover();
  await until(pickerState, '深色下弹窗未打开');
  await screenshot('picker-dark');
  await key('Escape', 'Escape', 27);
  await sleep(300);
  assert.deepEqual(errors, [], `运行期出现未捕获前端异常：${JSON.stringify(errors)}`);
  console.log('通过：深色主题正常，全程无未捕获前端异常');

  console.log('QA foreshadow-recover-140 全部通过');
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  app.kill();
  await sleep(500);
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* 占用时忽略 */ }
  console.log('隔离目录已清理');
}
