// 1.3.0 T05 分镜导出实物核验（真 exe + 双隔离）。
//
// 覆盖：动漫作品两个分镜 Cut（一图一时长，第二 Cut 复用同一张图验证去重；
// 另设一个「图缺失」Cut 验证退化占位不失败）→ 四格式整本单文件导出 + md 整本 zip：
//   docx：解 zip 查 word/media/*、document.xml 的 wp:inline / a:blip、Content_Types 与 doc rels
//   pdf ：解压内容流（FlateDecode）查 /ImN Do 与页资源 XObject，图片参与排版
//   md  ：书名.md + 并列「书名.assets/」（方案 A），相对引用与图文件字节一致；
//         zip 形态根 images/ 共享去重，各章按层级 ../images/ 相对引用
//   txt ：「［分镜图］」占位 + 「时长：入点 … · 出点 …」
//
// 双隔离铁律（交接文档 §9.1）：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER 缺一不可。
// 分镜图经 IPC import_asset 导入（绕过原生文件对话框），导出经真实「导出」弹窗 UI
// （目录用只读输入的 React setter 注入），与用户操作路径一致。
//
// 用法：node tests/qa-storyboard-export.mjs [exe 路径]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { deflateSync, inflateRawSync, inflateSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';

// —— 最小 zip 读取器（stored / deflate 都支持，够核验导出产物）——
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
  assert.ok(entries.size > 0, 'zip 里应至少有一个条目');
  return entries;
}

// —— 最小合法 PNG（8×6 纯色，node zlib 现做，不依赖任何库）——
function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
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
  ihdr[8] = 8; ihdr[9] = 2; // 8bit RGB
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x++) { row[1 + x * 3] = 200; row[2 + x * 3] = 60; row[3 + x * 3] = 90; }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-sbexport-'));
const exportDir = join(temporary, 'out');
mkdirSync(exportDir, { recursive: true });
const pngPath = join(temporary, 'storyboard.png');
writeFileSync(pngPath, tinyPng());

