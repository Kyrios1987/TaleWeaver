// QA 1.4.0 角色/设定修复 实机核验（CDP，双隔离铁律）：
//   1. 读时收编：字面「未分类」实体分类消失、成员进树底常驻虚拟组不丢（R1）
//   2. 子设定分类归一：后代 categoryId 全等于根；子设定详情分类只读（R6）
//   3. 拖拽：同分类排序（插前）、跨分类、拖组头入末尾、拖入未分类、子设定仅同父排序、搜索态禁拖
//   4. 新建落点：编辑区右键新建角色/设定进未分类 + 正文标记 refId 一步到位（无空 refId）
//   5. 提及章节：零标记章名字扫描兜底（含子设定/称谓/高亮关闭），count=正文实际出现次数
//   6. 独立窗（PanelWindow）读入同一份收编后数据，行为一致
//
// 双隔离：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER 缺一不可。
// 用法：node tests/qa-roster-dnd-140.mjs（截图存 tests/artifacts/roster-dnd-140-*.png）
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const artifactsDir = resolve(fileURLToPath(new URL('.', import.meta.url)), 'artifacts');
mkdirSync(artifactsDir, { recursive: true });

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-roster-'));
const probe = createServer();
await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
const port = probe.address().port;
await new Promise(res => probe.close(res));
const app = spawn(resolve('src-tauri/target/release/TaleWeaver.exe'), [], {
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
const sockets = new Map();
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
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  return { ws, send, evaluate };
}

try {
  const target = await until(async () => {
    if (app.exitCode !== null) throw new Error(`应用退出 ${app.exitCode}`);
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl);
  }, '连不上窗口', 25000);
  const main = await connect(target.webSocketDebuggerUrl);
  sockets.set('main', main);
  socket = main.ws;
  const { send, evaluate } = main;
  const raw = JSON.stringify;
  const ipc = (method, path, body = null) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${raw(method)}, path: ${raw(path)}, body: ${raw(body)} })`);
  const visible = selector => evaluate(`Boolean(document.querySelector(${raw(selector)})?.getClientRects().length)`);
  const waitVisible = selector => until(() => visible(selector), `界面未显示 ${selector}`);
  const screenshot = async name => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    const path = join(artifactsDir, `roster-dnd-140-${name}.png`);
    writeFileSync(path, Buffer.from(data, 'base64'));
    console.log(`截图：${path}`);
    return path;
  };
  await send('Runtime.enable');
  await send('Page.bringToFront');

  // —— 引导 → 书架 ——
  await waitVisible('.onboarding');
  await evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
  await waitVisible('.bookshelf');

  // —— 造数据：含字面「未分类」实体、深层子设定、零标记正文 ——
  const project = await ipc('POST', '/projects', { type: 'novel', title: '资料修复核验' });
  const pid = project.id;
  const details = await ipc('GET', `/projects/${pid}`);
  const docId = details.documents[0].id;
  const paraDoc = (id, lines) => ({
    schema_version: 1, document_id: id,
    nodes: lines.map((text, i) => ({ id: `p${i}`, type: 'paragraph', content: text ? [{ text }] : [] })),
  });
  const putWork = async (id, doc) => {
    const gen = (await ipc('GET', `/projects/${pid}/documents/${id}`)).generation;
    await ipc('PUT', `/projects/${pid}/documents/${id}/work`, { generation: gen, operationId: randomUUID(), document: doc });
  };
  // 全书无任何 character/setting 标记：提及只能靠名字扫描兜底
  await putWork(docId, paraDoc(docId, [
    '阿福走进大厅。阿福环顾四周，张三也在。',
    '玄铁剑在桌上。玄铁剑微微发光。',
  ]));
  const planningSeed = {
    characterCategories: [
      { id: 'cu', name: '未分类', color: '#E0567C', highlight: true },
      { id: 'ca', name: '主角', color: '#4E8FA3', highlight: false },
      { id: 'cb', name: '配角', color: '#7A9E4F', highlight: true },
    ],
    characters: [
      { id: 'c1', name: '阿福', categoryId: 'cu', aliases: [] },
      { id: 'c2', name: '张三', categoryId: 'ca', aliases: [] },
      { id: 'c3', name: '李四', categoryId: 'ca', aliases: [] },
      { id: 'c4', name: '王五', categoryId: 'cb', aliases: [] },
    ],
    settingCategories: [
      { id: 'su', name: '未分类', highlight: true },
      { id: 'sa', name: '兵器', highlight: false },
    ],
    settings: [
      { id: 's1', name: '剑谱', categoryId: 'su', children: [] },
      { id: 's2', name: '玄铁剑', categoryId: 'sa', children: [
        { id: 's2a', name: '剑鞘', categoryId: undefined, children: [
          { id: 's2b', name: '鞘上纹饰', categoryId: 'su' },
        ] },
      ] },
    ],
  };
  await ipc('PUT', `/projects/${pid}/planning`, { generation: 0, content: planningSeed });
  console.log('通过：旧形态数据落库（字面未分类实体 + 子设定分类错乱 + 零标记正文）');

  // —— 进入写作窗 ——
  await send('Page.reload');
  await waitVisible('.bookshelf');
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('资料修复核验'))`), '书架未列出新项目');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('资料修复核验')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await until(() => evaluate(`document.querySelector('.editor-content .ProseMirror')?.textContent.includes('玄铁剑')`), '正文未加载');

  // —— 1. 读时收编 + 子设定归一（落库前先在 UI 上核验）——
  const railClick = label => evaluate(`(() => {
    const b = [...document.querySelectorAll('.rail-btn')].find(x => x.title === ${raw(label)});
    if (!b) return false; b.click(); return true;
  })()`);
  // rail 按钮是开关语义：面板已开时再点会关掉。确保目标面板处于打开态
  const ensurePanel = async (label, selector) => {
    if (!(await visible(selector))) assert.ok(await railClick(label), `图标栏没有${label}入口`);
    await waitVisible(selector);
  };
  await ensurePanel('角色', '.tw-panel.role');
  const roleTree = () => evaluate(`[...document.querySelectorAll('.tw-panel.role .tw-tree .tw-group-row .tw-row-title')].map(x => x.textContent)`);
  await until(async () => (await roleTree()).includes('未分类'), '角色树没有未分类组');
  const roleGroups = await roleTree();
  assert.deepEqual(roleGroups, ['主角', '配角', '未分类'], `字面未分类实体应收编、虚拟组常驻树底：${roleGroups}`);
  const unclassifiedInfo = () => evaluate(`(() => {
    const g = [...document.querySelectorAll('.tw-panel.role .tw-tree .tw-group-row')].find(x => x.querySelector('.tw-row-title')?.textContent === '未分类');
    return g?.querySelector('.tw-row-info')?.textContent ?? null;
  })()`);
  assert.equal(await unclassifiedInfo(), '1个', '阿福应进未分类虚拟组');
  console.log('通过：角色字面「未分类」实体收编，虚拟组常驻树底');

  await ensurePanel('设定', '.tw-panel.set');
  const setTree = () => evaluate(`[...document.querySelectorAll('.tw-panel.set .tw-tree .tw-group-row .tw-row-title')].map(x => x.textContent)`);
  await until(async () => (await setTree()).includes('未分类'), '设定树没有未分类组');
  assert.deepEqual(await setTree(), ['兵器', '未分类'], '设定字面未分类实体应收编');
  // 子设定归一（读时）：点剑鞘 → 详情分类只读显示「兵器」
  const leafClick = (panel, name) => evaluate(`(() => {
    const row = [...document.querySelectorAll(${raw(`.tw-panel.${panel} .tw-tree .tw-leaf-row`)})]
      .find(x => x.querySelector('.tw-row-title')?.textContent === ${raw(name)});
    if (!row) return false; row.click(); return true;
  })()`);
  assert.ok(await leafClick('set', '剑鞘'), '树里找不到子设定「剑鞘」');
  await until(() => evaluate(`document.querySelector('.tw-panel.set .tw-title')?.textContent === '剑鞘'`), '未选中剑鞘');
  const readonlyCat = await evaluate(`document.querySelector('.tw-panel.set .tw-select-readonly')?.textContent ?? null`);
  assert.equal(readonlyCat, '兵器', '子设定分类应只读且等于根分类');
  assert.equal(await evaluate(`Boolean(document.querySelector('.tw-panel.set .tw-content-tools select'))`), false, '子设定不应有可改分类下拉');
  // 根设定仍有下拉
  assert.ok(await leafClick('set', '玄铁剑'));
  await until(() => evaluate(`document.querySelector('.tw-panel.set .tw-content-tools select')?.value === 'sa'`), '根设定分类下拉缺失');
  console.log('通过：子设定分类归一 + 详情只读（R6）');

  // —— 2. 拖拽（HTML5 DnD 合成事件）——
  await ensurePanel('角色', '.tw-panel.role');
  // React 状态更新是异步的：dragstart/dragover 派发后等两帧再读高亮 class，再 drop
  const drag = (fromName, toName, toGroup = false) => evaluate(`(async () => {
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const panel = document.querySelector('.tw-panel.role');
    const rows = [...panel.querySelectorAll('.tw-tree .tw-leaf-row')];
    const from = rows.find(x => x.querySelector('.tw-row-title')?.textContent === ${raw(fromName)});
    const to = ${toGroup
      ? `[...panel.querySelectorAll('.tw-tree .tw-group-row')].find(x => x.querySelector('.tw-row-title')?.textContent === ${raw(toName)})`
      : `rows.find(x => x.querySelector('.tw-row-title')?.textContent === ${raw(toName)})`};
    if (!from || !to) return 'missing';
    const dt = new DataTransfer();
    from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    await frame();
    to.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await frame();
    const hint = to.className.includes(${raw(toGroup ? 'drop-into' : 'drop-before')});
    to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    return hint ? 'ok' : 'no-hint';
  })()`);
  const roleOrder = () => evaluate(`[...document.querySelectorAll('.tw-panel.role .tw-tree .tw-leaf-row .tw-row-title')].map(x => x.textContent)`);
  // 同分类排序：李四 拖到 张三 前（主角组内 [张三,李四] → [李四,张三]）
  assert.equal(await drag('李四', '张三'), 'ok', '拖拽应出现 drop-before 高亮');
  await until(async () => (await roleOrder()).join(',') === '李四,张三,王五,阿福', '同分类排序未生效');
  // 跨分类：李四 拖到 阿福（未分类成员）上 → 进未分类、插阿福前
  assert.equal(await drag('李四', '阿福'), 'ok');
  await until(async () => (await roleOrder()).join(',') === '张三,王五,李四,阿福', '跨分类拖拽未生效');
  // 拖组头：李四 拖回「主角」组头 → 追加到该组末尾（张三之后、王五之前）
  assert.equal(await drag('李四', '主角', true), 'ok', '组头应出现 drop-into 高亮');
  await until(async () => (await roleOrder()).join(',') === '张三,李四,王五,阿福', '拖组头入末尾未生效');
  await sleep(700); // 等 400ms 防抖落库
  const liCat = await evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: 'GET', path: '/projects/${pid}/planning', body: null }).then(p => p.content.characters.find(c => c.id === 'c3').categoryId)`);
  assert.equal(liCat, 'ca', '李四拖回主角组后 categoryId 应为 ca');
  // 拖入未分类组头：张三 → 未分类（categoryId 置空）
  assert.equal(await drag('张三', '未分类', true), 'ok');
  await until(async () => (await roleOrder()).join(',') === '李四,王五,阿福,张三', '拖入未分类未生效');
  await sleep(700);
  const zhangCat = await evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: 'GET', path: '/projects/${pid}/planning', body: null }).then(p => p.content.characters.find(c => c.id === 'c2').categoryId ?? null)`);
  assert.equal(zhangCat, null, '拖入未分类后 categoryId 应为空值');
  console.log('通过：角色同分类排序 / 跨分类 / 拖组头 / 拖入未分类（含落库）');

  // 搜索态禁拖
  await evaluate(`(() => {
    const input = document.querySelector('.tw-panel.role .tw-search input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '阿福');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(() => evaluate(`[...document.querySelectorAll('.tw-panel.role .tw-tree .tw-leaf-row')].every(r => r.getAttribute('draggable') === 'false')`), '搜索态应禁拖');
  await evaluate(`(() => {
    const input = document.querySelector('.tw-panel.role .tw-search input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  console.log('通过：搜索态禁拖');

  // —— 设定树：子设定仅同父排序 ——
  await ensurePanel('设定', '.tw-panel.set');
  // 给玄铁剑加第二个子设定（右键「新建子设定」），验证继承 + 同父排序
  assert.ok(await evaluate(`(() => {
    const row = [...document.querySelectorAll('.tw-panel.set .tw-tree .tw-leaf-row')].find(x => x.querySelector('.tw-row-title')?.textContent === '玄铁剑');
    if (!row) return false;
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 300, clientY: 300 }));
    return true;
  })()`));
  await until(() => evaluate(`[...document.querySelectorAll('.tw-menu-item')].some(x => x.textContent.includes('新建子设定'))`), '设定右键菜单没有「新建子设定」');
  assert.ok(await evaluate(`(() => {
    const item = [...document.querySelectorAll('.tw-menu-item')].find(x => x.textContent.includes('新建子设定'));
    if (!item) return false; item.click(); return true;
  })()`));
  await until(() => evaluate(`document.querySelector('.tw-panel.set .tw-title')?.textContent?.startsWith('设定')`), '子设定未新建');
  const newSubCat = await evaluate(`document.querySelector('.tw-panel.set .tw-select-readonly')?.textContent ?? null`);
  assert.equal(newSubCat, '兵器', '右键新建子设定应继承根分类（写入时归一）');
  // 子设定同父排序：新子设定（末尾）拖到 剑鞘 前
  const setDrag = (fromName, toName) => evaluate(`(async () => {
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const rows = [...document.querySelectorAll('.tw-panel.set .tw-tree .tw-leaf-row')];
    const from = rows.find(x => x.querySelector('.tw-row-title')?.textContent === ${raw(fromName)});
    const to = rows.find(x => x.querySelector('.tw-row-title')?.textContent === ${raw(toName)});
    if (!from || !to) return 'missing';
    const dt = new DataTransfer();
    from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    await frame();
    to.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await frame();
    const hint = to.className.includes('drop-before');
    to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    return hint ? 'ok' : 'no-hint';
  })()`);
  const subName = await evaluate(`document.querySelector('.tw-panel.set .tw-title')?.textContent`);
  assert.equal(await setDrag(subName, '剑鞘'), 'ok', '子设定同父排序应有 drop-before');
  const setOrder = () => evaluate(`[...document.querySelectorAll('.tw-panel.set .tw-tree .tw-leaf-row .tw-row-title')].map(x => x.textContent)`);
  await until(async () => {
    const order = await setOrder();
    return order.indexOf(subName) < order.indexOf('剑鞘');
  }, '子设定同父排序未生效');
  // 子设定拖到根设定上：应被拒绝（no-hint）
  assert.equal(await setDrag(subName, '剑谱'), 'no-hint', '子设定不允许拖出父级');
  console.log('通过：子设定新建继承 / 仅同父排序 / 禁止拖出父级');

  await screenshot('panels');

  // —— 3. 编辑区右键新建：进未分类 + refId 一步到位 ——
  // 高亮全局关掉（localStorage），确保新条目不被 automark 干扰、且提及仍统计
  await evaluate(`localStorage.setItem('tw.writingSettings', JSON.stringify({ ...JSON.parse(localStorage.getItem('tw.writingSettings') ?? '{}'), autoHighlightRole: false, autoHighlightSetting: false }))`);
  // 选中「张三也在」里的「张三」→ 右键 → 新建角色（张三已存在 → 走已有条目；改选一个新名字）
  // 正文追加一个未建条目的名字段落，直接 IPC 改稿后重载编辑器内容
  await putWork(docId, paraDoc(docId, [
    '阿福走进大厅。阿福环顾四周，张三也在。',
    '玄铁剑在桌上。玄铁剑微微发光。',
    '赵六推门而入。',
  ]));
  await send('Page.reload');
  // 重载后可能直接恢复写作窗（会话记忆），也可能落在书架：两种入口都接住
  await until(() => evaluate(`Boolean(document.querySelector('.editor-content .ProseMirror')?.getClientRects().length) || Boolean(document.querySelector('.bookshelf')?.getClientRects().length)`), '重载后无界面');
  if (await visible('.bookshelf')) {
    await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('资料修复核验')).click()`);
    await waitVisible('.editor-content .ProseMirror');
  }
  await until(() => evaluate(`document.querySelector('.editor-content .ProseMirror')?.textContent.includes('赵六')`), '新段落未加载');
  // 真实鼠标事件：CDP 按下→拖选「赵六」两个字→右键（EditorMenu 监听 view.dom 的 contextmenu）
  const rect = await evaluate(`(() => {
    const pm = document.querySelector('.editor-content .ProseMirror');
    const walker = document.createTreeWalker(pm, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const i = node.textContent.indexOf('赵六');
      if (i >= 0) {
        const range = document.createRange();
        range.setStart(node, i); range.setEnd(node, i + 2);
        const r = range.getBoundingClientRect();
        return { x1: r.x + 1, x2: r.right - 1, y: r.y + r.height / 2 };
      }
    }
    return null;
  })()`);
  assert.ok(rect, '正文里找不到「赵六」');
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x1, y: rect.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: (rect.x1 + rect.x2) / 2, y: rect.y, button: 'left', buttons: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x2, y: rect.y, button: 'left', buttons: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x2, y: rect.y, button: 'left', clickCount: 1 });
  await sleep(150);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x2, y: rect.y, button: 'right', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x2, y: rect.y, button: 'right', clickCount: 1 });
  await until(() => evaluate(`[...document.querySelectorAll('.em-menu .em-item')].some(x => x.textContent.includes('新建角色') && !x.disabled)`), '右键菜单没有可用的新建角色（选区可能没建立）');
  assert.ok(await evaluate(`(() => {
    const item = [...document.querySelectorAll('.em-menu .em-item')].find(x => x.textContent.includes('新建角色') && !x.disabled);
    if (!item) return false; item.click(); return true;
  })()`));
  await sleep(800); // updatePlanning 400ms 防抖 + 正文自动保存
  const zhao = await evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: 'GET', path: '/projects/${pid}/planning', body: null }).then(p => p.content.characters.find(c => c.name === '赵六') ?? null)`);
  assert.ok(zhao, '右键新建角色未落库');
  assert.equal(zhao.categoryId ?? null, null, '右键新建角色应进未分类');
  const zhaoMark = await evaluate(`(() => {
    const pm = document.querySelector('.editor-content .ProseMirror');
    const el = [...pm.querySelectorAll('[data-ref-id], span')].find(x => x.textContent === '赵六' && (x.getAttribute('data-ref-id') || x.className.includes('mark-character')));
    return el ? (el.getAttribute('data-ref-id') ?? 'no-attr') : 'no-mark';
  })()`);
  // 标记属性名以 marks.ts 渲染为准：直接查正文 JSON 更稳
  const workJson = await ipc('GET', `/projects/${pid}/documents/${docId}`);
  const zhaoRun = JSON.stringify(workJson.document).includes(`"refId":"${zhao.id}"`);
  assert.ok(zhaoRun, `正文标记 refId 应等于新条目 id（DOM 探测=${zhaoMark}）`);
  console.log('通过：右键新建角色进未分类 + 正文标记 refId 一步到位');

  // —— 4. 提及章节：零标记章名字扫描兜底 ——
  await ensurePanel('角色', '.tw-panel.role');
  assert.ok(await leafClick('role', '阿福'));
  await until(() => evaluate(`document.querySelector('.tw-panel.role .tw-title')?.textContent === '阿福'`), '未选中阿福');
  await until(() => evaluate(`(() => {
    const b = [...document.querySelectorAll('.tw-panel.role .tw-tabs button')].find(x => x.textContent.includes('提及章节'));
    if (!b) return false; b.click(); return true;
  })()`), '角色详情没有提及章节 tab');
  await until(() => evaluate(`document.querySelectorAll('.tw-panel.role .tw-mention-row').length > 0`), '阿福提及章节为空（synthetic 兜底失效）');
  const afCount = await evaluate(`document.querySelector('.tw-panel.role .tw-mention-row .tw-row-info')?.textContent`);
  assert.equal(afCount, '2 处', '阿福出现 2 次应计 2 处（分类高亮开着但全章无标记）');
  // 张三：分类高亮关闭 + 已被拖进未分类，提及仍统计
  assert.ok(await leafClick('role', '张三'));
  await until(() => evaluate(`document.querySelectorAll('.tw-panel.role .tw-mention-row').length > 0`), '张三提及章节为空（高亮关闭仍应统计）');
  assert.equal(await evaluate(`document.querySelector('.tw-panel.role .tw-mention-row .tw-row-info')?.textContent`), '1 处');
  // 子设定「剑鞘」正文没出现 → 空提示新文案
  await ensurePanel('设定', '.tw-panel.set');
  assert.ok(await leafClick('set', '剑鞘'));
  await until(() => evaluate(`document.querySelector('.tw-panel.set .tw-title')?.textContent === '剑鞘'`));
  await until(() => evaluate(`(() => {
    const b = [...document.querySelectorAll('.tw-panel.set .tw-tabs button')].find(x => x.textContent.includes('提及章节'));
    if (!b) return false; b.click(); return true;
  })()`), '设定详情没有提及章节 tab');
  await until(() => evaluate(`document.querySelector('.tw-panel.set .tw-mentions .tw-empty')?.textContent.includes('正文里还没有出现过这个名字')`), '空提示文案未更新');
  // 玄铁剑：分类高亮关闭 + 零标记 → 2 处
  assert.ok(await leafClick('set', '玄铁剑'));
  await until(() => evaluate(`document.querySelectorAll('.tw-panel.set .tw-mention-row').length > 0`), '玄铁剑提及为空');
  assert.equal(await evaluate(`document.querySelector('.tw-panel.set .tw-mention-row .tw-row-info')?.textContent`), '2 处');
  console.log('通过：提及章节名字扫描兜底（零标记 / 高亮关闭 / 空态文案）');

  await screenshot('mentions');

  // —— 5. 独立窗一致性 ——
  assert.ok(await evaluate(`(() => {
    const b = [...document.querySelectorAll('.tw-panel.set .tw-list-control button')].find(x => x.title === '在独立窗口中打开此面板');
    if (!b) return false; b.click(); return true;
  })()`), '设定面板没有「独立窗」按钮');
  // 开独立窗前确保主窗没有未落盘的 planning 改动（否则独立窗读库会读到旧快照）
  await sleep(900);
  const winTarget = await until(async () => {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl && i.url.includes('view=panel'));
  }, '独立窗未打开', 15000);
  const win = await connect(winTarget.webSocketDebuggerUrl);
  sockets.set('win', win);
  await win.send('Runtime.enable');
  await until(() => win.evaluate(`Boolean(document.querySelector('.tw-panel.set')?.getClientRects().length)`), '独立窗设定面板未渲染');
  const winGroups = await win.evaluate(`[...document.querySelectorAll('.tw-panel.set .tw-tree .tw-group-row .tw-row-title')].map(x => x.textContent)`);
  assert.deepEqual(winGroups, ['兵器', '未分类'], '独立窗读入应同样收编字面未分类');
  const winReadonly = await win.evaluate(`(() => {
    const row = [...document.querySelectorAll('.tw-panel.set .tw-tree .tw-leaf-row')].find(x => x.querySelector('.tw-row-title')?.textContent === '剑鞘');
    if (!row) return 'missing';
    row.click();
    return 'clicked';
  })()`);
  assert.equal(winReadonly, 'clicked');
  await until(() => win.evaluate(`document.querySelector('.tw-panel.set .tw-select-readonly')?.textContent === '兵器'`), '独立窗子设定只读分类不一致');
  const { data: winShot } = await win.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(artifactsDir, 'roster-dnd-140-window.png'), Buffer.from(winShot, 'base64'));
  console.log(`截图：${join(artifactsDir, 'roster-dnd-140-window.png')}`);
  console.log('通过：独立窗与右栏行为一致');

  success = true;
  console.log('QA roster-dnd-140 全部通过');
} finally {
  for (const s of sockets.values()) { try { s.ws.close(); } catch { /* 忽略 */ } }
  app.kill();
}
process.exit(success ? 0 : 1);
