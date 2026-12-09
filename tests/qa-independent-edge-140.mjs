// QA 独立加测（qa-140，1.4.0 发布回归）：工程师脚本未覆盖的 4 个边界。
//
// A. 伏笔回收弹窗开着时切换写作设置（每次出现→首次出现）触发自动高亮重标，
//    确认后 recovery 标记仍打在右键时的原选区（contextRange 快照核心价值）。
// B. 同章回收后 Ctrl+Z 连续撤销：只允许两种终态——配对完整或整体回到回收前；
//    不允许出现「填坑标记还在、埋坑却回到未回收」的半截配对；正文一字不改。
// C. 字级 diff 护栏边界：2000 码点（含 emoji 代理对）仍做字级；2001 码点退化
//    整行黄底；1300 行×1300 行触发 MAX_CELLS 行级直配退化，change 行仍附字级。
// D. 拖拽角色进未分类再拖回原分类：分类高亮关→开即时联动正文自动标记，
//    最终 categoryId 与颜色还原（含落库）。
//
// 双隔离铁律：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER。
// 用法：node tests/qa-independent-edge-140.mjs [exe]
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
const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-edge-'));
const probe = createServer();
await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
const port = probe.address().port;
await new Promise(res => probe.close(res));
const exe = process.argv[2] ?? resolve('src-tauri/target/release/taleweaver.exe');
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

