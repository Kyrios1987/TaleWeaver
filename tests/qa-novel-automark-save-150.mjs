// QA 独立加测（qa-140 / 1.5.0 P0-3 小说路径）：
// 「名字已在正文里」时右键新建角色 / 新建设定 → automark 空转是否饿死自动保存。
//
// 与工程师的 qa-automark-live-140 §10b 互为印证，但本脚本是**独立设计**：
//   · 工程师路径侧重「新建后打字 generation 递增」；
//   · 本脚本额外做**长空转压力**：新建条目后持续高频打字 6 秒（每 120ms 一次，
//     短于 automark 350ms 与保存 400ms 两个防抖），这是最容易触发
//     「重标 dispatch → onChange → scheduleSave 被无限重置」的形态；
//     若幂等守卫不成立，正文将永不落盘。
//   · 并单独验「名字已在正文」这一必现前提：先写正文，再建同名条目。
//
// 判据（全部以后端 GET 为磁盘真值，invoke 流水钩子不可用）：
//   S1 新建角色后停手 → generation 必须递增（落盘）
//   S2 高频打字期间/结束 → generation 递增且磁盘正文含最后打出的字
//   S3 静置 3s → generation 不再变（无空转保存）
//   S4 新建设定重复 S1–S3
//   S5 关标签 + 重开 → 正文逐字一致（按块 join('\n')，PM 块间无分隔符）
//
// 双隔离铁律：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER。
// 用法：node tests/qa-novel-automark-save-150.mjs [exe]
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
const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-novelsave-'));
const probe = createServer();
await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
const port = probe.address().port;
await new Promise(res => probe.close(res));
const exe = process.argv[2] ?? resolve('src-tauri/target/release/taleweaver.exe');
const app = spawn(exe, [], {
  windowsHide: true,
  env: {
    ...process.env,
    TALEWEAVER_DATA_DIR: join(temporary, 'projects'),
    WEBVIEW2_USER_DATA_FOLDER: join(temporary, 'profile'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`,
  },
});

async function until(read, message, timeout = 20000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const v = await read(); if (v) return v; } catch (e) { last = e; }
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
      const d = ex.exception?.description ?? ex.exception?.value ?? ex.exception ?? ex.text;
      throw new Error(typeof d === 'string' ? d : JSON.stringify(d));
    }
    return result.result.value;
  };
  const conn = { ws, send, evaluate };
  sockets.push(conn);
  return conn;
}
const raw = JSON.stringify;
const results = [];
const record = (id, ok, detail) => { results.push({ id, ok }); console.log(`${id} ${ok ? 'PASS' : 'FAIL'}：${detail}`); };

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
  const visible = s => evaluate(`[...document.querySelectorAll(${raw(s)})].some(el => el.getClientRects().length > 0)`);
  const waitVisible = s => until(() => visible(s), `界面未显示 ${s}`);
  const shot = async name => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    const file = join(artifactsDir, `novel-automark-save-150-${name}.png`);
    writeFileSync(file, Buffer.from(data, 'base64'));
    console.log(`截图：${file}`);
  };
  await send('Runtime.enable');
  await send('Page.bringToFront');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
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

  const proj = await ipc('POST', '/projects', { type: 'novel', title: '小说P0落盘独立150' });
  const pid = proj.id;
  const det = await ipc('GET', `/projects/${pid}`);
  const doc = det.documents[0].id;
  const gen0 = (await ipc('GET', `/projects/${pid}/documents/${doc}`)).generation;
  // 关键前提：名字**先出现在正文**，名单里还没有 → 之后右键新建条目正是必现场景
  const ROLE = '沈砚舟';
  const SETTING = '玄铁令';
  const seed = [`${ROLE}推门进来，手里握着${SETTING}。`, '屋里一时无人应声。'];
  await ipc('PUT', `/projects/${pid}/documents/${doc}/work`, {
    generation: gen0, operationId: randomUUID(),
    document: { schema_version: 1, document_id: doc, nodes: seed.map((t, i) => ({ id: `p${i}`, type: 'paragraph', content: [{ text: t }] })) },
  });
  // 名单先留空（分类也不建，走右键新建的默认归类）
  await ipc('PUT', `/projects/${pid}/planning`, {
    generation: 0,
    content: { characterCategories: [], characters: [], settingCategories: [], settings: [], outline: { total: '', chapters: {}, trees: {} } },
  });
  await send('Page.reload');
  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.bookshelf, .tab-home'))`), '重载未就绪');
  if (await visible('.tab-home')) await evaluate(`document.querySelector('.tab-home').click()`);
  await waitVisible('.bookshelf');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('小说P0落盘独立150')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await until(() => evaluate(`(document.querySelector('.editor-content .ProseMirror')?.textContent ?? '').includes(${raw(ROLE)})`), '正文未加载');
  await sleep(1500);

  const workOf = async () => {
    const w = await ipc('GET', `/projects/${pid}/documents/${doc}`);
    // PM 块间无分隔符：按块 join('\n') 比对，别用 textContent 整体比（旧版口径坑）
    const text = (w.document.nodes ?? []).map(n => (Array.isArray(n.content) ? n.content : []).map(r => r.text ?? '').join('')).join('\n');
    return { generation: w.generation, text, json: JSON.stringify(w.document) };
  };
  const domText = () => evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    return [...ed.children].map(p => p.textContent).join('\\n');
  })()`);
  /** 光标落到末段末尾：必须用真实键盘（PM 会把 DOM 选区拉回自己的 state） */
  const caretToEnd = async () => {
    await evaluate(`(() => {
      const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
      ed.focus({ preventScroll: true });
    })()`);
    for (const k of [{ key: 'End', code: 'End', vk: 35 }, { key: 'ArrowRight', code: 'ArrowRight', vk: 39 }]) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk });
      await sleep(120);
    }
    return evaluate(`window.getSelection().isCollapsed`);
  };
  const typeText = t => evaluate(`document.execCommand('insertText', false, ${raw(t)})`);
  /** 右键选中正文里的某个名字（同宏任务 focus→Range→断言非空→合成 contextmenu） */
  const rightClickName = name => evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus({ preventScroll: true });
    const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const i = n.textContent.indexOf(${raw(name)});
      if (i === -1) continue;
      const range = document.createRange();
      range.setStart(n, i); range.setEnd(n, i + ${raw(name)}.length);
      const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
      if (!sel.toString()) return false;
      const r = range.getBoundingClientRect();
      n.parentElement.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, buttons: 2,
        clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2) }));
      return true;
    }
    return false;
  })()`);
  const clickMenuItem = label => evaluate(`(() => {
    const b = [...document.querySelectorAll('.em-menu .em-item')].find(x => x.textContent.includes(${raw(label)}));
    if (!b || b.disabled) return false; b.click(); return true;
  })()`);

  /** 一轮完整验证：右键新建条目 → 停手落盘 → 高频打字落盘 → 静置不空转 */
  const runCase = async (kind, name) => {
    const label = kind === 'role' ? '新建角色' : '新建设定';
    const before = await workOf();
    assert.ok(await rightClickName(name), `${label}：造选区失败`);
    await until(() => visible('.em-menu'), `${label}：右键菜单未出现`);
    assert.ok(await clickMenuItem(label), `${label}：菜单项不可点`);
    await sleep(600);
    // 条目真的建出来了？（planning 真值）
    const planning = (await ipc('GET', `/projects/${pid}/planning`)).content;
    const created = kind === 'role'
      ? (planning.characters ?? []).some(c => c.name === name)
      : (planning.settings ?? []).some(s => s.name === name);
    // 正文里的名字应被自动标记（名单里新增了正文已有的名字 → 正是空转必现前提）
    const autoMarked = await evaluate(`(() => {
      const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
      return [...ed.querySelectorAll('span[data-mark="character"], span[data-mark="setting"]')].map(el => el.textContent);
    })()`);
    console.log(`${label}「${name}」：条目已建=${created}；正文自动标记=${JSON.stringify(autoMarked)}`);

    // S1 停手 2.5s：generation 必须递增（新建条目引发的重标不能把保存饿死）
    await sleep(2500);
    const s1 = await workOf();
    const s1Ok = s1.generation > before.generation;
    record(`${label}-S1停手落盘`, s1Ok,
      `generation ${before.generation} → ${s1.generation}（递增=${s1Ok}）；条目已建=${created}；自动标记=${JSON.stringify(autoMarked)}`);

    // S2 高频打字 6 秒（每 120ms 一次，短于 350ms automark 与 400ms 保存防抖）
    assert.ok(await caretToEnd(), `${label}：光标未折叠到段末`);
    const TAG = `压力${kind}尾字`;
    const t0 = Date.now();
    let rounds = 0;
    while (Date.now() - t0 < 6000) {
      await typeText('字');
      rounds++;
      await sleep(120);
    }
    await typeText(TAG);
    const domAfterType = await domText();
    await sleep(2500); // 让最后一次防抖落定
    const s2 = await workOf();
    const s2Ok = s2.generation > s1.generation && s2.text.includes(TAG);
    record(`${label}-S2高频打字落盘`, s2Ok,
      `6 秒内输入 ${rounds} 次（每 120ms，短于两个防抖）+ 尾标「${TAG}」；generation ${s1.generation} → ${s2.generation}；` +
      `磁盘含尾标=${s2.text.includes(TAG)}；磁盘正文长度=${s2.text.length}，DOM 长度=${domAfterType.length}`);
    await shot(`${kind}-after-stress`);

    // S3 静置 3s：无空转保存（幂等守卫）
    const s3a = await workOf();
    await sleep(3000);
    const s3b = await workOf();
    const s3Ok = s3a.generation === s3b.generation;
    record(`${label}-S3静置不空转`, s3Ok,
      `静置 3s：generation ${s3a.generation} → ${s3b.generation}（不变=${s3Ok}，automark 幂等守卫成立）`);

    return { s1Ok, s2Ok, s3Ok, created };
  };

  const roleRes = await runCase('role', ROLE);
  const setRes = await runCase('setting', SETTING);

  // S5 关标签 + 重开：正文逐字一致（按块 join('\n')）
  const beforeClose = await workOf();
  const domBeforeClose = await domText();
  await evaluate(`document.querySelector('.tab-item.active .tab-close')?.click()`);
  await sleep(1800);
  const afterClose = await workOf();
  // 关标签后可能回书架，先确保回到写作视图
  if (await visible('.bookshelf')) {
    await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('小说P0落盘独立150'))?.click()`);
    await waitVisible('.editor-content .ProseMirror');
  } else {
    await evaluate(`(() => {
      const r = [...document.querySelectorAll('.tree-doc')][0];
      if (r) r.click();
    })()`);
  }
  await until(async () => (await evaluate(`document.querySelector('.editor-content .ProseMirror')?.textContent ?? ''`)).includes(ROLE), '重开正文未加载', 12000);
  await sleep(1500);
  const domReopen = await domText();
  const reopenWork = await workOf();
  const exactMatch = domReopen === reopenWork.text;
  record('S5关标签重开逐字一致', exactMatch && afterClose.text.includes('压力role尾字') && afterClose.text.includes('压力setting尾字'),
    `关标签后磁盘含两轮尾标=${afterClose.text.includes('压力role尾字') && afterClose.text.includes('压力setting尾字')}；` +
    `重开 DOM 与磁盘按块 join('\\n') 逐字一致=${exactMatch}；DOM 长度=${domReopen.length}，磁盘长度=${reopenWork.text.length}` +
    (exactMatch ? '' : `；DOM=${JSON.stringify(domReopen.slice(-80))}；磁盘=${JSON.stringify(reopenWork.text.slice(-80))}`));
  await shot('s5-after-reopen');

  assert.deepEqual(errors, [], `运行期未捕获前端异常：${JSON.stringify(errors)}`);
  console.log('前端未捕获异常=[]');
  const allOk = results.every(r => r.ok);
  console.log(`汇总：${results.map(r => `${r.id}=${r.ok ? 'PASS' : 'FAIL'}`).join('，')}`);
  console.log(`结论：${allOk ? '通过——小说形态右键新建角色/设定后，高频打字与停手均正常落盘，静置无空转' : '【缺陷】见上方 FAIL 项'}`);
  assert.ok(allOk, '小说路径 P0-3 存在失败项');
  void roleRes; void setRes; void beforeClose; void domBeforeClose;
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  app.kill();
  await sleep(500);
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* 占用时忽略 */ }
  console.log('隔离目录已清理');
}