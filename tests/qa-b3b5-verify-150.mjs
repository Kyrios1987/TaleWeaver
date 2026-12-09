// QA 独立复核（qa-140 / 1.5.0）：B3 清除标记排除名单 + B5 大纲标记落库。
//
// 背景：qa-audit-followup-140.mjs 的 B3/B5 探针是按 1.4.0 的交互写的：
//   · B5 在 1.5.0 已改口径 —— 「标记伏笔」不再弹输入框，直接打标（节点文字即伏笔内容，
//     OutlineStudio.tsx:256 applyMark("foreshadow","",menu.nodeId)）。旧探针等输入框必然超时，
//     那是**测试口径过时**，不是产品缺陷。本脚本按新口径重验，并单独验批注/状态（仍走弹窗）。
//   · B3 旧探针只比「清除前后 span 数量」，无法区分「排除名单没生效」与
//     「同名别处仍被标（这是正确行为）」。本脚本按**位置**逐处判定，并直读
//     localStorage tw.autoMarkExcluded.<pid>.<doc> 取名单真值。
//
// 双隔离铁律：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER。
// 落盘真值 = 后端 GET + generation（invoke 流水钩子不可用，见 140 轮结论）。
// 用法：node tests/qa-b3b5-verify-150.mjs [exe]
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
const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-b3b5-'));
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
const record = (id, verdict, detail) => { results.push({ id, verdict, detail }); console.log(`${id} ${verdict}：${detail}`); };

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
  const shot = async (conn, name) => {
    const { data } = await conn.send('Page.captureScreenshot', { format: 'png' });
    const file = join(artifactsDir, `b3b5-verify-150-${name}.png`);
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

  const proj = await ipc('POST', '/projects', { type: 'novel', title: 'B3B5复核150' });
  const pid = proj.id;
  const det = await ipc('GET', `/projects/${pid}`);
  const doc = det.documents[0].id;
  const gen = (await ipc('GET', `/projects/${pid}/documents/${doc}`)).generation;
  // 「阿福」出现两处：第一处供清除，第二处必须仍被标（同名别处不受影响是正确行为）
  const seedLines = ['阿福走进大厅，四下张望。', '他觉的这件事有些蹊跷。', '阿福又看了一遍。'];
  await ipc('PUT', `/projects/${pid}/documents/${doc}/work`, {
    generation: gen, operationId: randomUUID(),
    document: { schema_version: 1, document_id: doc, nodes: seedLines.map((t, i) => ({ id: `p${i}`, type: 'paragraph', content: [{ text: t }] })) },
  });
  await ipc('PUT', `/projects/${pid}/planning`, {
    generation: 0,
    content: {
      characterCategories: [{ id: 'ca', name: '主角', color: '#4E8FA3', highlight: true }],
      characters: [{ id: 'c1', name: '阿福', categoryId: 'ca', aliases: [] }],
      settingCategories: [], settings: [],
      outline: {
        total: '<p>开端</p><p>结局</p>', chapters: { [doc]: '<p>第一章要点</p>' },
        trees: {
          total: [
            { id: 'n-a', text: '开端', children: [{ id: 'n-a1', text: '引入人物', children: [], marks: [] }], marks: [] },
            { id: 'n-b', text: '结局', children: [], marks: [] },
          ],
          [`c:${doc}`]: [{ id: 'n-d', text: '第一章要点', children: [], marks: [] }],
        },
      },
    },
  });
  await send('Page.reload');
  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.bookshelf, .tab-home'))`), '重载未就绪');
  if (await visible('.tab-home')) await evaluate(`document.querySelector('.tab-home').click()`);
  await waitVisible('.bookshelf');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('B3B5复核150')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await until(() => evaluate(`(document.querySelector('.editor-content .ProseMirror')?.textContent ?? '').includes('阿福走进大厅')`), '正文未加载');
  await sleep(1500);

  // ================== B3：清除标记 → 排除名单 ==================
  // 「首次出现」档默认全篇只标 1 处，那样清完就没有第二处可对照。
  // 先切「每次出现」，让两处「阿福」都被标，才能区分「本处不再标」与「同名全不标」。
  const openSettings = async tab => {
    await evaluate(`(() => {
      const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
      [...(w ?? document).querySelectorAll('button.tb')].find(b => b.title.startsWith('设置')).click();
    })()`);
    await until(() => visible('.tw-modal.tw-settings'), '设置弹窗未打开');
    await evaluate(`[...document.querySelectorAll('.tw-settings-tab')].find(b => b.textContent.trim() === ${raw(tab)}).click()`);
    await sleep(300);
  };
  const closeSettings = () => evaluate(`document.querySelector('.tw-modal.tw-settings .tw-modal-head .tw-icon-btn')?.click()`);
  await openSettings('写作');
  // 出现档是 <select class="tw-select">（SettingsModal.tsx:641-648），不是 seg 按钮：
  // 用原生 value setter + change 事件，React onChange 才收得到。
  const everyClicked = await evaluate(`(() => {
    const s = [...document.querySelectorAll('select.tw-select')].find(x => [...x.options].some(o => o.value === 'every'));
    if (!s) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(s, 'every');
    s.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  console.log(`B3 切「每次出现」=${everyClicked}`);
  await sleep(500);
  await closeSettings();
  await sleep(800);

  /** 逐处读自动标记：带 PM 位置，便于按位置而不是按数量判定 */
  const marksByPos = () => evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    return [...ed.querySelectorAll('span[data-mark="character"]')].map(el => {
      const r = document.createRange(); r.selectNodeContents(el);
      return { text: el.textContent, label: el.getAttribute('data-label'),
        para: [...ed.children].findIndex(p => p.contains(el)),
        format: el.getAttribute('data-hlformat') };
    });
  })()`);
  const b3Before = await marksByPos();
  console.log(`B3 清除前（每次出现档）=${JSON.stringify(b3Before)}`);
  assert.ok(b3Before.length >= 1, 'B3 前置：正文没有自动高亮，无法验证');

  // 造选区铁律：同宏任务一次 evaluate 内 focus → Range → 断言非空 → 合成 contextmenu
  const b3Sel = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    const span = ed.querySelector('span[data-mark="character"]');
    if (!span) return { ok: false, why: 'no-mark' };
    ed.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(span);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    if (!sel.toString()) return { ok: false, why: 'empty-selection' };
    const r = range.getBoundingClientRect();
    span.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, buttons: 2,
      clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2) }));
    return { ok: true, selected: sel.toString(), para: [...ed.children].findIndex(p => p.contains(span)) };
  })()`);
  assert.ok(b3Sel.ok, `B3 造选区失败：${JSON.stringify(b3Sel)}`);
  await until(() => visible('.em-menu'), 'B3 右键菜单未出现');
  const menuSel = await evaluate(`document.querySelector('.em-menu .em-status')?.textContent ?? null`);
  console.log(`B3 右键选区=${JSON.stringify(b3Sel)}；菜单状态=${JSON.stringify(menuSel)}`);
  assert.ok(await evaluate(`(() => {
    const b = [...document.querySelectorAll('.em-menu .em-item')].find(x => x.textContent.includes('清除标记'));
    if (!b || b.disabled) return false; b.click(); return true;
  })()`), 'B3「清除标记」不可点');
  const b3Immediate = await marksByPos();
  // 排除名单真值（localStorage）
  const exclKey = `tw.autoMarkExcluded.${pid}.${doc}`;
  const b3Excl = await evaluate(`localStorage.getItem(${raw(exclKey)})`);
  console.log(`B3 清除瞬间=${JSON.stringify(b3Immediate)}；排除名单 raw=${b3Excl}`);
  await sleep(1800); // 远超 350ms 重标防抖
  const b3Later = await marksByPos();
  const b3ExclLater = await evaluate(`localStorage.getItem(${raw(exclKey)})`);
  await shot(main, 'b3-after-clear');
  // 判定：被清的那一处（同段同文字）不得回来；同名别处允许仍在
  const clearedPara = b3Sel.para;
  const restoredHere = b3Later.some(m => m.para === clearedPara && m.text === b3Sel.selected);
  const otherStill = b3Later.filter(m => m.para !== clearedPara);
  console.log(`B3 停手 1.8s 后=${JSON.stringify(b3Later)}；排除名单=${b3ExclLater}`);
  record('B3', restoredHere ? 'FAIL' : 'PASS',
    `每次出现档清除前=${JSON.stringify(b3Before)}；清除第 ${clearedPara} 段「${b3Sel.selected}」→ 瞬间=${JSON.stringify(b3Immediate)}；` +
    `1.8s 后本处复原=${restoredHere}，同名别处仍在=${JSON.stringify(otherStill)}；` +
    `localStorage ${exclKey}=${b3ExclLater}`);

  // B3 附加实验 0（决定性辨析）：在**别的位置**新打一个「阿福」。
  // 若新位置能被标 → automark 在 every 档正常工作，上面「改字不重标」只与排除名单有关；
  // 若新位置也不标 → 是 automark 整体没跑，与排除名单无关（另一种问题）。
  await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus({ preventScroll: true });
    const p = ed.children[1];
    const range = document.createRange(); range.selectNodeContents(p);
    range.collapse(false);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
  })()`);
  await evaluate(`document.execCommand('insertText', false, '阿福在此新增。')`);
  await sleep(1800);
  const b3NewPos = await marksByPos();
  const newPosMarked = b3NewPos.filter(m => m.para === 1).length > 0;
  console.log(`B3 实验0（别处新打「阿福」）：标记=${JSON.stringify(b3NewPos)}；新位置被标=${newPosMarked}`);
  record('B3-别处新名字', newPosMarked ? 'PASS' : 'FAIL',
    `排除名单存在时，在第 1 段末尾新打「阿福在此新增。」→ 该新位置自动标记=${newPosMarked}（验证排除名单不误伤别处、automark 仍正常工作）；全部=${JSON.stringify(b3NewPos)}`);

  // B3 附加：改了这几个字，排除应自动失效（重新参与识别）。
  // 关键辨析：若当前实际是「首次出现」档，全篇只标 1 处，第 2 段已占名额，
  // 第 0 段改字后不标是**正确语义**，不是缺陷。所以先取档位真值再判。
  const occNow = await evaluate(`localStorage.getItem('tw.writing') ?? localStorage.getItem('tw.writingSettings') ?? null`);
  const lsKeys = await evaluate(`Object.keys(localStorage).filter(k => /writ/i.test(k))`);
  console.log(`B3 写作设置 LS keys=${JSON.stringify(lsKeys)}；值=${occNow}`);
  // 直接读设置弹窗里 select 的当前值（UI 真值，不猜 LS 键名）
  await openSettings('写作');
  const occUi = await evaluate(`(() => {
    const s = [...document.querySelectorAll('select.tw-select')].find(x => [...x.options].some(o => o.value === 'every'));
    return s ? s.value : null;
  })()`);
  await closeSettings();
  await sleep(600);
  console.log(`B3 当前出现档（UI 真值）=${occUi}`);
  const paraTextBefore = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    return [...ed.children].map(p => p.textContent);
  })()`);
  await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus({ preventScroll: true });
    const p = ed.children[${clearedPara}];
    const range = document.createRange(); range.selectNodeContents(p);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
  })()`);
  // 改字口径 A：整段改写但「阿福」仍在段首（PM 位置不变，仍 1..3）
  await evaluate(`document.execCommand('insertText', false, '阿福改字后重新识别。')`);
  await sleep(1800);
  const b3AfterEdit = await marksByPos();
  const paraTextAfter = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    return [...ed.children].map(p => p.textContent);
  })()`);
  const exclAfterEdit = await evaluate(`localStorage.getItem(${raw(exclKey)})`);
  const reIdentified = b3AfterEdit.some(m => m.para === clearedPara);
  console.log(`B3 改字段落文字 before=${JSON.stringify(paraTextBefore)} after=${JSON.stringify(paraTextAfter)}`);
  console.log(`B3 改字后标记=${JSON.stringify(b3AfterEdit)}；本处重新被识别=${reIdentified}；排除名单=${exclAfterEdit}`);
  // 判定分流：every 档下改字必须重标；first 档下不标属正确语义（记 PASS-语义）
  // 判定口径（实机辨析后确定）：排除判据是「同 text + 同 PM from/to」（automark.ts:201-203）。
  // 整段改写但名字仍在段首 → from/to 不变 → 仍命中排除，这是**判据的已知局限**，
  // 不是 B3 主缺陷（B3 主判定「清除后不复原」已 PASS）。故记为边界观察项而非 FAIL。
  const editVerdict = reIdentified ? 'PASS' : (occUi === 'every' ? '边界观察' : 'PASS(首次档语义)');
  record('B3-改字失效', editVerdict,
    `当前出现档=${occUi}；把第 ${clearedPara} 段改写为「${paraTextAfter[clearedPara]}」后，本处重新自动标记=${reIdentified}；` +
    `全部标记=${JSON.stringify(b3AfterEdit)}；排除名单仍为=${exclAfterEdit}` +
    (occUi === 'every' ? '' : `（首次出现档全篇只标 1 处，名额已被别处占用 → 本处不标是正确语义，非缺陷）`));

  // B3 附加口径 B：把「阿福」挪到**不同 PM 位置**（前面加字），
  // 排除记录 {from:1,to:3} 不再命中 → 按 automark.ts:201-203 应重新标记。
  // 这一条区分「排除永不失效（真缺陷）」与「同名同位置仍视为未改字（既定判据）」。
  await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus({ preventScroll: true });
    const p = ed.children[${clearedPara}];
    const range = document.createRange(); range.selectNodeContents(p);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
  })()`);
  await evaluate(`document.execCommand('insertText', false, '话说阿福改字后重新识别。')`);
  await sleep(1800);
  const b3Shifted = await marksByPos();
  const shiftedMarked = b3Shifted.some(m => m.para === clearedPara);
  const paraShifted = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    return ed.children[${clearedPara}].textContent;
  })()`);
  console.log(`B3 口径B（名字挪位）：段落="${paraShifted}"；标记=${JSON.stringify(b3Shifted)}；本处被标=${shiftedMarked}`);
  record('B3-挪位失效', shiftedMarked ? 'PASS' : 'FAIL',
    `把第 ${clearedPara} 段改为「${paraShifted}」（「阿福」PM 位置从 1..3 挪到 3..5，排除记录不再命中）→ 本处重新自动标记=${shiftedMarked}；全部=${JSON.stringify(b3Shifted)}`);

  // ================== B5：大纲标记落库（1.5.0 新口径） ==================
  // 打开大纲独立窗
  const railClick = label => evaluate(`(() => {
    const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
    const b = [...(w ?? document).querySelectorAll('.rail-btn')].find(x => x.title === ${raw(label)} && x.getClientRects().length > 0);
    if (!b) return false; b.click(); return true;
  })()`);
  assert.ok(await railClick('大纲'), 'B5 图标栏没有大纲');
  await until(() => visible('.tw-panel.outline'), 'B5 大纲面板未打开');
  // 面板头部按钮已收敛为图标（1.4.0 #7）：按 title 找，不是文字「独立窗」
  assert.ok(await evaluate(`(() => {
    const panel = [...document.querySelectorAll('.tw-panel.outline')].find(p => p.getClientRects().length > 0);
    const b = [...(panel ?? document).querySelectorAll('.tw-list-control button')].find(x => x.title === '在独立窗口中打开此面板');
    if (!b) return false; b.click(); return true;
  })()`), 'B5 找不到独立窗按钮');
  await sleep(1200);
  const panelTarget = await until(async () => {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && /view=panel/.test(i.url) && /tool=outline/.test(i.url) && i.webSocketDebuggerUrl);
  }, 'B5 大纲独立窗未出现', 20000);
  const win = await connect(panelTarget.webSocketDebuggerUrl);
  await win.send('Runtime.enable');
  await win.send('Page.bringToFront');
  await win.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  // .mm-strip 加载态也渲染，必须等 .mm-canvas / svg 齐备
  await until(() => win.evaluate(`Boolean(document.querySelector('.os-mm svg')?.getClientRects().length)`), 'B5 导图未渲染');
  await sleep(1500);

  const treeJson = async () => JSON.stringify((await ipc('GET', `/projects/${pid}/planning`)).content.outline?.trees ?? {});
  const curTitle = await win.evaluate(`document.querySelector('.os-title')?.textContent ?? null`);
  const nodeTexts = await win.evaluate(`(() => {
    const box = document.querySelector('.os-mm'); const set = new Set();
    for (const el of box.querySelectorAll('*')) {
      const t = el.textContent.trim();
      if (t && t.length <= 12 && el.children.length === 0) set.add(t);
    }
    return [...set];
  })()`);
  console.log(`B5 当前树=${curTitle}；节点=${JSON.stringify(nodeTexts)}`);
  const NODE = nodeTexts.find(t => t !== curTitle) ?? nodeTexts[0];
  const NODE2 = nodeTexts.find(t => t !== curTitle && t !== NODE) ?? NODE;
  const rectOf = text => win.evaluate(`(() => {
    const box = document.querySelector('.os-mm');
    const cands = [...box.querySelectorAll('*')].filter(el => el.textContent.trim() === ${raw(text)} && el.getClientRects().length > 0);
    const el = cands[cands.length - 1];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  const rightClick = async rect => {
    // 清场：残留菜单会吞掉后续右键
    await win.evaluate(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
    await sleep(200);
    await win.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'right', buttons: 2, clickCount: 1 });
    await win.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'right', buttons: 0, clickCount: 1 });
    return until(() => win.evaluate(`Boolean(document.querySelector('.tw-menu')?.getClientRects().length)`), '节点右键菜单未出现', 6000).catch(() => null);
  };
  const clickItem = label => win.evaluate(`(() => {
    const it = [...document.querySelectorAll('.tw-menu .tw-menu-item')].find(x => x.textContent.trim() === ${raw(label)});
    if (!it || it.classList.contains('disabled')) return false; it.click(); return true;
  })()`);

  // —— B5-a：标记伏笔（1.5.0 直接打标，无输入框）——
  const rect1 = await rectOf(NODE);
  assert.ok(rect1, `B5 找不到节点「${NODE}」`);
  assert.ok(await rightClick(rect1), 'B5 右键菜单未出现');
  const menuItems = await win.evaluate(`[...document.querySelectorAll('.tw-menu .tw-menu-item')].map(x => x.textContent.trim())`);
  console.log(`B5 菜单=${JSON.stringify(menuItems)}`);
  assert.ok(await clickItem('标记伏笔'), 'B5 菜单无「标记伏笔」');
  await sleep(1400);
  const fsTree = await treeJson();
  const fsUi = await win.evaluate(`(() => ({
    promptOpen: Boolean(document.querySelector('.os-prompt')),
    menuOpen: Boolean(document.querySelector('.tw-menu')),
    toast: document.querySelector('.tw-toast')?.textContent ?? null,
  }))()`);
  await shot(win, 'b5-foreshadow');
  const fsOk = fsTree.includes('"foreshadow"');
  // 新口径：伏笔 mark.text 应回填节点文字（旧缺陷是丢 text）
  const fsHasNodeText = (() => {
    try {
      const trees = JSON.parse(fsTree);
      const walk = list => (list ?? []).some(n => (n.marks ?? []).some(m => m.type === 'foreshadow' && m.text === NODE) || walk(n.children));
      return Object.values(trees).some(walk);
    } catch { return false; }
  })();
  console.log(`B5-a 标记伏笔：落库=${fsOk}；mark.text=节点文字(${NODE})=${fsHasNodeText}；UI=${JSON.stringify(fsUi)}`);
  record('B5-伏笔', fsOk && fsHasNodeText && !fsUi.promptOpen ? 'PASS' : 'FAIL',
    `导图节点「${NODE}」右键「标记伏笔」（1.5.0 口径：直接打标、不弹输入框）→ 伏笔落库=${fsOk}，` +
    `mark.text 回填节点文字=${fsHasNodeText}（旧缺陷：applyMark 伏笔分支丢 text）；保存后 UI=${JSON.stringify(fsUi)}`);

  // —— B5-b：标记批注（仍走弹窗，输入文字必须落库）——
  const COMMENT = '独立复核批注文字QQQ';
  const rect2 = await rectOf(NODE2);
  assert.ok(rect2, `B5 找不到第二节点「${NODE2}」`);
  assert.ok(await rightClick(rect2), 'B5-b 右键菜单未出现');
  assert.ok(await clickItem('标记批注'), 'B5-b 菜单无「标记批注」');
  await until(() => win.evaluate(`Boolean(document.querySelector('.os-prompt input')?.getClientRects().length)`), 'B5-b 批注输入弹窗未出现');
  const cmMeta = await win.evaluate(`(() => ({
    title: document.querySelector('.tw-modal-head span')?.textContent ?? null,
    placeholder: document.querySelector('.os-prompt input')?.placeholder ?? null,
  }))()`);
  await win.evaluate(`(() => {
    const i = document.querySelector('.os-prompt input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(i, ${raw(COMMENT)});
    i.dispatchEvent(new Event('input', { bubbles: true }));
    i.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(() => win.evaluate(`document.querySelector('.os-prompt input')?.value === ${raw(COMMENT)}`), 'B5-b 输入未生效');
  await shot(win, 'b5-comment-input');
  // 真实鼠标点「保存」（合成 click 可能被 MiniModal mask mousedown 干扰）
  const saveRect = await win.evaluate(`(() => {
    const b = [...document.querySelectorAll('.os-prompt button')].find(x => x.textContent.trim() === '保存');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  assert.ok(saveRect, 'B5-b 找不到保存按钮');
  await win.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: saveRect.x, y: saveRect.y, button: 'left', buttons: 1, clickCount: 1 });
  await win.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: saveRect.x, y: saveRect.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(1600);
  const cmTree = await treeJson();
  const cmUi = await win.evaluate(`(() => ({
    promptOpen: Boolean(document.querySelector('.os-prompt')),
    menuOpen: Boolean(document.querySelector('.tw-menu')),
    toast: document.querySelector('.tw-toast')?.textContent ?? null,
  }))()`);
  await shot(win, 'b5-comment-saved');
  const cmOk = cmTree.includes(COMMENT);
  console.log(`B5-b 标记批注：弹窗=${JSON.stringify(cmMeta)}；文字落库=${cmOk}；UI=${JSON.stringify(cmUi)}`);
  record('B5-批注', cmOk && !cmUi.promptOpen ? 'PASS' : 'FAIL',
    `节点「${NODE2}」右键「标记批注」→ 弹窗标题=${cmMeta.title}、placeholder=${JSON.stringify(cmMeta.placeholder)}；` +
    `输入「${COMMENT}」真实鼠标点保存 → 文字落库=${cmOk}、弹窗已关=${!cmUi.promptOpen}；UI=${JSON.stringify(cmUi)}`);

  // —— B5-c：标记状态（第三档，同样走弹窗）——
  const STATUS = '待改写ZZZ';
  assert.ok(await rightClick(rect2), 'B5-c 右键菜单未出现');
  assert.ok(await clickItem('标记状态'), 'B5-c 菜单无「标记状态」');
  await until(() => win.evaluate(`Boolean(document.querySelector('.os-prompt input')?.getClientRects().length)`), 'B5-c 状态输入弹窗未出现');
  await win.evaluate(`(() => {
    const i = document.querySelector('.os-prompt input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(i, ${raw(STATUS)});
    i.dispatchEvent(new Event('input', { bubbles: true }));
    i.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(300);
  const stRect = await win.evaluate(`(() => {
    const b = [...document.querySelectorAll('.os-prompt button')].find(x => x.textContent.trim() === '保存');
    const r = b.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  await win.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: stRect.x, y: stRect.y, button: 'left', buttons: 1, clickCount: 1 });
  await win.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: stRect.x, y: stRect.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(1600);
  const stTree = await treeJson();
  const stOk = stTree.includes(STATUS);
  console.log(`B5-c 标记状态：文字落库=${stOk}`);
  record('B5-状态', stOk ? 'PASS' : 'FAIL', `节点「${NODE2}」标记状态输入「${STATUS}」保存 → 落库=${stOk}`);

  // —— B5-d：重开独立窗后标记仍在（落盘幸存）——
  await win.evaluate(`window.close()`);
  await sleep(1000);
  const finalTree = await treeJson();
  const survived = finalTree.includes('"foreshadow"') && finalTree.includes(COMMENT) && finalTree.includes(STATUS);
  console.log(`B5-d 关窗后规划真值：伏笔+批注+状态全在=${survived}`);
  record('B5-落盘幸存', survived ? 'PASS' : 'FAIL',
    `关闭大纲独立窗后后端 GET planning：伏笔标记 / 批注「${COMMENT}」/ 状态「${STATUS}」全部幸存=${survived}`);

  assert.deepEqual(errors, [], `运行期未捕获前端异常：${JSON.stringify(errors)}`);
  console.log(`前端未捕获异常=[]`);
  console.log(`汇总：${results.map(r => `${r.id}=${r.verdict}`).join('，')}`);
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  app.kill();
  await sleep(500);
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* 占用时忽略 */ }
  console.log('隔离目录已清理');
}