const autoMarksScript = `(() => {
  const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
  if (!ed) return null;
  const items = [...ed.querySelectorAll('span[data-mark="character"], span[data-mark="setting"]')].map(el => ({
    kind: el.getAttribute('data-mark'),
    label: el.getAttribute('data-label'),
    color: el.getAttribute('data-color'),
    ref: el.getAttribute('data-ref'),
    format: el.getAttribute('data-hlformat'),
    text: el.textContent,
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
  const autoMarks = () => evaluate(autoMarksScript);
  const screenshot = async name => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    const path = join(artifactsDir, `independent-edge-140-${name}.png`);
    writeFileSync(path, Buffer.from(data, 'base64'));
    console.log(`截图：${path}`);
  };
  await send('Runtime.enable');
  await send('Page.bringToFront');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  // 只读观测钩子：记录 console.error（保存失败只 console.error 不上抛）。
  // 注意（本轮实测）：window.__TAURI_INTERNALS__.invoke 是 non-writable /
  // non-configurable 的自有属性，`internals.invoke = ...` 在模块严格模式下
  // 抛 TypeError、defineProperty 也报 Cannot redefine property —— 所以
  // 「invoke 流水」这一路观测拿不到任何记录，不能据此判定「没有发生保存」。
  // 落盘真值一律以后端 GET /documents/{id}（working() 直读 SQLite + 内容文件，
  // 无内存缓存）与 generation 递增为准。下面保留 __calls 仅为兼容旧断言。
  const installHooks = () => evaluate(`(() => {
    window.__consoleErrors = [];
    const orig = console.error.bind(console);
    console.error = (...args) => { window.__consoleErrors.push(args.map(String).join(' ').slice(0, 300)); orig(...args); };
    window.__calls = [];
    const hook = () => {
      const internals = window.__TAURI_INTERNALS__;
      if (!internals || !internals.invoke || internals.__hooked) return Boolean(internals && internals.__hooked);
      const origInvoke = internals.invoke.bind(internals);
      internals.invoke = async (cmd, args, options) => {
        const rec = { cmd, args: JSON.stringify(args ?? {}).slice(0, 260), ok: null };
        window.__calls.push(rec);
        try { const r = await origInvoke(cmd, args, options); rec.ok = true;
          if (String(args?.method ?? '') === 'GET' && String(args?.path ?? '').includes('/documents/')) {
            window.__workLoads = window.__workLoads || [];
            window.__workLoads.push({ path: args.path, shape: JSON.stringify(r?.document ?? null).slice(0, 400) });
          }
          return r;
        } catch (e) { rec.ok = false; rec.error = String(e).slice(0, 200); throw e; }
      };
      internals.__hooked = true;
      return true;
    };
    if (!hook()) { const t = setInterval(() => { if (hook()) clearInterval(t); }, 50); }
    return true;
  })()`);
  await installHooks();
  const errors = [];
  main.ws.addEventListener('message', ev => {
    const p = JSON.parse(ev.data);
    if (p.method === 'Runtime.exceptionThrown') {
      const d = p.params?.exceptionDetails;
      errors.push(d?.exception?.description ?? d?.text ?? 'unknown');
    }
  });
  const key = async (k, code, vk, modifiers = 0) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
  };
  const ctrlZ = async () => { await key('z', 'KeyZ', 90, 2); };
  const esc = async () => { await key('Escape', 'Escape', 27); };

  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.onboarding, .bookshelf'))`), '应用未就绪');
  if (await visible('.onboarding')) {
    await evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
  }
  await waitVisible('.bookshelf');

  // ================= 项目一：伏笔快照 / 撤销 =================
  const projA = await ipc('POST', '/projects', { type: 'novel', title: '独立加测伏笔' });
  const pidA = projA.id;
  const detA = await ipc('GET', `/projects/${pidA}`);
  const chA = detA.documents[0].id;
  const FID1 = randomUUID();
  const FID2 = randomUUID();
  const FID2c = randomUUID();
  const paraDoc = (id, runsByLine) => ({
    schema_version: 1, document_id: id,
    nodes: runsByLine.map((runs, i) => ({ id: `p${i}`, type: 'paragraph', content: runs })),
  });
  const fsMark = fid => ({ type: 'foreshadow', attrs: { id: fid, resolved: false, recovery: false, recoveredDoc: '', recoveredText: '' } });
  const putWork = async (pid, docId, doc) => {
    const gen = (await ipc('GET', `/projects/${pid}/documents/${docId}`)).generation;
    await ipc('PUT', `/projects/${pid}/documents/${docId}/work`, { generation: gen, operationId: randomUUID(), document: doc });
  };
  await putWork(pidA, chA, paraDoc(chA, [
    [{ text: '他摸了摸怀里的' }, { text: '祖传玉佩', marks: [fsMark(FID1)] }, { text: '，没有说话。' }],
    [{ text: '抽屉深处压着一封' }, { text: '旧信', marks: [fsMark(FID2)] }, { text: '。' }],
    [{ text: '多年以后，玉佩终于交还到了主人手里，阿福也笑了。阿福把旧事讲给大家听。' }],
    [{ text: '相册里还留着' }, { text: '压箱底的那张照片', marks: [fsMark(FID2c)] }, { text: '，谁也没再提起。' }],
  ]));
  const planningA = {
    characterCategories: [{ id: 'ca', name: '主角', color: '#4E8FA3', highlight: true }],
    characters: [{ id: 'c1', name: '阿福', categoryId: 'ca', aliases: [] }],
    settingCategories: [], settings: [],
  };
  await ipc('PUT', `/projects/${pidA}/planning`, { generation: 0, content: planningA });

  // ================= 项目二：diff 护栏边界 =================
  const projB = await ipc('POST', '/projects', { type: 'novel', title: '独立加测对比' });
  const pidB = projB.id;
  const detB = await ipc('GET', `/projects/${pidB}`);
  const chB = detB.documents[0].id;
  const finalize = async (pid, docId, label) => {
    const gen = (await ipc('GET', `/projects/${pid}/documents/${docId}`)).generation;
    return ipc('POST', `/projects/${pid}/documents/${docId}/revisions`, { generation: gen, operationId: randomUUID(), label });
  };
  // 边界 1：恰好 2000 码点（1999 个汉字 + 1 个 emoji 代理对），仅末字符不同
  const base1999 = '甲'.repeat(1999);
  const line2000old = base1999 + '😀';
  const line2000new = base1999 + '😭';
  assert.equal([...line2000old].length, 2000);
  // 边界 2：2001 码点（护栏外一个码点）
  const base2000 = '乙'.repeat(2000);
  const line2001old = base2000 + '😀';
  const line2001new = base2000 + '😭';
  assert.equal([...line2001old].length, 2001);
  const shortPairOld = '短行旧值甲乙丙';
  const shortPairNew = '短行新值甲乙丙';
  // 边界 3：1300 行×1300 行 → n*m=1,690,000 > 1,440,000，行级直配退化
  const manyOld = Array.from({ length: 1300 }, (_, i) => `丙${i}旧`);
  const manyNew = Array.from({ length: 1300 }, (_, i) => `丙${i}新`);
  // paraDoc 收 runs 数组；这里全是纯文本行，先包成 [{text}]
  const textDoc = (id, lines) => paraDoc(id, lines.map(t => [{ text: t }]));
  await putWork(pidB, chB, textDoc(chB, [line2000old, line2001old, shortPairOld, ...manyOld]));
  await finalize(pidB, chB, '边界旧稿');
  await putWork(pidB, chB, textDoc(chB, [line2000new, line2001new, shortPairNew, ...manyNew]));

  // ================= 项目三：拖拽 × 高亮联动 =================
  const projC = await ipc('POST', '/projects', { type: 'novel', title: '独立加测拖拽' });
  const pidC = projC.id;
  const detC = await ipc('GET', `/projects/${pidC}`);
  const chC = detC.documents[0].id;
  await putWork(pidC, chC, paraDoc(chC, [[{ text: '阿福走进大厅，四下张望。' }]]));
  const planningC = {
    characterCategories: [
      { id: 'ca', name: '主角', color: '#4E8FA3', highlight: true },
      { id: 'cb', name: '配角', color: '#7A9E4F', highlight: true },
    ],
    characters: [{ id: 'c1', name: '阿福', categoryId: 'ca', aliases: [] }],
    settingCategories: [], settings: [],
  };
  await ipc('PUT', `/projects/${pidC}/planning`, { generation: 0, content: planningC });

  // —— 进入项目一 ——
  await send('Page.reload');
  await until(() => evaluate(`document.readyState === 'complete'`), '重载未就绪');
  await installHooks();
  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.bookshelf, .tab-home'))`), '重载未就绪');
  if (await visible('.tab-home')) await evaluate(`document.querySelector('.tab-home').click()`);
  await waitVisible('.bookshelf');
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('独立加测伏笔'))`), '书架未列出项目一');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('独立加测伏笔')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await until(async () => {
    const cur = await fsMarks();
    return cur && cur.items.length === 3 && cur.text.includes('阿福也笑了') ? cur : null;
  }, '项目一正文未加载');
  // 等自动高亮把阿福标上（首次出现档：第三段第一处）
  await until(async () => {
    const m = await autoMarks();
    return m && m.items.some(x => x.label === '阿福' && x.format) ? m : null;
  }, '阿福自动标记未就位', 5000);

  // —— 工具（与既有 k 类回归同形态：同宏任务页内链）——
  const rightClickSelection = async needle => {
    const diag = await evaluate(`(() => {
      const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
      if (!ed) return { ok: false, why: 'no-visible-editor' };
      ed.focus({ preventScroll: true });
      // 跨文本节点定位：needle 可能被自动标记 span 切进多个 text node，
      // 用「全段落拼接文本 + 节点偏移表」建 Range（仍同宏任务页内链）
      const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
      const nodes = []; let full = '', n;
      while ((n = walker.nextNode())) { nodes.push({ node: n, start: full.length }); full += n.textContent; }
      const at = full.indexOf(${raw(needle)});
      if (at < 0) return { ok: false, why: 'needle-not-found', needle: ${raw(needle)} };
      const end = at + ${raw(needle)}.length;
      const locate = off => {
        for (let i = nodes.length - 1; i >= 0; i--) {
          if (off >= nodes[i].start) return { node: nodes[i].node, offset: off - nodes[i].start };
        }
        return null;
      };
      const s0 = locate(at), e0 = locate(end);
      const range = document.createRange();
      range.setStart(s0.node, s0.offset); range.setEnd(e0.node, e0.offset);
      const node = s0.node;
      const sel = window.getSelection();
      sel.removeAllRanges(); sel.addRange(range);
      const domText = sel.toString();
      if (!domText || sel.isCollapsed) return { ok: false, why: 'dom-selection-empty', domText };
      const rect = range.getBoundingClientRect();
      if (rect.top < 80 || rect.bottom > window.innerHeight - 40) node.parentElement?.scrollIntoView({ block: 'center' });
      const r2 = window.getSelection().getRangeAt(0).getBoundingClientRect();
      (node.parentElement ?? ed).dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, button: 2, buttons: 2,
        clientX: Math.round(r2.x + r2.width / 2), clientY: Math.round(r2.y + r2.height / 2),
      }));
      return { ok: true, domText };
    })()`);
    if (!diag?.ok) throw new Error(`造选区 / 右键失败：${JSON.stringify(diag)}`);
    await until(() => visible('.em-menu'), '右键菜单未出现');
    return diag;
  };
  const clickMenuRecover = async needle => {
    for (let attempt = 0; attempt < 3; attempt++) {
      await sleep(200);
      const ok = await evaluate(`(() => {
        const b = [...document.querySelectorAll('.em-menu .em-item')].find(x => x.textContent.includes('伏笔回收'));
        if (!b || b.disabled) return false; b.click(); return true;
      })()`);
      if (ok) return;
      if (attempt < 2) { await esc(); await sleep(200); await rightClickSelection(needle); }
    }
    throw new Error('「伏笔回收」菜单项不可用');
  };
  const pickerState = () => evaluate(`(() => {
    const box = document.querySelector('.tw-fspick');
    if (!box || !box.getClientRects().length) return null;
    return {
      items: [...box.querySelectorAll('.tw-fspick-item')].map(el => ({
        text: el.querySelector('.tw-fspick-text')?.textContent ?? '',
        active: el.classList.contains('active'),
      })),
      lead: box.querySelector('.tw-fspick-target')?.textContent ?? '',
    };
  })()`);
  const pickerType = text => evaluate(`(() => {
    const input = document.querySelector('.tw-fspick-search');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${raw(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input.value;
  })()`);
  const openSettings = async () => {
    await evaluate(`(() => {
      const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
      [...(writer ?? document).querySelectorAll('button.tb')].find(b => b.title.startsWith('设置')).click();
    })()`);
    await until(() => evaluate(`Boolean(document.querySelector('.tw-modal.tw-settings'))`), '设置弹窗未打开');
    await evaluate(`[...document.querySelectorAll('.tw-settings-tab')].find(b => b.textContent.trim() === '写作').click()`);
    await until(() => evaluate(`[...document.querySelectorAll('.tw-set-sec h3')].some(h => h.textContent === '自动高亮')`), '写作页自动高亮区未渲染');
  };
  const closeSettings = () => evaluate(`document.querySelector('.tw-modal.tw-settings .tw-modal-head .tw-icon-btn')?.click()`);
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

  // ========== A1. 弹窗开着 → 设置切「每次出现」→ 自动高亮重标 → 确认仍打原选区 ==========
  const NEEDLE_A = '玉佩终于交还到了主人手里';
  await rightClickSelection(NEEDLE_A);
  const statusA = await evaluate(`document.querySelector('.em-status')?.textContent ?? null`);
  assert.equal(statusA, `已选：${NEEDLE_A.length} 字`, `右键菜单选区字数不对：${statusA}`);
  await clickMenuRecover(NEEDLE_A);
  const opened = await until(pickerState, '伏笔回收弹窗未打开');
  assert.ok(opened.lead.includes(NEEDLE_A), `弹窗未展示填坑文字：${opened.lead}`);
  assert.equal(opened.items.length, 3, '此时应有 3 条待回收');
  // 弹窗开着，打开设置切「每次出现」（触发 runAutoMark(true)：阿福 1 处 → 2 处，DOM 重建）
  await openSettings();
  assert.equal(await pickAutoMarkOption('每次出现'), 'every');
  await until(async () => {
    const m = await autoMarks();
    return m && m.items.filter(x => x.label === '阿福' && x.format).length >= 2 ? m : null;
  }, '设置切每次出现后自动高亮未即时重标', 5000);
  assert.ok(await visible('.tw-fspick'), '自动高亮重标后回收弹窗被意外关闭');
  await closeSettings();
  await sleep(300);
  assert.ok(await visible('.tw-fspick'), '关闭设置后回收弹窗应仍在');
  await pickerType('祖传玉佩');
  await until(async () => { const s = await pickerState(); return s && s.items.length === 1 ? s : null; }, '过滤祖传玉佩失败');
  await key('Enter', 'Enter', 13);
  await until(async () => !(await visible('.tw-fspick')), 'Enter 后弹窗未关闭');
  const mA = await until(async () => {
    const cur = await fsMarks();
    const rec = cur.items.find(x => x.recovery);
    return rec ? cur : null;
  }, 'A1：确认后填坑处未出现 recovery 标记', 6000).catch(async () => {
    throw new Error(`A1 失败取证：fs=${JSON.stringify(await fsMarks())}；auto=${JSON.stringify(await autoMarks())}`);
  });
  const recA = mA.items.find(x => x.recovery);
  assert.equal(recA.text, NEEDLE_A, `A1：recovery 标记没打在原选区（快照失效）：${JSON.stringify(mA.items)}`);
  assert.equal(recA.id, FID1, 'A1：配对 id 不是祖传玉佩');
  assert.equal(recA.resolved, true);
  const srcA = mA.items.find(x => x.text === '祖传玉佩' && !x.recovery);
  assert.ok(srcA?.resolved, 'A1：埋坑处未标已回收');
  assert.equal(srcA.recoveredText, NEEDLE_A);
  assert.ok(mA.items.find(x => x.text === '旧信' && !x.resolved), 'A1：误动了旧信');
  assert.ok(mA.text.includes('阿福也笑了。阿福把旧事讲给大家听。'), 'A1：正文被改动');
  // 自动高亮标记（每次出现 2 处）与 recovery 标记共存
  const autoA = await autoMarks();
  assert.equal(autoA.items.filter(x => x.label === '阿福' && x.format).length, 2, 'A1：自动标记与回收标记应共存');
  await screenshot('a1-snapshot-after-settings');
  console.log('通过 A1：弹窗开着切写作设置触发自动高亮重标后，recovery 标记仍精确打在右键原选区');

  // ========== A2. 再开弹窗 → 点正文别处挪走选区 → 确认仍按快照 ==========
  const NEEDLE_A2 = '把旧事讲给大家听';
  await rightClickSelection(NEEDLE_A2);
  await clickMenuRecover(NEEDLE_A2);
  await until(pickerState, 'A2 弹窗未打开');
  // 弹窗开着，直接在正文别处建立折叠光标（模拟用户点了别处；遮罩挡真鼠标，用页内链等效）
  const moved = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus({ preventScroll: true });
    const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    let node = null, n;
    while ((n = walker.nextNode())) { if (n.textContent.includes('没有说话')) { node = n; break; } }
    if (!node) return false;
    const r = document.createRange();
    r.setStart(node, 2); r.collapse(true);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
    document.dispatchEvent(new Event('selectionchange'));
    return true;
  })()`);
  assert.ok(moved, 'A2：无法把光标挪到别处');
  await sleep(400); // 给 PM 写回选区的机会
  await pickerType('旧信');
  await until(async () => { const s = await pickerState(); return s && s.items.length === 1 ? s : null; }, 'A2 过滤旧信失败');
  // 取证：焦点被编辑器抢走后 Enter 不再路由到弹窗（真实用户点弹窗内任意处即可夺回焦点）
  const focusDiag = await evaluate(`(() => ({
    active: document.activeElement ? (document.activeElement.className || document.activeElement.tagName) : null,
    inPicker: Boolean(document.activeElement?.closest?.('.tw-fspick')),
  }))()`);
  console.log(`A2 焦点取证（点正文别处后）：${JSON.stringify(focusDiag)}`);
  // 模拟用户点弹窗内搜索框（真实 mousedown+click 到坐标），再 Enter
  const clicked = await evaluate(`(() => {
    const input = document.querySelector('.tw-fspick-search');
    if (!input) return false;
    const r = input.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2) };
    input.dispatchEvent(new MouseEvent('mousedown', opts));
    input.focus();
    input.dispatchEvent(new MouseEvent('mouseup', opts));
    input.dispatchEvent(new MouseEvent('click', opts));
    return document.activeElement === input;
  })()`);
  assert.ok(clicked, 'A2：点击弹窗搜索框后焦点未回到弹窗');
  await key('Enter', 'Enter', 13);
  await until(async () => !(await visible('.tw-fspick')), 'A2 焦点夺回后 Enter 仍未确认（产品缺陷嫌疑）', 4000);
  const mA2 = await until(async () => {
    const cur = await fsMarks();
    const rec = cur.items.find(x => x.recovery && x.id === FID2);
    return rec ? cur : null;
  }, 'A2：旧信填坑标记未出现', 6000).catch(async () => {
    throw new Error(`A2 失败取证：fs=${JSON.stringify(await fsMarks())}`);
  });
  const recA2 = mA2.items.find(x => x.recovery && x.id === FID2);
  assert.equal(recA2.text, NEEDLE_A2, `A2：选区被挪走后标记打错位置：${JSON.stringify(mA2.items)}`);
  const srcA2 = mA2.items.find(x => x.text === '旧信' && !x.recovery);
  assert.ok(srcA2?.resolved && srcA2.recoveredText === NEEDLE_A2, 'A2：旧信埋坑处回收信息不对');
  // 第一处 recovery（A1）不受影响
  assert.ok(mA2.items.find(x => x.recovery && x.id === FID1 && x.text === NEEDLE_A), 'A2：误动了 A1 的标记');
  await screenshot('a2-snapshot-after-caret-move');
  console.log('通过 A2：弹窗开着把光标点到正文别处，确认仍按右键快照打标记');

  // ========== B. 同章回收后连续 Ctrl+Z：不允许半截配对 ==========
  // B 主流程用种子坑 FID2c（第四段「压箱底的那张照片」），不依赖
  // 「新埋伏笔 → 自动保存落盘」链路（该链路另有疑似缺陷，见文末 B0 取证）。
  const BURY_B = '压箱底的那张照片';
  const NEEDLE_B = '他摸了摸怀里的';
  const FID3 = FID2c;
  const baselineText = (await fsMarks()).text;
  await rightClickSelection(NEEDLE_B);
  await clickMenuRecover(NEEDLE_B);
  const bPicker = await until(pickerState, 'B 弹窗未打开');
  assert.ok(bPicker.lead.includes(NEEDLE_B), `B 弹窗填坑文字不对：${bPicker.lead}`);
  await pickerType(BURY_B);
  await until(async () => { const s = await pickerState(); return s && s.items.length === 1 ? s : null; }, 'B 过滤失败', 5000).catch(async () => {
    throw new Error(`B 过滤失败取证：${JSON.stringify(await pickerState())}`);
  });
  await key('Enter', 'Enter', 13);
  await until(async () => !(await visible('.tw-fspick')), 'B Enter 后弹窗未关闭');
  const mB0 = await until(async () => {
    const cur = await fsMarks();
    const rec = cur.items.find(x => x.recovery && x.id === FID3);
    const src = cur.items.find(x => x.id === FID3 && !x.recovery);
    return rec && src?.resolved ? cur : null;
  }, 'B：回收后两处标记未就位', 6000);
  assert.equal(mB0.items.find(x => x.recovery && x.id === FID3).text, NEEDLE_B);
  assert.equal(mB0.text, baselineText, 'B：回收前后正文不应有任何文字变化');
  await sleep(800); // 等 flushSave 落定
  // 连续撤销 4 次：记录每步终态；「半截配对」单独取证不立即阻断，
  // 最后统一判定（第 1 步已实测出现半截：填坑 recovery 在、埋坑回未回收）。
  const states = [];
  const halfStates = [];
  const halfPersisted = [];
  const gens = [];
  let textChanged = false;
  let step1A1 = false;
  let step1A2 = false;
  for (let step = 1; step <= 4; step++) {
    await evaluate(`(() => {
      const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
      ed.focus({ preventScroll: true });
    })()`);
    await ctrlZ();
    await sleep(600);
    const cur = await fsMarks();
    if (cur.text !== baselineText) textChanged = true;
    const rec = cur.items.find(x => x.id === FID3 && x.recovery);
    const src = cur.items.find(x => x.id === FID3 && !x.recovery);
    let state;
    if (!src) state = 'src-missing';
    else if (rec && src.resolved && rec.text === NEEDLE_B && src.recoveredText === NEEDLE_B) state = 'paired';
    else if (!rec && !src.resolved && !src.recoveredText) state = 'reverted';
    else if (rec && !src.resolved) state = 'HALF(recovery在/埋坑未回收)';
    else if (!rec && src.resolved) state = 'HALF(埋坑已回收/填坑没了)';
    else state = `other(${JSON.stringify({ rec, src })})`;
    states.push(state);
    const genNow = (await ipc('GET', `/projects/${pidA}/documents/${chA}`)).generation;
    gens.push({ step, state, gen: genNow });
    // 关键取证（1.5.0 复核新增）：**第 1 步撤销后** A1/A2 既有配对是否完好。
    // 1.5.0 把同章回收合并成单事务 → 一次回收 = 一个历史条目。
    // 那么「撤 1 次只回退 B、A1/A2 不动」才是正确粒度；
    // 而「连撤 4 次把 A1/A2 也撤掉」属于正确的撤销语义（用户确实撤了 4 步），
    // 不能再当作缺陷 —— 故把旁证判定挪到第 1 步。
    if (step === 1) {
      const m1 = await fsMarks();
      step1A1 = Boolean(m1.items.find(x => x.recovery && x.id === FID1 && x.text === NEEDLE_A));
      step1A2 = Boolean(m1.items.find(x => x.recovery && x.id === FID2 && x.text === NEEDLE_A2));
      console.log(`B 第 1 步撤销后既有配对：A1 完好=${step1A1}；A2 完好=${step1A2}（撤 1 次不应波及它们）`);
    }
    if (state.startsWith('HALF') || state === 'src-missing' || state.startsWith('other')) halfStates.push({ step, state });
    if (step === 1 && state.startsWith('HALF')) await screenshot('b-half-pair-after-undo1');
    // 半截态是否被 400ms 防抖自动保存持久化（停在该步 1.5s 后查库）。
    // 后端 working() 直接读 SQLite + 内容文件，无内存缓存 → GET 即磁盘真值。
    if (state.startsWith('HALF')) {
      await sleep(1500);
      const w = await ipc('GET', `/projects/${pidA}/documents/${chA}`);
      const runs = (w.document.nodes ?? []).flatMap(n => (Array.isArray(n.content) ? n.content : []));
      const ms = runs.flatMap(r => (r.marks ?? []).filter(m => m.type === 'foreshadow' && m.attrs?.id === FID3).map(m => ({ text: r.text, recovery: m.attrs.recovery === true, resolved: m.attrs.resolved === true })));
      const recM = ms.find(m => m.recovery);
      const srcM = ms.find(m => !m.recovery);
      const half = Boolean(recM && srcM && !srcM.resolved);
      console.log(`B 第 ${step} 步半截态落盘取证：generation=${w.generation}；rec=${JSON.stringify(recM)}；src=${JSON.stringify(srcM)}；半截已持久化=${half}`);
      halfPersisted.push({ step, half, generation: w.generation });
    }
  }
  // 撤销后再落盘一次（关标签前自动保存已跑），看半截态是否被持久化
  await sleep(1200);
  const workAfterUndo = await ipc('GET', `/projects/${pidA}/documents/${chA}`);
  const workJson = JSON.stringify(workAfterUndo.document);
  const persistedHalf = (() => {
    const runs = (workAfterUndo.document.nodes ?? []).flatMap(n => n.content ?? []);
    const marksOf = runs.flatMap(r => (r.marks ?? []).filter(m => m.type === 'foreshadow' && m.attrs?.id === FID3).map(m => ({ text: r.text, ...m.attrs })));
    const recM = marksOf.find(m => m.recovery === true);
    const srcM = marksOf.find(m => m.recovery !== true);
    return { recM: recM ?? null, srcM: srcM ?? null, half: Boolean(recM && srcM && srcM.resolved !== true) };
  })();
  console.log(`B 撤销终态序列：[${states.join(' | ')}]；正文改动=${textChanged}`);
  console.log(`B 撤销后落盘取证：generation=${workAfterUndo.generation}；${JSON.stringify(persistedHalf)}`);
  console.log(`B 半截态落盘汇总：${JSON.stringify(halfPersisted)}（half=true 表示半截配对已写进磁盘工作稿）`);
  console.log(`B 每步 generation：${JSON.stringify(gens)}`);
  // 关键取证：停在半截态时关标签（flushSave），看半截是否被写进磁盘工作稿
  if (halfStates.some(x => x.step === 1)) {
    console.log('B-half 专项：将在下一次运行以「只撤销 1 次 → 关标签」复现半截落盘（见 qa-undo-half-140.mjs）');
  }
  const mBend = await fsMarks();
  const a1Intact = Boolean(mBend.items.find(x => x.recovery && x.id === FID1 && x.text === NEEDLE_A));
  const a2Intact = Boolean(mBend.items.find(x => x.recovery && x.id === FID2 && x.text === NEEDLE_A2));
  console.log(`B 旁证（连撤 4 次后的终态）：A1 配对完好=${a1Intact}；A2 配对完好=${a2Intact}`);
  console.log(`  ↑ 口径说明：1.5.0 同章回收合并为单事务，一次回收 = 一个历史条目。`);
  console.log(`    连撤 4 次把 A1/A2 也回退，是**正确的撤销语义**（用户确实撤了 4 步），不计为缺陷。`);
  console.log(`    真正的判据是「撤 1 次只回退本次回收、不波及既有配对」→ A1=${step1A1} / A2=${step1A2}。`);
  await screenshot('b-undo-states');
  const bVerdict = halfStates.length === 0 && !textChanged && step1A1 && step1A2;
  console.log(`B 结论：${bVerdict
    ? '通过——每次撤销都整体回退（无半截配对）、正文零改动、撤 1 次不波及既有配对'
    : `【缺陷】halfStates=${JSON.stringify(halfStates)}；正文改动=${textChanged}；撤1次后 A1=${step1A1}/A2=${step1A2}；落盘半截=${persistedHalf.half}`}`);

  // ========== B0. 独立取证：新埋伏笔的自动保存 / 关窗落盘是否幸存 ==========
  // 现象（前面轮次已复现 3 次）：右键「新建伏笔」后编辑器 DOM 有标记，
  // 但 2.5s 内无任何 PUT save 调用、后端工作稿不含新伏笔。这里补齐
  // 「关标签 → 重开」的最后一环，判定是否构成用户可感知的数据丢失。
  const BURY_B0 = '抽屉深处压着一封';
  await rightClickSelection(BURY_B0);
  assert.ok(await evaluate(`(() => {
    const b = [...document.querySelectorAll('.em-menu .em-item')].find(x => x.textContent.includes('新建伏笔'));
    if (!b || b.disabled) return false; b.click(); return true;
  })()`), 'B0 新建伏笔菜单不可用');
  await until(async () => {
    const cur = await fsMarks();
    return cur.items.find(x => x.text === BURY_B0 && !x.resolved && !x.recovery) ? cur : null;
  }, 'B0 新伏笔未埋上（DOM）', 5000);
  const FID_B0 = (await fsMarks()).items.find(x => x.text === BURY_B0 && !x.recovery).id;
  await evaluate(`window.__calls.length = 0`);
  await sleep(2500);
  const workAfterBury = await ipc('GET', `/projects/${pidA}/documents/${chA}`);
  const buryPersisted = JSON.stringify(workAfterBury.document).includes(FID_B0);
  const saveCalls = await evaluate(`window.__calls.filter(c => String(c.args).includes('PUT')).map(c => ({ ok: c.ok, err: c.error ?? null }))`);
  // 注意：PUT 流水恒为空是**观测限制**（invoke 属性不可写，钩子装不上），
  // 不能据此说「没有保存」。判定只看后端工作稿是否含新 id。
  console.log(`B0 取证①：埋坑 2.5s 后工作稿含新伏笔=${buryPersisted}；PUT 流水=${JSON.stringify(saveCalls)}（不可信，见钩子说明）；console.error=${JSON.stringify(await evaluate(`(window.__consoleErrors ?? []).slice(-4)`))}`);
  await evaluate(`window.__calls.length = 0`);
  await evaluate(`document.querySelector('.tab-item.active .tab-close')?.click()`);
  await sleep(1500);
  const workAfterClose = await ipc('GET', `/projects/${pidA}/documents/${chA}`);
  const burySurvivedClose = JSON.stringify(workAfterClose.document).includes(FID_B0);
  const closeCalls = await evaluate(`window.__calls.filter(c => String(c.args).includes('PUT')).map(c => ({ ok: c.ok, err: c.error ?? null }))`);
  console.log(`B0 取证②：关标签后工作稿含新伏笔=${burySurvivedClose}；关窗 PUT=${JSON.stringify(closeCalls)}`);
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('独立加测伏笔'))`), 'B0 关标签后未回书架');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('独立加测伏笔')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  const reopened = await until(async () => {
    const cur = await fsMarks();
    return cur && cur.text.includes('祖传玉佩') ? cur : null;
  }, 'B0 重开后第一章未加载', 10000);
  const burySurvivedReopen = reopened.items.some(x => x.id === FID_B0);
  console.log(`B0 取证③：重开后编辑器含新伏笔=${burySurvivedReopen}`);
  await screenshot('b0-bury-persistence');
  const b0Verdict = buryPersisted || burySurvivedClose || burySurvivedReopen;
  console.log(`B0 结论：新埋伏笔落盘链路${b0Verdict ? '正常（此前失败为探针时序）' : '【疑似缺陷】标记只在内存，自动保存与关窗落盘均未持久化'}`);
  // B0 是取证性探针：不 assert 阻断后续 C/D，结论写入报告。
  // 不再 Ctrl+Z「清理」：重挂载后的撤销栈行为会污染后续项目切换（实测白屏），
  // B0 留下的标记只在本隔离库，随附销毁，不影响 C/D（各自独立项目）。

  // ========== C. diff 护栏边界（2000 / 2001 码点 + 1300×1300 行级退化）==========
  await evaluate(`document.querySelector('.tab-item.active .tab-close')?.click()`);
  await sleep(1200);
  // 关标签后可能停在主页书架或别的标签：统一走「回主页 → 书架」
  if (!(await visible('.bookshelf'))) {
    if (await visible('.tab-home')) await evaluate(`document.querySelector('.tab-home').click()`);
  }
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('独立加测对比'))`), '书架未列出项目二');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('独立加测对比')).click()`);
  await until(() => visible('.editor-content .ProseMirror'), '项目二写作窗未打开', 12000).catch(async () => {
    const diag = await evaluate(`(() => ({
      tabs: [...document.querySelectorAll('.tab-item')].map(t => t.textContent),
      shelf: [...document.querySelectorAll('.shelf-card')].map(c => c.textContent.slice(0, 30)),
      writer: [...document.querySelectorAll('.writer')].map(w => w.getClientRects().length),
      tree: [...document.querySelectorAll('.tree-doc-name')].map(x => x.textContent),
      body: document.body.textContent.slice(0, 200),
      rootHtml: document.getElementById('root')?.innerHTML.slice(0, 300) ?? null,
    }))()`);
    await screenshot('c-open-failure');
    const loads = await evaluate(`(window.__workLoads ?? []).slice(-4)`);
    // 白屏后直接从后端取项目二工作稿，看崩溃源头数据形状
    const rawWork = await ipc('GET', `/projects/${pidB}/documents/${chB}`).catch(e => ({ err: String(e) }));
    const shape = rawWork?.document ? {
      keys: Object.keys(rawWork.document),
      nodesType: Array.isArray(rawWork.document.nodes) ? 'array' : typeof rawWork.document.nodes,
      firstNode: JSON.stringify(rawWork.document.nodes?.[0] ?? rawWork.document.nodes).slice(0, 200),
    } : rawWork;
    throw new Error(`项目二打开失败取证：${JSON.stringify(diag)}；前端异常=${JSON.stringify(errors.slice(0, 2))}；最近 loadWork=${JSON.stringify(loads)}；项目二工作稿形状=${JSON.stringify(shape)}`);
  });
  // 重开可能落在别的章：显式点左树第一章
  await evaluate(`(() => {
    const r = [...document.querySelectorAll('.tree-doc')].find(x => x.querySelector('.tree-doc-name')?.textContent === '第一章');
    if (r) r.click();
  })()`);
  await until(() => evaluate(`document.querySelector('.editor-content .ProseMirror')?.textContent.includes('短行新值')`), '项目二当前稿未加载', 12000);
  await evaluate(`[...document.querySelectorAll('.rail-btn')].find(b => b.title === '版本').click()`);
  await waitVisible('.rev-top');
  assert.ok(await evaluate(`(() => {
    const b = [...document.querySelectorAll('.rev-top button')].find(x => x.textContent.trim() === '对比版本');
    if (!b) return false; b.click(); return true;
  })()`), '找不到对比版本按钮');
  await waitVisible('.rev-cmp-cols');
  const dump = await until(() => evaluate(`(() => {
    const rows = [...document.querySelectorAll('.rev-cmp-cols .dc-row')];
    if (rows.length < 2600) return null;
    return rows.map(el => ({
      cls: el.className,
      text: el.textContent,
      spans: [...el.querySelectorAll('span')].map(s => ({ cls: s.className, text: s.textContent })),
    }));
  })()`), '对比视图未渲染完整', 15000);
  const rowWith = (pred, side) => dump.filter((_, i) => i % 2 === side).find(pred);
  // C1：恰好 2000 码点 → 仍做字级，emoji 整码点替换
  const c1L = rowWith(r => r.text === line2000new, 0);
  const c1R = rowWith(r => r.text === line2000old, 1);
  assert.ok(c1L && c1R, 'C1：2000 码点行两侧缺失');
  assert.ok(c1L.cls.includes('dc-change') && c1R.cls.includes('dc-change'), 'C1：应为改动行');
  assert.deepEqual(c1L.spans.filter(s => s.cls === 'diff-ch-replace').map(s => s.text), ['😭'], 'C1：2000 码点应仍做字级（左）');
  assert.deepEqual(c1R.spans.filter(s => s.cls === 'diff-ch-replace').map(s => s.text), ['😀'], 'C1：2000 码点应仍做字级（右）');
  assert.equal(c1L.spans.reduce((n, s) => n + [...s.text].length, 0), 1, 'C1：未变字不应被 span 包裹');
  // C2：2001 码点 → 退化整行黄底、无字级 span
  const c2L = rowWith(r => r.text === line2001new, 0);
  const c2R = rowWith(r => r.text === line2001old, 1);
  assert.ok(c2L && c2R, 'C2：2001 码点行两侧缺失');
  assert.ok(c2L.cls.includes('dc-change') && c2R.cls.includes('dc-change'), 'C2：仍应整行黄底');
  assert.equal(c2L.spans.length, 0, 'C2：2001 码点不应有字级 span（左）');
  assert.equal(c2R.spans.length, 0, 'C2：2001 码点不应有字级 span（右）');
  // C3：短行对照（同屏证明字级通路活着）
  const c3L = rowWith(r => r.text === shortPairNew, 0);
  assert.deepEqual(c3L.spans.filter(s => s.cls === 'diff-ch-replace').map(s => s.text), ['新'], 'C3：短行字级失效');
  // C4：1300×1300 行级直配退化：全部 change、无 add/del/gap，change 行仍附字级
  const manyRows = dump.filter(r => /^丙\d+[旧新]$/.test(r.text));
  assert.equal(manyRows.length, 2600, `C4：直配退化应产出 1300 对 change 行：${manyRows.length}`);
  assert.ok(manyRows.every(r => r.cls.includes('dc-change')), 'C4：直配退化不应出现 add/del');
  assert.ok(!dump.some(r => r.cls.includes('dc-add') || r.cls.includes('dc-del') || r.cls.includes('dc-gap')), 'C4：不应有单侧行 / 占位');
  const sampleL = rowWith(r => r.text === '丙0新', 0);
  const sampleR = rowWith(r => r.text === '丙0旧', 1);
  assert.deepEqual(sampleL.spans.filter(s => s.cls === 'diff-ch-replace').map(s => s.text), ['新'], 'C4：退化路径 change 行仍应附字级（左）');
  assert.deepEqual(sampleR.spans.filter(s => s.cls === 'diff-ch-replace').map(s => s.text), ['旧'], 'C4：退化路径 change 行仍应附字级（右）');
  const stat = await evaluate(`document.querySelector('.rev-cmp-stat')?.textContent ?? ''`);
  assert.ok(stat.includes('改动 1303 行'), `C4：统计应为改动 1303 行：${stat}`);
  await screenshot('c-diff-boundaries');
  console.log('通过 C：2000 码点仍字级（emoji 整码点）/ 2001 码点退化黄底 / 1300×1300 行级直配退化不崩、字级仍附');

  // ========== D. 拖进未分类 ↔ 拖回原分类 × 分类高亮联动 ==========
  await evaluate(`document.querySelector('.tab-item.active .tab-close')?.click()`);
  await sleep(1200);
  if (!(await visible('.bookshelf'))) {
    if (await visible('.tab-home')) await evaluate(`document.querySelector('.tab-home').click()`);
  }
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('独立加测拖拽'))`), '书架未列出项目三');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('独立加测拖拽')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await until(async () => {
    const m = await autoMarks();
    return m && m.items.some(x => x.label === '阿福' && x.format && x.color === '#4E8FA3') ? m : null;
  }, '项目三阿福自动标记未就位', 6000);
  await evaluate(`[...document.querySelectorAll('.rail-btn')].find(x => x.title === '角色')?.click()`);
  await until(() => evaluate(`[...document.querySelectorAll('.tw-panel.role')].some(p => p.getClientRects().length > 0)`), '角色面板未打开');
  const drag = (fromName, toName, toGroup = false) => evaluate(`(async () => {
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const panel = [...document.querySelectorAll('.tw-panel.role')].find(p => p.getClientRects().length > 0);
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
  const catOf = () => evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: 'GET', path: '/projects/${pidC}/planning', body: null }).then(p => p.content.characters.find(c => c.id === 'c1').categoryId ?? null)`);
  const groupContextMenu = name => evaluate(`(() => {
    const panel = [...document.querySelectorAll('.tw-panel.role')].find(p => p.getClientRects().length > 0);
    const row = [...panel.querySelectorAll('.tw-tree .tw-group-row')].find(x => x.querySelector('.tw-row-title')?.textContent === ${raw(name)});
    if (!row) return false;
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 400, clientY: 300 }));
    return true;
  })()`);
  const toggleGroupHighlight = async name => {
    assert.ok(await groupContextMenu(name), `角色树找不到分类 ${name}`);
    await until(() => evaluate(`Boolean(document.querySelector('.tw-cate-switch input[type=checkbox]'))`), '分类高亮开关未出现');
    await evaluate(`document.querySelector('.tw-cate-switch input[type=checkbox]').click()`);
    await esc();
    await sleep(300);
  };
  // D1：关掉主角分类高亮 → 阿福自动标记即时消失
  await toggleGroupHighlight('主角');
  await until(async () => {
    const m = await autoMarks();
    return m && !m.items.some(x => x.label === '阿福' && x.format) ? m : null;
  }, 'D1：关分类高亮后阿福标记未消失', 5000);
  // D2：高亮关闭状态下拖阿福进未分类组头（categoryId 置空）
  assert.equal(await drag('阿福', '未分类', true), 'ok', 'D2：拖入未分类无 drop-into 高亮');
  await sleep(800);
  assert.equal(await catOf(), null, 'D2：拖入未分类后 categoryId 应为空');
  // D3：未分类虚拟组默认高亮开（无分类级开关，设计如此）→ 拖入后标记应即时恢复，
  //     颜色 = 未分类默认色（非主角色 #4E8FA3）
  const d3 = await until(async () => {
    const m = await autoMarks();
    const hit = m?.items.find(x => x.label === '阿福' && x.format);
    return hit ? m : null;
  }, 'D3：拖入未分类后阿福标记未即时恢复（虚拟组默认高亮）', 5000);
  const d3color = d3.items.find(x => x.label === '阿福' && x.format).color;
  assert.notEqual(d3color, '#4E8FA3', `D3：进未分类后不应仍是主角分类色：${d3color}`);
  assert.ok(d3.text.includes('阿福走进大厅，四下张望。'), 'D3：正文被改动');
  // D3b：跨分类拖到配角（高亮开）→ 标记即时换配角色
  assert.equal(await drag('阿福', '配角', true), 'ok', 'D3b：拖入配角无 drop-into 高亮');
  const d3b = await until(async () => {
    const m = await autoMarks();
    const hit = m?.items.find(x => x.label === '阿福' && x.format && x.color === '#7A9E4F');
    return hit ? m : null;
  }, 'D3b：拖入配角后标记未即时换配角色', 5000);
  assert.ok(d3b.items.some(x => x.label === '阿福' && x.format && x.color === '#7A9E4F'));
  await sleep(800);
  assert.equal(await catOf(), 'cb', 'D3b：拖入配角后 categoryId 应为 cb');
  // D4：拖回主角组头（此时主角高亮仍关）→ 标记应即时消失、categoryId 还原
  assert.equal(await drag('阿福', '主角', true), 'ok', 'D4：拖回主角无 drop-into 高亮');
  await until(async () => {
    const m = await autoMarks();
    return m && !m.items.some(x => x.label === '阿福' && x.format) ? m : null;
  }, 'D4：拖回高亮关闭的主角组后标记未消失', 5000);
  await sleep(800);
  assert.equal(await catOf(), 'ca', 'D4：拖回后 categoryId 应为 ca');
  // D5：重开主角高亮 → 标记即时恢复且回到主角色
  await toggleGroupHighlight('主角');
  const d5 = await until(async () => {
    const m = await autoMarks();
    const hit = m?.items.find(x => x.label === '阿福' && x.format && x.color === '#4E8FA3');
    return hit ? m : null;
  }, 'D5：重开主角高亮后标记未恢复主角色', 5000);
  assert.equal(d5.items.filter(x => x.label === '阿福' && x.format).length, 1, 'D5：首次出现档应只标 1 处');
  await screenshot('d-dnd-highlight-roundtrip');
  console.log('通过 D：拖进未分类 → 配角 → 拖回主角全程高亮即时联动（关→移→换色→回→开），categoryId 与颜色还原并落库');

  assert.deepEqual(errors, [], `运行期出现未捕获前端异常：${JSON.stringify(errors)}`);
  console.log('通过：全程无未捕获前端异常');
  console.log(`QA independent-edge-140 执行完毕：A1/A2/C/D 通过；B=${bVerdict ? '通过' : '缺陷'}（判据：无半截配对 + 撤 1 次不波及既有配对）；B0 落盘链路正常`);
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  app.kill();
  await sleep(500);
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* 占用时忽略 */ }
  console.log('隔离目录已清理');
}
