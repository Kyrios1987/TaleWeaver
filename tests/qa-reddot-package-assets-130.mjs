// QA 1.3.0 独立端到端补充（任务 #3 回归项 5f 第三子项 + .twbook 带 assets 实机往返）：
//   f-3. 红点误杀防线：打字 → 手动改回与底稿完全一致 → 自动保存必须照常落盘
//        （scheduleSave「已脏不比对」），圆点转绿、generation 推进（SQLite 直查）。
//   f-4. 打字后 <400ms 快速切章 → 切回不打字：无空推 PUT（IPC 日志）+ 圆点 saved。
//   p-1. .twbook 带 assets 实机往返：动漫作品 importAsset → 导出 .twbook（zip 内含
//        assets/{uuid}.png 且 backup.json 有 assets 清单）→ 导入新库 → readAsset
//        dataUrl 字节与原图一致（分镜图不丢）。
//   p-2. 经真实「删除历史版本」UI（rev-del × → 确认删除弹窗）删版本：GC 生效
//        （独占对象文件消失），当前工作稿不受影响。
//
// 双隔离铁律。用法：node tests/qa-reddot-package-assets-130.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync, inflateRawSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';

function crc32(buf) {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function tinyPng(width = 8, height = 6) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x++) { row[1 + x * 3] = 30; row[2 + x * 3] = 144; row[3 + x * 3] = 255; }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(Buffer.concat(rows))), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
function unzipEntries(bytes) {
  const entries = new Map();
  let i = 0;
  while (i + 30 <= bytes.length && bytes.readUInt32LE(i) === 0x04034b50) {
    const method = bytes.readUInt16LE(i + 8), comp = bytes.readUInt32LE(i + 18);
    const n = bytes.readUInt16LE(i + 26), e = bytes.readUInt16LE(i + 28);
    const name = bytes.subarray(i + 30, i + 30 + n).toString('utf8');
    const start = i + 30 + n + e;
    const raw = bytes.subarray(start, start + comp);
    entries.set(name, method === 0 ? Buffer.from(raw) : inflateRawSync(raw));
    i = start + comp;
  }
  return entries;
}

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa130-e2e-'));
const pngPath = join(temporary, 'cover.png');
writeFileSync(pngPath, tinyPng());

