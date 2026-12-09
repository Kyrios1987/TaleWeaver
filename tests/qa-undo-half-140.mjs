// QA 独立取证（qa-140，1.4.0 #5）：同章「伏笔回收」后按一次 Ctrl+Z，
// 是否留下**半截配对**（填坑处 recovery=true 还在、埋坑处已回到未回收），
// 以及这个半截态会不会被写进磁盘工作稿（关标签 flushSave / 切章）。
//
// 与 qa-independent-edge-140.mjs 的 B 段互补：那边连撤 4 次看终态，
// 这里**只撤 1 次就停手**，模拟真实用户「回收错了，撤销一下」的动作，
// 然后依次验证：
//   U1 撤销 1 次后的 DOM 配对状态（半截？）
//   U2 等 1.5s（超过 400ms 防抖）后查后端工作稿 + generation
//   U3 关标签（走 flushSave）后查后端工作稿
//   U4 重开作品，看半截态是否幸存（用户下次打开看到的就是它）
//   U5 对照组：不撤销直接关标签 → 配对应完整（证明探针本身没造半截）
//
// 双隔离铁律：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER。
// 用法：node tests/qa-undo-half-140.mjs [exe]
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
const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-undo-'));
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
    const file = join(artifactsDir, `undo-half-140-${name}.png`);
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
  const key = async (k, code, vk, modifiers = 0) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
  };
  const ctrlZ = () => key('z', 'KeyZ', 90, 2);

  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.onboarding, .bookshelf'))`), '应用未就绪');
  if (await visible('.onboarding')) {
    await evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
  }
  await waitVisible('.bookshelf');

  // 两个隔离项目：实验组（撤销 1 次）/ 对照组（不撤销）
  const mkProject = async title => {
    const p = await ipc('POST', '/projects', { type: 'novel', title });
    const det = await ipc('GET', `/projects/${p.id}`);
    const doc = det.documents[0].id;
    const fid = randomUUID();
    const gen = (await ipc('GET', `/projects/${p.id}/documents/${doc}`)).generation;
    await ipc('PUT', `/projects/${p.id}/documents/${doc}/work`, {
      generation: gen, operationId: randomUUID(),
      document: { schema_version: 1, document_id: doc, nodes: [
        { id: 'p0', type: 'paragraph', content: [
          { text: '他摸了摸怀里的' },
          { text: '祖传玉佩', marks: [{ type: 'foreshadow', attrs: { id: fid, resolved: false, recovery: false, recoveredDoc: '', recoveredText: '' } }] },
          { text: '，没有说话。' },
        ] },
        { id: 'p1', type: 'paragraph', content: [{ text: '多年以后，玉佩终于交还到了主人手里。' }] },
      ] },
    });
    return { pid: p.id, doc, fid, title };
  };
  const exp = await mkProject('撤销半截实验');
  const ctl = await mkProject('撤销半截对照');
  const SRC = '祖传玉佩';
  const FILL = '玉佩终于交还到了主人手里';

  await send('Page.reload');
  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.bookshelf, .tab-home'))`), '重载未就绪');
  if (await visible('.tab-home')) await evaluate(`document.querySelector('.tab-home').click()`);
  await waitVisible('.bookshelf');

  const openProject = async title => {
    await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes(${raw(title)}))`), `书架未列出 ${title}`);
    await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${raw(title)})).click()`);
    await waitVisible('.editor-content .ProseMirror');
    await until(async () => {
      const cur = await fsMarks();
      return cur && cur.text.includes(FILL) ? cur : null;
    }, `${title} 正文未加载`);
    await sleep(900);
  };
  const rightClickSelection = async needle => {
    const diag = await evaluate(`(() => {
      const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
      if (!ed) return { ok: false, why: 'no-editor' };
      ed.focus({ preventScroll: true });
      const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
      const nodes = []; let full = '', n;
      while ((n = walker.nextNode())) { nodes.push({ node: n, start: full.length }); full += n.textContent; }
      const at = full.indexOf(${raw(needle)});
      if (at < 0) return { ok: false, why: 'needle-not-found' };
      const locate = off => { for (let i = nodes.length - 1; i >= 0; i--) if (off >= nodes[i].start) return { node: nodes[i].node, offset: off - nodes[i].start }; return null; };
      const s0 = locate(at), e0 = locate(at + ${raw(needle)}.length);
      const range = document.createRange();
      range.setStart(s0.node, s0.offset); range.setEnd(e0.node, e0.offset);
      const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
      if (!sel.toString() || sel.isCollapsed) return { ok: false, why: 'empty-selection' };
      const r2 = range.getBoundingClientRect();
      (s0.node.parentElement ?? ed).dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, button: 2, buttons: 2,
        clientX: Math.round(r2.x + r2.width / 2), clientY: Math.round(r2.y + r2.height / 2),
      }));
      return { ok: true, domText: sel.toString() };
    })()`);
    assert.ok(diag?.ok, `造选区失败：${JSON.stringify(diag)}`);
    await until(() => visible('.em-menu'), '右键菜单未出现');
  };
  const recover = async () => {
    assert.ok(await evaluate(`(() => {
      const b = [...document.querySelectorAll('.em-menu .em-item')].find(x => x.textContent.includes('伏笔回收'));
      if (!b || b.disabled) return false; b.click(); return true;
    })()`), '「伏笔回收」不可用');
    await until(() => visible('.tw-fspick'), '回收弹窗未打开');
    // 直接点列表项确认（只有一条待回收）
    await until(() => evaluate(`(() => {
      const it = document.querySelector('.tw-fspick .tw-fspick-item');
      if (!it) return false; it.click(); return true;
    })()`), '弹窗列表项不可点');
    await until(async () => !(await visible('.tw-fspick')), '弹窗未关闭');
  };
  const pairState = (items, fid) => {
    const rec = items.find(x => x.id === fid && x.recovery);
    const src = items.find(x => x.id === fid && !x.recovery);
    if (!src) return { state: 'src-missing', rec, src };
    if (rec && src.resolved && rec.text === FILL && src.recoveredText === FILL) return { state: 'paired', rec, src };
    if (!rec && !src.resolved) return { state: 'reverted', rec, src };
    if (rec && !src.resolved) return { state: 'HALF(填坑在/埋坑未回收)', rec, src };
    if (!rec && src.resolved) return { state: 'HALF(埋坑已回收/填坑没了)', rec, src };
    return { state: 'other', rec, src };
  };
  const diskState = async proj => {
    const w = await ipc('GET', `/projects/${proj.pid}/documents/${proj.doc}`);
    const runs = (w.document.nodes ?? []).flatMap(n => (Array.isArray(n.content) ? n.content : []));
    const items = runs.flatMap(r => (r.marks ?? []).filter(m => m.type === 'foreshadow' && m.attrs?.id === proj.fid)
      .map(m => ({ text: r.text, recovery: m.attrs.recovery === true, resolved: m.attrs.resolved === true, recoveredText: m.attrs.recoveredText ?? '' })));
    // 注意：编辑器加载后会把节点 id 规整成 n1/n2…（种子 p0/p1 被重写），
    // 所以磁盘态一律按 mark 的配对 id 判定，不按节点 id。
    // pairState 内部按 id 再筛一次，磁盘 items 这里补上 id 字段。
    const withId = items.map(x => ({ ...x, id: proj.fid }));
    return { generation: w.generation, ...pairState(withId, proj.fid), items };
  };
  const closeTab = async () => {
    await evaluate(`document.querySelector('.tab-item.active .tab-close')?.click()`);
    await sleep(1500);
    await until(() => visible('.bookshelf'), '关标签后未回书架');
  };

  // ===== 对照组：回收后不撤销，直接关标签 =====
  await openProject(ctl.title);
  await rightClickSelection(FILL);
  await recover();
  const ctlDom = await until(async () => {
    const cur = await fsMarks();
    const st = pairState(cur.items, ctl.fid);
    return st.state === 'paired' ? st : null;
  }, '对照组回收后未配对', 6000);
  console.log(`对照组 回收后 DOM=${ctlDom.state}`);
  await closeTab();
  const ctlDisk = await diskState(ctl);
  const ctlRaw = await ipc('GET', `/projects/${ctl.pid}/documents/${ctl.doc}`);
  console.log(`对照组 关标签后磁盘：generation=${ctlDisk.generation}；state=${ctlDisk.state}`);
  if (ctlDisk.state !== 'paired') console.log(`对照组磁盘原文：${JSON.stringify(ctlRaw.document).slice(0, 900)}`);
  assert.equal(ctlDisk.state, 'paired', '对照组失败：探针本身没能造出完整配对，实验组结论不可信');

  // ===== 实验组：回收后只撤销 1 次 =====
  await openProject(exp.title);
  const beforeText = (await fsMarks()).text;
  await rightClickSelection(FILL);
  await recover();
  await until(async () => {
    const cur = await fsMarks();
    return pairState(cur.items, exp.fid).state === 'paired' ? cur : null;
  }, '实验组回收后未配对', 6000);
  const genPaired = (await diskState(exp)).generation;
  console.log(`实验组 回收后已落盘：generation=${genPaired}`);
  await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus({ preventScroll: true });
  })()`);
  await ctrlZ();
  await sleep(700);
  const u1 = pairState((await fsMarks()).items, exp.fid);
  const u1Text = (await fsMarks()).text;
  console.log(`U1 撤销 1 次后 DOM：state=${u1.state}；正文改动=${u1Text !== beforeText}；rec=${JSON.stringify(u1.rec ?? null)}；src=${JSON.stringify(u1.src ?? null)}`);
  await screenshot('u1-after-single-undo');
  // U2 等过 400ms 防抖后查库
  await sleep(1600);
  const u2 = await diskState(exp);
  console.log(`U2 撤销后 1.6s 磁盘：generation=${u2.generation}（回收后为 ${genPaired}）；state=${u2.state}`);
  // U3 关标签（flushSave）
  await closeTab();
  const u3 = await diskState(exp);
  console.log(`U3 关标签后磁盘：generation=${u3.generation}；state=${u3.state}；items=${JSON.stringify(u3.items)}`);
  await screenshot('u3-after-close');
  // U4 重开
  await openProject(exp.title);
  const u4 = pairState((await fsMarks()).items, exp.fid);
  console.log(`U4 重开后 DOM：state=${u4.state}；rec=${JSON.stringify(u4.rec ?? null)}；src=${JSON.stringify(u4.src ?? null)}`);
  await screenshot('u4-after-reopen');
  console.log(`前端未捕获异常=${JSON.stringify(errors.slice(0, 3))}`);
  const bad = [u1.state, u2.state, u3.state, u4.state].some(s => s.startsWith('HALF') || s === 'src-missing' || s === 'other');
  console.log(`结论：${bad ? '【缺陷】同章回收后撤销 1 次留下半截配对' : '通过——撤销 1 次后配对完整或整体回退'}` +
    `；DOM=${u1.state} / 防抖后磁盘=${u2.state} / 关标签后磁盘=${u3.state} / 重开=${u4.state}`);
} finally {
  for (const c of sockets) { try { c.ws.close(); } catch { /* ignore */ } }
  try { app.kill(); } catch { /* ignore */ }
  await sleep(600);
  try { rmSync(temporary, { recursive: true, force: true }); console.log('隔离目录已清理'); } catch { console.log('隔离目录清理失败（可忽略）'); }
}