// QA 1.3.0 分镜导出独立实物核验（任务 #3 回归项 5d 补工程师脚本未覆盖面）：
//   1. webp 分镜图 → docx 应转码 PNG 嵌入（word/media/*.png，无 .webp；Content_Types 无 webp）
//   2. gif 分镜图 → docx 嵌原始字节（image/gif），pdf 也能解码绘制
//   3. 单章粒度导出 md → {书名-章名}.md + 并列 {书名-章名}.assets/（方案 A 单章形态）
//   4. 产物独立解析：docx 解 zip、pdf 查 Image XObject + 解压内容流 Do 指令、md 逐字节比对
//
// 与 qa-storyboard-export.mjs（整本四格式 + zip）互补；本脚本聚焦格式转码与单章形态。
// 双隔离铁律。用法：node tests/qa-storyboard-formats-130.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { inflateRawSync, inflateSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';

function unzipEntries(bytes) {
  const entries = new Map();
  let i = 0;
  while (i + 30 <= bytes.length && bytes.readUInt32LE(i) === 0x04034b50) {
    const method = bytes.readUInt16LE(i + 8);
    const compSize = bytes.readUInt32LE(i + 18);
    const nameLen = bytes.readUInt16LE(i + 26);
    const extraLen = bytes.readUInt16LE(i + 28);
    const name = bytes.subarray(i + 30, i + 30 + nameLen).toString('utf8');
    const start = i + 30 + nameLen + extraLen;
    const raw = bytes.subarray(start, start + compSize);
    entries.set(name, method === 0 ? Buffer.from(raw) : inflateRawSync(raw));
    i = start + compSize;
  }
  assert.ok(entries.size > 0, 'zip 至少一个条目');
  return entries;
}