const probe = createServer();
await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
const port = probe.address().port;
await new Promise(res => probe.close(res));
const app = spawn(resolve('src-tauri/target/release/taleweaver.exe'), [], {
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
    if (app.exitCode !== null) throw new Error(`应用退出 ${app.exitCode}`);
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl);
  }, '连不上窗口', 25000);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { socket.addEventListener('open', res, { once: true }); socket.addEventListener('error', rej, { once: true }); });
  let seq = 0; const pending = new Map(); const uncaught = [];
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
  const ipc = (method, path, body = null) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${raw(method)}, path: ${raw(path)}, body: ${JSON.stringify(body)} })`);
  const el = s => `document.querySelector(${raw(s)})`;
  const text = s => evaluate(`${el(s)}?.textContent ?? ''`);
  const visible = s => evaluate(`Boolean(${el(s)}?.getClientRects().length)`);
  const buttonText = async (c, l) => assert.equal(await evaluate(`(() => { const b = [...document.querySelectorAll(${raw(`${c} button`)})].find(x => x.textContent.trim() === ${raw(l)} && x.getClientRects().length); if (!b) return false; b.click(); return true; })()`), true, `找不到 ${l}`);
  const reactFill = (s, v) => evaluate(`(() => { const i = ${el(s)}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${raw(v)}); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const modalButton = (h, l) => evaluate(`(() => { const m = [...document.querySelectorAll('.modal-mask .modal')].find(x => x.querySelector('h2')?.textContent.trim() === ${raw(h)}); const b = m && [...m.querySelectorAll('button')].find(x => x.textContent.trim() === ${raw(l)}); if (!b) return false; b.click(); return true; })()`);
  const docRow = l => evaluate(`(() => { const r = [...document.querySelectorAll('.tree-doc')].find(x => x.querySelector('.tree-doc-name')?.textContent === ${raw(l)}); if (!r) return false; r.click(); return true; })()`);
  const activeDocName = () => text('.tree-doc.active .tree-doc-name');
  const waitChapter = n => until(async () => (await activeDocName()) === n && await visible('.editor-content .ProseMirror'), `未切到 ${n}`);
  const editorText = () => text('.editor-content .ProseMirror');
  const waitEditorText = e => until(async () => (await editorText()).includes(e), `缺 ${e}`);
  const waitSaved = () => until(() => evaluate("Boolean(document.querySelector('.tab-item.active .tab-dot.saved'))"), '未落盘');
  // 点击末段右下角 + DOM 选区双保险（同 qa-switch-boundary-123：仅设 DOM 选区
  // 在切章重挂载后可能不被 PM 状态采纳，字会插到段首）
  const clickEditorEnd = () => evaluate(`(() => { const body = document.querySelector('.editor-content .ProseMirror');
    const last = body.lastElementChild ?? body; const rect = last.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, clientX: rect.right - 2, clientY: rect.bottom - 4 };
    last.dispatchEvent(new MouseEvent('mousedown', o));
    last.dispatchEvent(new MouseEvent('mouseup', o));
    last.dispatchEvent(new MouseEvent('click', o)); })()`);
  const focusEnd = async () => { await clickEditorEnd(); await evaluate(`(() => { const b = document.querySelector('.editor-content .ProseMirror'); b.focus();
    const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT); let t = null; while (w.nextNode()) t = w.currentNode;
    const r = document.createRange(); if (t) { r.setStart(t, t.length); r.collapse(true); } else { r.selectNodeContents(b); r.collapse(false); }
    getSelection().removeAllRanges(); getSelection().addRange(r); })()`); };
  const type = async v => { if (!(await evaluate(`document.execCommand('insertText', false, ${raw(v)})`))) await send('Input.insertText', { text: v }); };
  await send('Runtime.enable');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });

  // IPC 日志：走 fetch 层（client.ts request → ipc:// fetch），不包 invoke——
  // WebView2 会周期性重建 window 使 invoke 钩子失效漏记（实测 SQLite 已落盘
  // 但钩子日志为空）。fetch 钩子带 5ms 自愈守护（同 qa-switch-boundary-123 手法）。
  await until(() => evaluate(`document.readyState === 'complete' && Boolean(window.__TAURI_INTERNALS__)`), 'Tauri internals 未就绪', 25000);
  await evaluate(`(() => {
    if (window.__eGuard) return true;
    const heal = () => { if (!Array.isArray(window.__eLog)) window.__eLog = []; };
    const wrap = () => {
      if (window.__eWrapped) return;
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
          } catch {}
          (window.__eLog = window.__eLog || []).push(rec);
          const resp = await orig(input, init);
          rec.status = resp.status; rec.ok = resp.ok;
          return resp;
        }
        return orig(input, init);
      };
      window.__eWrapped = true;
    };
    heal(); wrap();
    window.__eGuard = setInterval(() => { try { heal(); wrap(); } catch {} }, 5);
    return true;
  })()`);
  await until(() => evaluate('Array.isArray(window.__eLog) && Boolean(window.__eGuard)'), 'IPC 钩子未存活');
  const mark = async label => evaluate(`window.__eLog.push({ mark: ${raw(label)} }); true`);
  const since = async label => evaluate(`(() => { const l = window.__eLog; const i = l.map(r => r.mark).lastIndexOf(${raw(label)}); return l.slice(i + 1); })()`);
  const putsSince = async label => (await since(label)).filter(r => r.method === 'PUT' && /\/work$/.test(r.path ?? ''));

  // —— 小说作品：f-3 / f-4 / p-2 ——
  await until(() => visible('.onboarding'), '引导未出现');
  await buttonText('.onboarding-actions', '开始创作');
  await until(() => visible('.bookshelf'), '书架未出现');
  await buttonText('.shelf-header-ops', '＋ 新建作品');
  await until(() => visible('.modal-mask'), '新建弹窗未开');
  await reactFill('.modal-form label:first-child input', '红点包验收');
  assert.equal(await modalButton('新建作品', '创建'), true);
  await waitChapter('第一章');
  await focusEnd(); await type('底稿甲乙丙');
  await waitEditorText('底稿甲乙丙'); await waitSaved();
  const list = await ipc('GET', '/projects');
  const pid = list.find(p => p.title === '红点包验收').id;
  const details = await ipc('GET', `/projects/${pid}`);
  const ch1 = details.documents[0].id;
  const dbPath = join(temporary, 'projects', pid, 'database', 'project.db');
  const genOf = d => { const db = new DatabaseSync(dbPath, { readOnly: true }); try { return db.prepare('SELECT generation FROM autosave_state WHERE document_id = ?').get(d).generation; } finally { db.close(); } };

  // f-3：打字 → 改回原文 → 照常保存（已脏不比对）
  await mark('f3');
  await focusEnd(); await type('临时');
  await waitEditorText('底稿甲乙丙临时');
  assert.equal(await evaluate("Boolean(document.querySelector('.tab-item.active .tab-dot.dirty'))"), true, 'f-3：打字后应红');
  // 退格 2 字改回原文（在防抖窗口内完成，dirtyRef 已置位）
  await evaluate(`(() => { const b = document.querySelector('.editor-content .ProseMirror'); b.focus(); document.execCommand('delete'); document.execCommand('delete'); })()`);
  await until(async () => (await editorText()) === '底稿甲乙丙', 'f-3：未改回原文');
  await waitSaved();
  const f3Puts = await putsSince('f3');
  assert.ok(f3Puts.length >= 1, 'f-3：改回原文后应照常发出保存 PUT（「已脏不比对」失效会漏保存）');
  assert.ok(genOf(ch1) >= 2, `f-3：generation 应推进，实际 ${genOf(ch1)}`);
  const work = await ipc('GET', `/projects/${pid}/documents/${ch1}`);
  assert.ok(JSON.stringify(work.document).includes('底稿甲乙丙') && !JSON.stringify(work.document).includes('临时'), 'f-3：库中应为改回后的原文');
  console.log('通过：f-3 打字后改回原文照常保存落盘（无「与底稿一致」误杀），generation 推进');

  // f-4：快速切章往返不打字 → 无空推
  await buttonText('.tree-actions', '新建章');
  await waitChapter('第二章');
  await focusEnd(); await type('乙章内容');
  await waitEditorText('乙章内容'); await waitSaved();
  assert.equal(await docRow('第一章'), true);
  await waitChapter('第一章'); await waitEditorText('底稿甲乙丙'); await waitSaved();
  await mark('f4');
  await focusEnd(); await type('快切');
  await waitEditorText('底稿甲乙丙快切');
  assert.equal(await docRow('第二章'), true); // <400ms 切走 → 补落盘
  await waitChapter('第二章');
  assert.equal(await docRow('第一章'), true); // 立即切回
  await waitChapter('第一章');
  await waitEditorText('底稿甲乙丙快切');
  await waitSaved();
  await sleep(800); // 覆盖防抖窗口：初始化 onUpdate 若空推早该发生
  const f4Puts = await putsSince('f4');
  assert.equal(f4Puts.length, 1, `f-4：快速往返应恰一笔补落盘、切回零空推，实际 ${JSON.stringify(f4Puts.map(p => p.path))}`);
  console.log('通过：f-4 打字→快速切章→切回不打字：恰一笔补落盘、无空推、圆点 saved');

  // p-2：定稿两版（中间改字）→ 真实 UI 删第一版 → GC（清回执后）文件消失
  await evaluate(`[...document.querySelectorAll('button.tb')].find(b => b.title.startsWith('定稿')).click()`);
  await until(() => evaluate("[...document.querySelectorAll('.modal h2')].some(h => h.textContent.trim() === '定稿')"), '定稿弹窗未开');
  await reactFill('.modal-mask .modal label input', '第一版');
  assert.equal(await modalButton('定稿', '定稿'), true);
  await sleep(400);
  await focusEnd(); await type('二稿');
  await waitEditorText('底稿甲乙丙快切二稿'); await waitSaved();
  await evaluate(`[...document.querySelectorAll('button.tb')].find(b => b.title.startsWith('定稿')).click()`);
  await until(() => evaluate("[...document.querySelectorAll('.modal h2')].some(h => h.textContent.trim() === '定稿')"), '定稿弹窗未开2');
  await reactFill('.modal-mask .modal label input', '第二版');
  assert.equal(await modalButton('定稿', '定稿'), true);
  await sleep(400);
  const history = await ipc('GET', `/projects/${pid}/documents/${ch1}/revisions`);
  const rev1 = history.find(r => r.label === '第一版');
  const hash1 = (() => { const db = new DatabaseSync(dbPath, { readOnly: true }); try { return db.prepare('SELECT object_hash FROM revisions WHERE id = ?').get(rev1.id).object_hash; } finally { db.close(); } })();
  const objPath = join(temporary, 'projects', pid, 'history', 'objects', `${hash1}.json`);
  assert.ok(existsSync(objPath), 'p-2 前置：第一版对象文件应存在');
  // save 回执永不删口径：清掉指向该 hash 的回执构造独占（与工程师单测同口径）
  { const db = new DatabaseSync(dbPath); db.prepare('DELETE FROM operation_receipts WHERE object_hash = ?').run(hash1); db.close(); }
  // 真实 UI：版本面板 → 第一版行 × → 确认删除
  await evaluate(`[...document.querySelectorAll('.rail-btn')].find(b => b.title === '版本').click()`);
  await until(() => evaluate("[...document.querySelectorAll('.rev-item')].some(x => x.textContent.includes('第一版'))"), '版本面板未列出第一版');
  await evaluate(`(() => { const row = [...document.querySelectorAll('.rev-row')].find(r => r.textContent.includes('第一版')); row.querySelector('.rev-del').click(); })()`);
  await until(() => evaluate("[...document.querySelectorAll('.modal h2')].some(h => h.textContent.trim() === '删除历史版本')"), '删除确认弹窗未开');
  assert.equal(await modalButton('删除历史版本', '确认删除'), true);
  await until(async () => !(await evaluate("[...document.querySelectorAll('.rev-item')].some(x => x.textContent.includes('第一版') && x.textContent.includes('定稿'))")), 'p-2：第一版未从列表消失');
  assert.ok(!existsSync(objPath), 'p-2：UI 删版本后独占对象文件应被 GC 删除');
  assert.ok(!(await ipc('GET', `/projects/${pid}/documents/${ch1}/revisions`)).some(r => r.id === rev1.id), 'p-2：版本行应删');
  const workAfter = await ipc('GET', `/projects/${pid}/documents/${ch1}`);
  assert.ok(JSON.stringify(workAfter.document).includes('二稿'), 'p-2：当前工作稿不受影响');
  console.log('通过：p-2 真实 UI 删历史版本触发 GC（对象文件删除、工作稿无损）');

  // —— 动漫作品：p-1 .twbook 带 assets 实机往返 ——
  const anime = await ipc('POST', '/projects', { type: 'animation', title: '包图验收' });
  const aid = anime.id;
  const aDetails = await ipc('GET', `/projects/${aid}`);
  const cut = aDetails.documents[0].id;
  const asset = (await ipc('POST', `/projects/${aid}/assets`, { path: pngPath })).asset;
  const gen0 = (await ipc('GET', `/projects/${aid}/documents/${cut}`)).generation;
  await ipc('PUT', `/projects/${aid}/documents/${cut}/work`, {
    generation: gen0, operationId: randomUUID(),
    document: { schema_version: 1, document_id: cut, nodes: [
      { id: 'picture', type: 'storyboard_picture', attrs: { asset }, content: [] },
      { id: 'c1', type: 'paragraph', content: [{ text: '带图往返镜头' }] },
      { id: 'duration', type: 'storyboard_duration', attrs: { in: '00:02', out: '00:06' }, content: [] },
    ] },
  });
  const bookPath = join(temporary, 'with-assets.twbook');
  await ipc('POST', `/projects/${aid}/package`, { path: bookPath });
  const entries = unzipEntries(readFileSync(bookPath));
  assert.ok(entries.has(`assets/${asset}`), '.twbook 应含 assets/{uuid}.png');
  assert.deepEqual(entries.get(`assets/${asset}`), readFileSync(pngPath), '包内图字节一致');
  const index = JSON.parse(entries.get('backup.json').toString('utf8'));
  assert.ok(index.assets && index.assets[asset], 'backup.json 应有 assets 哈希清单');
  const restored = await ipc('POST', '/projects/package/restore', { path: bookPath });
  const dataUrl = (await ipc('GET', `/projects/${restored.id}/assets/${asset}`)).dataUrl;
  const b64 = dataUrl.split(',')[1];
  assert.deepEqual(Buffer.from(b64, 'base64'), readFileSync(pngPath), '导入新库后 readAsset 图字节应与原图一致');
  const rWork = await ipc('GET', `/projects/${restored.id}/documents/${cut}`);
  assert.ok(JSON.stringify(rWork.document).includes(asset), '导入后正文仍引用该图');
  console.log('通过：p-1 .twbook 带 assets 实机往返（包内清单+字节、导入后 readAsset 一致）');

  assert.equal(uncaught.length, 0, `全程未捕获异常：${JSON.stringify(uncaught)}`);
  console.log('QA 1.3.0 红点误杀/空推 + UI 删版本 GC + 包带图 独立端到端全部通过');
  success = true;
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
  await sleep(600);
  const isolated = relative(resolve(tmpdir()), resolve(temporary));
  if (success && /^taleweaver-qa130-e2e-[^\\/]+$/.test(isolated)) {
    try { rmSync(temporary, { recursive: true, force: true }); } catch { /* WebView 占用 */ }
    console.log('隔离目录已清理');
  } else console.error('保留隔离目录供检查:', temporary);
}
process.exit(success ? 0 : 1);