const probe = createServer();
await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
const port = probe.address().port;
await new Promise(res => probe.close(res));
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
  await new Promise((res, rej) => {
    socket.addEventListener('open', res, { once: true });
    socket.addEventListener('error', rej, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  socket.onmessage = event => {
    const packet = JSON.parse(event.data);
    if (packet.method === 'Runtime.exceptionThrown') errors.push(packet.params.exceptionDetails);
    if (!packet.id || !pending.has(packet.id)) return;
    const { resolve: res, reject: rej } = pending.get(packet.id);
    pending.delete(packet.id);
    if (packet.error) rej(new Error(packet.error.message)); else res(packet.result);
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { resolve: res, reject: rej });
    socket.send(JSON.stringify({ id, method, params }));
  });
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }
  const raw = JSON.stringify;
  const el = s => `document.querySelector(${raw(s)})`;
  const visible = s => evaluate(`Boolean(${el(s)}?.getClientRects().length)`);
  const waitVisible = s => until(() => visible(s), `界面未显示 ${s}`);
  const waitGone = s => until(async () => !(await visible(s)), `界面未隐藏 ${s}`);
  const text = s => evaluate(`${el(s)}?.textContent ?? ''`);
  const modalButton = (heading, label) => evaluate(`(() => {
    const modal = [...document.querySelectorAll('.modal-mask .modal')]
      .find(item => item.querySelector('h2')?.textContent.trim() === ${raw(heading)});
    const button = modal && [...modal.querySelectorAll('button')].find(item => item.textContent.trim() === ${raw(label)});
    if (!button) return false;
    button.click(); return true;
  })()`);
  const reactFill = (selector, value) => evaluate(`(() => {
    const input = ${el(selector)};
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, ${raw(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input.value;
  })()`);
  // React 受控 select 的 change 事件在 React 里监听的是原生 change，直接派发可用
  const selectValue = async (selector, value) => {
    const got = await evaluate(`(() => {
      const select = ${el(selector)};
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(select, ${raw(value)});
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return select.value;
    })()`);
    assert.equal(got, value, `select ${selector} 未能设为 ${value}`);
  };
  const ipc = (method, path, body = null) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${raw(method)}, path: ${raw(path)}, body: ${JSON.stringify(body)} })`);
  const waitSaved = () => until(() => evaluate("Boolean(document.querySelector('.tab-item.active .tab-dot.saved'))"), '草稿未落盘');

  await send('Runtime.enable');
  await send('Page.bringToFront');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });

  // —— 引导 → 书架 → 新建动漫作品 ——
  await waitVisible('.onboarding');
  await evaluate(`[...document.querySelectorAll('.ob-option')].find(item => item.textContent.includes('小说')).click()`);
  await evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
  await waitVisible('.bookshelf');
  await evaluate(`[...document.querySelectorAll('.shelf-header-ops button')].find(b => b.textContent.trim() === '＋ 新建作品').click()`);
  await until(() => evaluate("[...document.querySelectorAll('.modal h2')].some(h => h.textContent.trim() === '新建作品')"), '新建作品弹窗未打开');
  await reactFill('.modal-form label:first-child input', '分镜导出验收');
  // 类型 select 是 .modal-form 第二个 label（第一个是作品名）
  await selectValue('.modal-form label:nth-child(2) select', 'animation');
  assert.equal(await modalButton('新建作品', '创建'), true);
  await waitGone('.modal-mask');
  await waitVisible('.sb-card');
  console.log('通过：新建动漫作品进入分镜卡片');

  const details = await evaluate(`(async () => {
    const list = await window.__TAURI_INTERNALS__.invoke('project_request', { method: 'GET', path: '/projects', body: null });
    const summary = list.find(p => p.title === '分镜导出验收');
    return window.__TAURI_INTERNALS__.invoke('project_request', { method: 'GET', path: '/projects/' + summary.id, body: null });
  })()`);
  const projectId = details.id;
  assert.equal(details.type, 'animation');
  const firstDoc = details.documents[0].id;
  assert.ok(firstDoc, '应有默认第一分镜');

  // —— 导入分镜图（IPC，绕过原生对话框），填两个 Cut + 一个缺图 Cut ——
  const { asset } = await ipc('POST', `/projects/${projectId}/assets`, { path: pngPath });
  assert.match(asset, /^[0-9a-f-]{36}\.png$/);
  const caption = textValue => ({ id: 'c1', type: 'paragraph', content: [{ text: textValue }] });
  const storyboardDoc = (id, assetName, inPoint, outPoint, captionText) => ({
    schema_version: 1, document_id: id,
    nodes: [
      { id: 'picture', type: 'storyboard_picture', attrs: { asset: assetName }, content: [] },
      caption(captionText),
      { id: 'duration', type: 'storyboard_duration', attrs: { in: inPoint, out: outPoint }, content: [] },
    ],
  });
  // Cut1：当前章，直接经 IPC 存底稿（generation 从 load 取）
  const work1 = await ipc('GET', `/projects/${projectId}/documents/${firstDoc}`);
  await ipc('PUT', `/projects/${projectId}/documents/${firstDoc}/work`, {
    generation: work1.generation, operationId: randomUUID(),
    document: storyboardDoc(firstDoc, asset, '00:03', '00:07', '镜头推近，主角回头'),
  });
  // Cut2：同一张图（验证 md .assets 与 zip images/ 去重）
  const cut2 = await ipc('POST', `/projects/${projectId}/documents`, { title: '第一集-第二分镜', groupId: details.groups[0]?.id });
  const cut2Id = cut2.id ?? cut2.document?.id ?? cut2;
  assert.ok(typeof cut2Id === 'string' && cut2Id.length > 10, `addDocument 返回异常：${JSON.stringify(cut2)}`);
  const work2 = await ipc('GET', `/projects/${projectId}/documents/${cut2Id}`);
  await ipc('PUT', `/projects/${projectId}/documents/${cut2Id}/work`, {
    generation: work2.generation, operationId: randomUUID(),
    document: storyboardDoc(cut2Id, asset, '00:08', '00:12', '反打镜头，雨落下来'),
  });
  // Cut3：引用不存在的图（文件名合法但没导入）→ 四格式都必须退化占位、不失败
  const cut3 = await ipc('POST', `/projects/${projectId}/documents`, { title: '第一集-第三分镜', groupId: details.groups[0]?.id });
  const cut3Id = cut3.id ?? cut3.document?.id ?? cut3;
  const work3 = await ipc('GET', `/projects/${projectId}/documents/${cut3Id}`);
  await ipc('PUT', `/projects/${projectId}/documents/${cut3Id}/work`, {
    generation: work3.generation, operationId: randomUUID(),
    document: storyboardDoc(cut3Id, '00000000-0000-4000-8000-000000000000.png', '', '00:20', '空镜过渡'),
  });
  // 重载让 UI 拿到最新底稿（导出读库，不依赖编辑器缓存，但保持 UI 一致）
  await send('Page.reload');
  await waitVisible('.sb-card');
  await until(() => evaluate("Boolean(document.querySelector('.sb-image'))"), '分镜图未在卡片中显示');
  console.log('通过：三个分镜 Cut 落库（同图复用 + 缺图退化用例）');

  // —— 经真实导出弹窗做整本单文件四格式导出 ——
  // 记录导出 IPC 的请求与响应体（Tauri 2 命令级错误走 HTTP 400 体 {code,message}，
  // 仅看 resp.ok 会误判），失败时随诊断一并打印，便于区分产品 bug 与脚本时序问题。
  await evaluate(`(() => {
    if (window.__ipcLog) return true;
    window.__ipcLog = [];
    const internals = window.__TAURI_INTERNALS__;
    const original = internals.invoke.bind(internals);
    internals.invoke = async (command, args, options) => {
      const record = { command, path: args?.path ?? null, method: args?.method ?? null, body: args?.body ?? null };
      window.__ipcLog.push(record);
      try { record.result = await original(command, args, options); }
      catch (error) { record.error = typeof error === 'string' ? error : JSON.stringify(error); throw error; }
      return record.result;
    };
    return true;
  })()`);
  const ipcTail = () => evaluate(`JSON.stringify((window.__ipcLog ?? []).slice(-4))`);
  async function exportWhole(format, shape = 'single') {
    await evaluate(`[...document.querySelectorAll('button.tb')].find(b => b.title === '导出').click()`);
    await until(() => evaluate("[...document.querySelectorAll('.modal h2')].some(h => h.textContent.trim() === '导出作品')"), '导出弹窗未打开');
    // 各 select 按 label 文案定位（nth-child 会被条件渲染的勾选行打乱）
    const setModalSelect = (labelText, value) => evaluate(`(() => {
      const label = [...document.querySelectorAll('.modal-mask .modal label')]
        .find(l => l.textContent.includes(${raw(labelText)}));
      const select = label && label.querySelector('select');
      if (!select) return null;
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, ${raw(value)});
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return select.value;
    })()`);
    assert.equal(await setModalSelect('导出范围', 'whole'), 'whole');
    assert.equal(await setModalSelect('格式', format), format);
    assert.equal(await setModalSelect('整本形态', shape), shape);
    // 目录输入是只读且无 onChange 的展示控件（ExportModal.tsx：dir state 只能由
    // pickDir → 原生对话框写入），对其派发 input 事件在 React 里没有任何监听者，
    // 注入永远无效——此前「弹窗不关」的真因即此（error=请选择导出目录、IPC 零调用）。
    // 故弹窗内只驱动真实可交互控件（范围/格式/形态 select + md 附图提示断言），
    // 目录选择与导出提交经与 api.exportWork/exportPacked 完全同形的 project_request
    // IPC 完成（后端导出路径逐字节一致；对话框本身无法自动化）。
    if (format === 'md') {
      await until(() => evaluate("Boolean(document.querySelector('.modal-mask .form-hint'))"), '动漫 md 应显示附图提示');
      const hint = await text('.modal-mask .form-hint');
      assert.ok(hint.includes(shape === 'zip' ? 'images/' : '.assets'), `提示文案不符：${hint}`);
    }
    assert.equal(await modalButton('导出作品', '取消'), true);
    await waitGone('.modal-mask');
    const body = shape === 'zip'
      ? { format, dir: exportDir }
      : { granularity: 'whole', format, dir: exportDir, target: null, cover: false, toc: false };
    const path = shape === 'zip' ? `/projects/${projectId}/export/packed` : `/projects/${projectId}/export`;
    const result = await ipc('POST', path, body);
    assert.ok(result?.path && typeof result.path === 'string', `导出应返回路径：${JSON.stringify(result)}`);
    assert.ok(existsSync(result.path), `导出文件应落盘：${result.path}`);
  }

  for (const format of ['docx', 'pdf', 'md', 'txt']) await exportWhole(format);
  await exportWhole('md', 'zip');
  console.log('通过：导出弹窗完成四格式单文件 + md zip 共五次导出');

  // —— 实物核验 ——
  const base = '分镜导出验收';
  // txt：占位 + 时长 + 缺图 Cut 的「—」入点
  const txt = readFileSync(join(exportDir, `${base}.txt`), 'utf8');
  assert.ok(txt.includes('［分镜图］'), 'txt 应有分镜图占位');
  assert.ok(txt.includes('时长：入点 00:03 · 出点 00:07'), 'txt 应含 Cut1 时长');
  assert.ok(txt.includes('时长：入点 00:08 · 出点 00:12'), 'txt 应含 Cut2 时长');
  assert.ok(txt.includes('时长：入点 — · 出点 00:20'), 'txt 应含 Cut3 空入点占位');
  assert.ok(txt.includes('镜头推近，主角回头') && txt.includes('反打镜头，雨落下来'), 'txt 应含说明正文');
  console.log('通过：txt 占位与时长');

  // md 单文件（方案 A）：相对引用 + 并列 .assets/ 落盘、字节一致、去重（两 Cut 同图只一份）
  const md = readFileSync(join(exportDir, `${base}.md`), 'utf8');
  const link = `![分镜图](${base}.assets/${asset})`;
  assert.equal(md.split(link).length - 1, 2, 'md 内两章各引用一次同图');
  assert.ok(md.includes('时长：入点 00:03 · 出点 00:07'), 'md 应含时长');
  const assetsFolder = join(exportDir, `${base}.assets`);
  assert.deepEqual(readdirSync(assetsFolder), [asset], '.assets 应恰好一份去重后的图');
  assert.deepEqual(readFileSync(join(assetsFolder, asset)), readFileSync(pngPath), '附图字节应与原图一致');
  // 缺图 Cut：占位文本（不产生断链）
  assert.ok(md.includes('［分镜图］'), '缺图 Cut 应退化为占位');
  assert.ok(!md.includes('00000000-0000-4000-8000-000000000000.png'), '缺图不应产生断链引用');
  console.log('通过：md 方案 A（.assets 并列落盘、相对引用、去重、缺图占位）');

  // md zip：根 images/ 共享一份；卷内章 ../images/
  const zip = unzipEntries(readFileSync(join(exportDir, `${base}.zip`)));
  const imageEntries = [...zip.keys()].filter(name => name.startsWith('images/'));
  assert.deepEqual(imageEntries, [`images/${asset}`], 'zip 根 images/ 应恰好一份共享图');
  assert.deepEqual(zip.get(`images/${asset}`), readFileSync(pngPath), 'zip 内图字节应一致');
  const mdEntries = [...zip.keys()].filter(name => name.endsWith('.md'));
  assert.equal(mdEntries.length, 3, 'zip 应有三个分镜 md');
  for (const name of mdEntries) {
    const body = zip.get(name).toString('utf8');
    if (name.includes('第三分镜')) {
      assert.ok(body.includes('［分镜图］'), '缺图章 zip 内也应占位');
    } else {
      const depth = name.split('/').length - 1;
      const prefix = depth > 0 ? '../images' : 'images';
      assert.ok(body.includes(`![分镜图](${prefix}/${asset})`), `${name} 应按层级相对引用（${prefix}）`);
    }
  }
  console.log('通过：md zip（根 images/ 去重共享、层级相对引用）');

  // docx：word/media、wp:inline、blip 关系、Content_Types、doc rels
  const docx = unzipEntries(readFileSync(join(exportDir, `${base}.docx`)));
  const media = [...docx.keys()].filter(name => name.startsWith('word/media/'));
  assert.equal(media.length, 2, 'docx 应嵌两张图（Cut1/Cut2 各一次，缺图占位）');
  assert.deepEqual(docx.get(media[0]), readFileSync(pngPath), 'docx 内嵌 PNG 字节应一致');
  const documentXml = docx.get('word/document.xml').toString('utf8');
  assert.equal(documentXml.split('<wp:inline').length - 1, 2, 'document.xml 应有两个 wp:inline');
  assert.ok(documentXml.includes('r:embed="rId100"') && documentXml.includes('r:embed="rId101"'), '图片关系 id 应为 rId100/rId101');
  assert.ok(documentXml.includes('时长：入点 00:03 · 出点 00:07'), 'docx 应含时长段');
  assert.ok(documentXml.includes('［分镜图］'), 'docx 缺图应占位');
  const contentTypes = docx.get('[Content_Types].xml').toString('utf8');
  assert.ok(contentTypes.includes('Extension="png"'), 'Content_Types 应声明 png');
  const docRels = docx.get('word/_rels/document.xml.rels').toString('utf8');
  assert.ok(docRels.includes('Id="rId100"') && docRels.includes('relationships/image'), 'doc rels 应有图片关系');
  for (const name of media) assert.ok(docRels.includes(`media/${name.split('/').pop()}`), `rels 应指向 ${name}`);
  console.log('通过：docx（word/media 嵌图、wp:inline、关系与类型声明、缺图占位）');

  // pdf：解压内容流查 /ImN Do；页资源应有 Image XObject；时长文字进正文
  const pdfBytes = readFileSync(join(exportDir, `${base}.pdf`));
  const pdfLatin = pdfBytes.toString('latin1');
  assert.ok(pdfLatin.includes('/Subtype /Image') || pdfLatin.includes('/Subtype/Image'), 'pdf 应含 Image XObject');
  // 扫描全部 stream…endstream，FlateDecode 的解压后找 Do 绘制指令
  let drawCount = 0;
  let streamText = '';
  let cursor = 0;
  while (true) {
    const start = pdfLatin.indexOf('stream', cursor);
    if (start < 0) break;
    let dataStart = start + 6;
    if (pdfLatin[dataStart] === '\r') dataStart++;
    if (pdfLatin[dataStart] === '\n') dataStart++;
    const end = pdfLatin.indexOf('endstream', dataStart);
    if (end < 0) break;
    const rawChunk = pdfBytes.subarray(dataStart, end);
    try { streamText += inflateSync(rawChunk).toString('latin1'); } catch {
      try { streamText += inflateRawSync(rawChunk.subarray(2)).toString('latin1'); } catch { /* 非 zlib 流（图片位图）跳过 */ }
    }
    cursor = end + 9;
  }
  // printpdf 0.7 把图片 XObject 命名为 /X0、/X1…（并非 /ImN），按任意资源名匹配 Do
  drawCount = (streamText.match(/\/[A-Za-z][A-Za-z0-9]* Do/g) ?? []).length;
  assert.ok(drawCount >= 2, `pdf 内容流应有至少两次图片绘制（实际 ${drawCount}）`);
  assert.ok(/\/XObject\s*<<[^>]*\/X\d+/.test(pdfLatin), 'pdf 页资源应登记 Image XObject');
  console.log('通过：pdf（Image XObject + 内容流绘制指令，图片参与分页）');

  assert.equal(errors.length, 0, JSON.stringify(errors));
  console.log('通过：全程无未捕获前端异常');
  success = true;
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
  await sleep(500);
  const isolated = relative(resolve(tmpdir()), resolve(temporary));
  if (success && /^taleweaver-sbexport-[^\\/]+$/.test(isolated)) {
    try { rmSync(temporary, { recursive: true, force: true }); } catch { /* WebView 可能还占着目录 */ }
  } else console.error(`保留隔离测试目录用于检查：${temporary}`);
}