// 真实编码器产物（Pillow 生成的 8×6 纯色图，base64 内嵌保证脚本自包含可重跑）：
// 手工构 VP8L/LZW 位流不可靠（image crate 解码失败会走「缺图占位」分支造成误判），
// 必须用真实 webp/gif 字节验证转码路径。
const REAL_WEBP = Buffer.from('UklGRiIAAABXRUJQVlA4TBYAAAAvB0ABAAdQniJXq/8BgCD8b5uI6H8I', 'base64'); // 8×6 (200,60,90) 无损
const REAL_GIF = Buffer.from('R0lGODdhCAAGAIEAADx4yAAAAAAAAAAAACwAAAAACAAGAAAIDgABCBxIsKDBgwgTDgwIADs=', 'base64'); // 8×6 (60,120,200)
function tinyGif() { return REAL_GIF; }
function tinyWebp() { return REAL_WEBP; }

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa130-fmt-'));
const exportDir = join(temporary, 'out');
mkdirSync(exportDir, { recursive: true });
const gifPath = join(temporary, 'sb.gif');
const webpPath = join(temporary, 'sb.webp');
writeFileSync(gifPath, tinyGif());
writeFileSync(webpPath, tinyWebp());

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
  const ipc = (method, path, body = null) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${JSON.stringify(method)}, path: ${JSON.stringify(path)}, body: ${JSON.stringify(body)} })`);
  await send('Runtime.enable');

  await until(() => evaluate(`Boolean(document.querySelector('.onboarding')?.getClientRects().length)`), '引导未出现');
  await evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
  await until(() => evaluate(`Boolean(document.querySelector('.bookshelf')?.getClientRects().length)`), '书架未出现');
  const project = await ipc('POST', '/projects', { type: 'animation', title: '转码核验' });
  const pid = project.id;
  const details = await ipc('GET', `/projects/${pid}`);
  const cut1 = details.documents[0].id;
  const added = await ipc('POST', `/projects/${pid}/documents`, { title: '第二分镜', groupId: details.groups[0]?.id ?? null });
  const cut2 = added.id ?? added.document?.id ?? added;

  const gifAsset = (await ipc('POST', `/projects/${pid}/assets`, { path: gifPath })).asset;
  const webpAsset = (await ipc('POST', `/projects/${pid}/assets`, { path: webpPath })).asset;
  assert.match(gifAsset, /\.gif$/); assert.match(webpAsset, /\.webp$/);
  const sbDoc = (id, asset, tin, tout, caption) => ({
    schema_version: 1, document_id: id,
    nodes: [
      { id: 'picture', type: 'storyboard_picture', attrs: { asset }, content: [] },
      { id: 'c1', type: 'paragraph', content: [{ text: caption }] },
      { id: 'duration', type: 'storyboard_duration', attrs: { in: tin, out: tout }, content: [] },
    ],
  });
  for (const [d, asset, tin, tout, cap] of [
    [cut1, webpAsset, '00:01', '00:04', 'webp 转码镜头'],
    [cut2, gifAsset, '00:05', '00:09', 'gif 首帧镜头'],
  ]) {
    const gen = (await ipc('GET', `/projects/${pid}/documents/${d}`)).generation;
    await ipc('PUT', `/projects/${pid}/documents/${d}/work`, { generation: gen, operationId: randomUUID(), document: sbDoc(d, asset, tin, tout, cap) });
  }
  console.log('通过：webp + gif 两分镜落库');

  // —— 整本 docx：webp 必须转 PNG、gif 原字节 ——
  const docxPath = (await ipc('POST', `/projects/${pid}/export`, { granularity: 'whole', format: 'docx', dir: exportDir, target: null, cover: false, toc: false })).path;
  const docx = unzipEntries(readFileSync(docxPath));
  const media = [...docx.keys()].filter(n => n.startsWith('word/media/'));
  assert.equal(media.length, 2, `应嵌两张图：${media}`);
  assert.ok(media.some(n => n.endsWith('.png')), 'webp 应转码为 PNG 嵌入');
  assert.ok(media.some(n => n.endsWith('.gif')), 'gif 应保留原格式');
  assert.ok(!media.some(n => n.endsWith('.webp')), '不得直接嵌 webp（旧 Word 不认）');
  const gifMedia = media.find(n => n.endsWith('.gif'));
  assert.deepEqual(docx.get(gifMedia), readFileSync(gifPath), 'gif 应嵌原始字节');
  const pngMedia = media.find(n => n.endsWith('.png'));
  const pngBytes = docx.get(pngMedia);
  assert.deepEqual(pngBytes.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), '转码产物应是真 PNG');
  const ct = docx.get('[Content_Types].xml').toString('utf8');
  assert.ok(ct.includes('Extension="png"') && ct.includes('Extension="gif"'), 'Content_Types 应声明 png+gif');
  assert.ok(!ct.includes('webp'), 'Content_Types 不应有 webp');
  const xml = docx.get('word/document.xml').toString('utf8');
  assert.equal(xml.split('<wp:inline').length - 1, 2, '两个 wp:inline');
  assert.ok(xml.includes('时长：入点 00:01 · 出点 00:04') && xml.includes('时长：入点 00:05 · 出点 00:09'), 'docx 时长');
  console.log('通过：docx webp→PNG 转码 + gif 原字节 + 类型声明 + 双 wp:inline + 时长');

  // —— 整本 pdf：两图都解码绘制 ——
  const pdfPath = (await ipc('POST', `/projects/${pid}/export`, { granularity: 'whole', format: 'pdf', dir: exportDir, target: null, cover: false, toc: false })).path;
  const pdfBytes = readFileSync(pdfPath);
  const latin = pdfBytes.toString('latin1');
  const imageCount = (latin.match(/\/Subtype\s*\/Image/g) ?? []).length;
  assert.ok(imageCount >= 2, `pdf 应含 ≥2 个 Image XObject，实际 ${imageCount}`);
  let streamText = ''; let cursor = 0;
  while (true) {
    const start = latin.indexOf('stream', cursor);
    if (start < 0) break;
    let ds = start + 6;
    if (latin[ds] === '\r') ds++;
    if (latin[ds] === '\n') ds++;
    const end = latin.indexOf('endstream', ds);
    if (end < 0) break;
    const rawChunk = pdfBytes.subarray(ds, end);
    try { streamText += inflateSync(rawChunk).toString('latin1'); } catch {
      try { streamText += inflateRawSync(rawChunk.subarray(2)).toString('latin1'); } catch { /* 位图流跳过 */ }
    }
    cursor = end + 9;
  }
  const draws = (streamText.match(/\/[A-Za-z][A-Za-z0-9]* Do/g) ?? []).length;
  assert.ok(draws >= 2, `pdf 内容流应 ≥2 次图片绘制，实际 ${draws}`);
  console.log('通过：pdf webp+gif 均解码为 Image XObject 并绘制');

  // —— 单章 md（方案 A 单章形态）：{书名-章名}.md + 并列 .assets/ ——
  const mdResult = await ipc('POST', `/projects/${pid}/export`, { granularity: 'chapter', format: 'md', dir: exportDir, target: cut1, cover: false, toc: false });
  const mdName = mdResult.path.split(/[\\/]/).pop();
  const stem = mdName.replace(/\.md$/, '');
  const md = readFileSync(mdResult.path, 'utf8');
  const folder = join(exportDir, `${stem}.assets`);
  assert.ok(existsSync(folder), `单章 md 应产生并列 ${stem}.assets/`);
  assert.ok(md.includes(`![分镜图](${stem}.assets/${webpAsset})`), '单章 md 相对引用');
  assert.deepEqual(readFileSync(join(folder, webpAsset)), readFileSync(webpPath), '.assets 内 webp 保留原文件字节');
  assert.ok(md.includes('时长：入点 00:01 · 出点 00:04'), '单章 md 时长');
  console.log(`通过：单章 md 方案 A（${mdName} + ${stem}.assets/，原格式保留、相对引用、时长）`);

  assert.equal(uncaught.length, 0, `全程未捕获异常：${JSON.stringify(uncaught)}`);
  console.log('QA 1.3.0 分镜转码/单章形态独立核验全部通过');
  success = true;
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
  await sleep(600);
  const isolated = relative(resolve(tmpdir()), resolve(temporary));
  if (success && /^taleweaver-qa130-fmt-[^\\/]+$/.test(isolated)) {
    try { rmSync(temporary, { recursive: true, force: true }); } catch { /* WebView 占用 */ }
    console.log('隔离目录已清理');
  } else console.error('保留隔离目录供检查:', temporary);
}
process.exit(success ? 0 : 1);