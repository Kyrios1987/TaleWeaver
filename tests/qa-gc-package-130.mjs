// QA 1.3.0 独立边界回归（任务 #3 回归项 5a/5b/5c/5e，自建，不采信工程师自测）：
//   a. GC 跨章共享对象：两章工作稿内容逐字节相同（同 hash）→ 两章各自定稿（父链
//      都接在共享的自动保存版本上）→ 删其中一章的手动版本：对象文件+表行必须保留；
//      再删另一章的手动版本（此时自动保存已改指新稿）→ 对象释放（表行+文件消失）。
//   b. GC 与工作稿共享：某手动版本 hash == 当前工作稿 hash（定稿后未改字）→ 删该
//      版本对象保留（autosave_state 引用）；改字后旧 hash 全库无引用 → 再删另一
//      版本触发释放。
//   c. GC 后 .twbook 往返：删版本触发 GC 后导出 .twbook → 导入成新作品：版本链完整、
//      revision 内容可读、无缺对象报错；包内不带死对象。
//   e. 旧包兼容：真 1.2.3 exe 造不含 assets 字段的 .twbook → 1.3.0 inspect+restore 成功。
//
// 佐证一律 SQLite（node:sqlite）+ 文件系统直查，不看 UI 脸色。
// 双隔离铁律：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER 同时设。
// 用法：node tests/qa-gc-package-130.mjs（默认 release exe；旧包段用 release/portable-1.2.3）
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

const exe130 = resolve('src-tauri/target/release/taleweaver.exe');
const exe123 = resolve('release/portable-1.2.3/TaleWeaver.exe');
assert.ok(existsSync(exe130) && existsSync(exe123), '需要 1.3.0 release exe 与 1.2.3 便携 exe');

async function freePort() {
  const probe = createServer();
  await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
  const port = probe.address().port;
  await new Promise(res => probe.close(res));
  return port;
}

async function until(read, message, timeout = 20000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const value = await read(); if (value) return value; } catch (e) { last = e; }
    await sleep(100);
  }
  throw new Error(`${message}${last ? `: ${last.message}` : ''}`);
}

// 启动一个双隔离实例，返回 { ipc, projectDirOf, close }；bootstrap=false 跳过引导（旧 exe 用）
async function launch(exe, prefix, { bootstrap = true } = {}) {
  const temporary = mkdtempSync(join(tmpdir(), prefix));
  const port = await freePort();
  const app = spawn(exe, [], {
    windowsHide: true,
    env: { ...process.env, TALEWEAVER_DATA_DIR: join(temporary, 'projects'),
      WEBVIEW2_USER_DATA_FOLDER: join(temporary, 'profile'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}` },
  });
  let socket;
  const target = await until(async () => {
    if (app.exitCode !== null) throw new Error(`应用退出 ${app.exitCode}`);
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl);
  }, `连不上 ${prefix} 窗口`, 25000);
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
  await send('Runtime.enable');
  const ipc = (method, path, body = null) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${JSON.stringify(method)}, path: ${JSON.stringify(path)}, body: ${JSON.stringify(body)} })`);
  if (bootstrap) {
    await until(() => evaluate(`Boolean(document.querySelector('.onboarding')?.getClientRects().length)`), '引导页未出现');
    await evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
    await until(() => evaluate(`Boolean(document.querySelector('.bookshelf')?.getClientRects().length)`), '书架未出现');
  }
  const dataRoot = join(temporary, 'projects');
  return {
    temporary, dataRoot, ipc, uncaught, evaluate,
    projectDir: id => join(dataRoot, id),
    async close() {
      socket?.close();
      if (app.exitCode === null) app.kill();
      await sleep(600);
    },
  };
}

const query = (dbPath, sql, ...params) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
};
const exec = (dbPath, sql, ...params) => {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare(sql).run(...params); } finally { db.close(); }
};
const doc = (id, text) => ({ schema_version: 1, document_id: id, nodes: [{ id: 'p', type: 'paragraph', content: [{ text }] }] });

const sessions = [];
let success = false;
try {
  // ============ 阶段一：真 1.2.3 exe 造旧格式 .twbook（无 assets 字段） ============
  const old = await launch(exe123, 'taleweaver-qa130-old-');
  sessions.push(old);
  await until(() => old.evaluate(`document.readyState === 'complete'`), '1.2.3 未就绪');
  const oldProject = await old.ipc('POST', '/projects', { type: 'novel', title: '旧包一九二' });
  const oldDetails = await old.ipc('GET', `/projects/${oldProject.id}`);
  const oldDoc = oldDetails.documents[0].id;
  await old.ipc('PUT', `/projects/${oldProject.id}/documents/${oldDoc}/work`, {
    generation: 0, operationId: randomUUID(), document: doc(oldDoc, '旧版正文一二三。'),
  });
  await old.ipc('POST', `/projects/${oldProject.id}/documents/${oldDoc}/revisions`, {
    generation: 1, operationId: randomUUID(), label: '旧定稿',
  });
  const legacyPackage = join(old.temporary, 'legacy-123.twbook');
  const legacySummary = await old.ipc('POST', `/projects/${oldProject.id}/package`, { path: legacyPackage });
  assert.ok(existsSync(legacyPackage), '1.2.3 应产出 .twbook');
  // 直接解 zip 确认 backup.json 无 assets 字段（真旧格式，不是嘴上说说）
  {
    const bytes = readFileSync(legacyPackage);
    let i = 0; let indexJson = null;
    while (i + 30 <= bytes.length && bytes.readUInt32LE(i) === 0x04034b50) {
      const method = bytes.readUInt16LE(i + 8), comp = bytes.readUInt32LE(i + 18);
      const n = bytes.readUInt16LE(i + 26), e = bytes.readUInt16LE(i + 28);
      const name = bytes.subarray(i + 30, i + 30 + n).toString('utf8');
      const start = i + 30 + n + e;
      if (name === 'backup.json') {
        const raw = bytes.subarray(start, start + comp);
        indexJson = JSON.parse((method === 0 ? raw : (await import('node:zlib')).inflateRawSync(raw)).toString('utf8'));
      }
      i = start + comp;
    }
    assert.ok(indexJson, '旧包应含 backup.json');
    assert.ok(!('assets' in indexJson), '1.2.3 包的 backup.json 不应有 assets 字段');
  }
  await old.close();
  console.log(`通过：真 1.2.3 exe 产出旧格式 .twbook（${legacySummary.documents} 章 / ${legacySummary.revisions} 版，无 assets 字段）`);

  // ============ 阶段二：1.3.0 主库（GC a/b/c + 旧包导入 e） ============
  const cur = await launch(exe130, 'taleweaver-qa130-cur-');
  sessions.push(cur);
  const project = await cur.ipc('POST', '/projects', { type: 'novel', title: 'GC独立一三零' });
  const pid = project.id;
  const details = await cur.ipc('GET', `/projects/${pid}`);
  const ch1 = details.documents[0].id;
  const added = await cur.ipc('POST', `/projects/${pid}/documents`, { title: '第二章', groupId: null });
  const ch2 = added.id ?? added.document?.id ?? added;
  assert.ok(typeof ch2 === 'string' && ch2.length > 10, `addDocument 返回异常：${JSON.stringify(added)}`);
  const dbPath = join(cur.projectDir(pid), 'database', 'project.db');
  const objFile = hash => join(cur.projectDir(pid), 'history', 'objects', `${hash}.json`);
  const registered = hash => query(dbPath, 'SELECT COUNT(*) AS n FROM content_objects WHERE hash = ?', hash)[0].n === 1;
  const refsOf = hash => ({
    revisions: query(dbPath, 'SELECT COUNT(*) AS n FROM revisions WHERE object_hash = ?', hash)[0].n,
    autosave: query(dbPath, 'SELECT COUNT(*) AS n FROM autosave_state WHERE object_hash = ?', hash)[0].n,
    receipts: query(dbPath, 'SELECT COUNT(*) AS n FROM operation_receipts WHERE object_hash = ?', hash)[0].n,
  });
  const manualOf = async d => (await cur.ipc('GET', `/projects/${pid}/documents/${d}/revisions`)).filter(r => r.source === 'manual');
  const save = async (d, text) => {
    const gen = (await cur.ipc('GET', `/projects/${pid}/documents/${d}`)).generation;
    const saved = await cur.ipc('PUT', `/projects/${pid}/documents/${d}/work`, { generation: gen, operationId: randomUUID(), document: doc(d, text) });
    return saved;
  };
  const finalize = async (d, label) => {
    const gen = (await cur.ipc('GET', `/projects/${pid}/documents/${d}`)).generation;
    await cur.ipc('POST', `/projects/${pid}/documents/${d}/revisions`, { generation: gen, operationId: randomUUID(), label });
    return (await manualOf(d)).find(r => r.label === label);
  };
  const delRev = (d, revision) => cur.ipc('DELETE', `/projects/${pid}/documents/${d}/revisions`, { revision });

  // ---- a. 跨章共享对象 ----
  // 构造说明（如实）：文档 JSON 内嵌 document_id 且 save 强校验（store.rs
  // validate_document），不同章「同文字」hash 必不同——纯 UI/IPC 无法造出跨章
  // 同 hash 工作稿。真实跨章共享面在版本链：恢复历史版本 / 分支操作可使别章
  // revisions 指向同 hash。这里用 SQL 把乙章一条 manual 版本的 object_hash 指向
  // 甲章对象（等价别章版本引用同一对象，与工程师单测「回执引用」同构造法），
  // 其余全走真实 IPC 删版本路径。
  const sharedText = '跨章共享的对象稿。';
  const s1 = await save(ch1, sharedText);
  const sharedHash = s1.hash;
  const revA1 = await finalize(ch1, '甲章共享版');
  await save(ch2, '乙章自己的稿。');
  const revA2 = await finalize(ch2, '乙章引共享版');
  exec(dbPath, 'UPDATE revisions SET object_hash = ? WHERE id = ?', sharedHash, revA2.id);
  const before = refsOf(sharedHash);
  assert.ok(before.revisions >= 2, `共享引用面异常：${JSON.stringify(before)}`);
  // 删甲章版本：乙章版本行仍引用 → 对象必须保留
  await delRev(ch1, revA1.id);
  assert.ok(registered(sharedHash) && existsSync(objFile(sharedHash)), 'a：删一章版本后共享对象被误删（GC 跨章引用检查失效）');
  console.log('通过：a-1 跨章共享对象删一章版本仍保留（表行+文件直查）');
  // 甲章改字（autosave/自动保存改指新稿）→ 删乙章版本 → 只剩回执引用或全无
  await save(ch1, '甲章后来改的新稿。');
  const mid = refsOf(sharedHash);
  assert.equal(mid.autosave, 0, `a：甲章改字后 autosave 不应再引用旧 hash：${JSON.stringify(mid)}`);
  // 实测口径：save 回执永不删（幂等依据，06 §5.3）。若仍有回执引用，先按设计
  // 断言「保留」，再用 SQL 清回执构造全库无引用（与工程师单测同口径）验证释放。
  if (mid.receipts > 0) {
    await delRev(ch2, revA2.id);
    assert.ok(registered(sharedHash) && existsSync(objFile(sharedHash)),
      `a：save 回执仍引用 ${JSON.stringify(mid)}，对象应保留却被删`);
    console.log(`通过：a-2 save 回执引用保对象（refs=${JSON.stringify(mid)}，回执永不删口径）`);
    exec(dbPath, 'DELETE FROM operation_receipts WHERE object_hash = ?', sharedHash);
    // 再造一条指向共享 hash 的版本并删除，触发无引用 GC
    await save(ch1, sharedText);
    const revAgain = await finalize(ch1, '共享再现版');
    await save(ch1, '甲章最终稿。');
    exec(dbPath, 'DELETE FROM operation_receipts WHERE object_hash = ?', sharedHash);
    assert.deepEqual(refsOf(sharedHash), { revisions: 1, autosave: 0, receipts: 0 });
    await delRev(ch1, revAgain.id);
  } else {
    await delRev(ch2, revA2.id);
  }
  const after = refsOf(sharedHash);
  assert.ok(!registered(sharedHash), `a：无引用后表行应被回收：refs=${JSON.stringify(after)}`);
  assert.ok(!existsSync(objFile(sharedHash)), 'a：无引用后对象文件应被删除');
  assert.equal(query(dbPath, 'SELECT COUNT(*) AS n FROM pragma_foreign_key_check')[0].n, 0, 'a：GC 后不应有外键违规');
  console.log('通过：a-3 引用清空后删版本，共享对象表行+文件释放，外键干净');

  // ---- b. 版本 hash == 当前工作稿 hash（定稿后未改字） ----
  const sb = await save(ch1, '定稿后未改字的稿。');
  const revB1 = await finalize(ch1, '未改字版');
  assert.equal(query(dbPath, 'SELECT object_hash FROM autosave_state WHERE document_id = ?', ch1)[0].object_hash, sb.hash);
  await delRev(ch1, revB1.id);
  assert.ok(registered(sb.hash) && existsSync(objFile(sb.hash)), 'b：工作稿仍引用（autosave_state），对象被误删');
  // 改字前再定一版同字（revB2 同 hash）→ 改字（autosave/自动保存改指新稿）→
  // 删 revB2：旧 hash 若全库无引用应释放；save 回执永不删（06 §5.3），若回执仍
  // 引用则按设计口径应保留——按实测引用面分流断言，两种口径都不许误删。
  const revB2 = await finalize(ch1, '同字第二版');
  await save(ch1, '改字之后的新稿。');
  const bRefs = refsOf(sb.hash);
  assert.equal(bRefs.autosave, 0, `b：改字后 autosave 不应再引用旧 hash：${JSON.stringify(bRefs)}`);
  if (bRefs.receipts > 0) {
    await delRev(ch1, revB2.id);
    assert.ok(registered(sb.hash) && existsSync(objFile(sb.hash)),
      `b：save 回执仍引用 ${JSON.stringify(bRefs)}，按设计口径对象应保留却被删`);
    console.log(`通过：b 工作稿/回执引用保对象（refs=${JSON.stringify(bRefs)}；回执永不删口径，与 06 §5.3 一致）`);
    // 释放路径用 SQL 清回执构造「全库无引用」（与工程师单测同口径）验证 GC 真删
    const sc = await save(ch1, '将被回收的孤稿。');
    const revC = await finalize(ch1, '孤稿版');
    await save(ch1, '孤稿之后的存活稿。');
    exec(dbPath, 'DELETE FROM operation_receipts WHERE object_hash = ?', sc.hash);
    assert.deepEqual(refsOf(sc.hash), { revisions: 1, autosave: 0, receipts: 0 });
    await delRev(ch1, revC.id);
    assert.ok(!registered(sc.hash) && !existsSync(objFile(sc.hash)), 'b：全库无引用的独占对象应被回收（表行+文件）');
    console.log('通过：b-2 独占对象（清回执后）删版本即回收表行+文件');
  } else {
    await delRev(ch1, revB2.id);
    assert.ok(!registered(sb.hash) && !existsSync(objFile(sb.hash)),
      `b：旧 hash 已全库无引用 ${JSON.stringify(bRefs)}，删版本应释放`);
    // c 段依赖「孤稿之后的存活稿」文案，这里补齐同内容工作稿
    await save(ch1, '孤稿之后的存活稿。');
    console.log('通过：b 工作稿引用保对象 → 改字后无引用删版本释放');
  }
  assert.equal(query(dbPath, 'SELECT COUNT(*) AS n FROM pragma_foreign_key_check')[0].n, 0, 'b：GC 后外键干净');

  // ---- c. GC 后 .twbook 往返：版本链完整、无缺对象 ----
  const deadHash = query(dbPath, 'SELECT hash FROM content_objects')[0]; // 占位，真正断言用已回收 hash
  void deadHash;
  const historyBefore = await cur.ipc('GET', `/projects/${pid}/documents/${ch1}/revisions`);
  const packagePath = join(cur.temporary, 'gc-after.twbook');
  const summary = await cur.ipc('POST', `/projects/${pid}/package`, { path: packagePath });
  assert.ok(existsSync(packagePath), 'c：.twbook 应落盘');
  // 包内不应携带已回收的死对象
  {
    const bytes = readFileSync(packagePath);
    let i = 0; const names = [];
    while (i + 30 <= bytes.length && bytes.readUInt32LE(i) === 0x04034b50) {
      const comp = bytes.readUInt32LE(i + 18), n = bytes.readUInt16LE(i + 26), e = bytes.readUInt16LE(i + 28);
      names.push(bytes.subarray(i + 30, i + 30 + n).toString('utf8'));
      i = i + 30 + n + e + comp;
    }
    assert.ok(!names.some(name => name.includes(sharedHash)), 'c：.twbook 不应携带已 GC 的死对象');
  }
  const inspected = await cur.ipc('POST', '/projects/package/inspect', { path: packagePath });
  assert.equal(inspected.revisions, summary.revisions, 'c：inspect 与导出 summary 版本数一致');
  const restored = await cur.ipc('POST', '/projects/package/restore', { path: packagePath });
  assert.ok(restored.id && restored.id !== pid, 'c：应导入为独立新作品');
  const rHistory = await cur.ipc('GET', `/projects/${restored.id}/documents/${ch1}/revisions`);
  assert.deepEqual(rHistory.map(r => [r.id, r.label, r.source]), historyBefore.map(r => [r.id, r.label, r.source]),
    'c：导入后版本链应与导出前完全一致');
  for (const r of rHistory) {
    const content = await cur.ipc('GET', `/projects/${restored.id}/documents/${ch1}/revisions/${r.id}`);
    assert.ok(content && Array.isArray(content.nodes), `c：版本 ${r.label} 内容应可读（无缺对象）`);
  }
  const rWork = await cur.ipc('GET', `/projects/${restored.id}/documents/${ch1}`);
  assert.ok(JSON.stringify(rWork.document).includes('孤稿之后的存活稿'), 'c：导入后工作稿内容完整');
  assert.equal(query(join(cur.projectDir(restored.id), 'database', 'project.db'), 'SELECT COUNT(*) AS n FROM pragma_foreign_key_check')[0].n, 0);
  console.log(`通过：c GC 后 .twbook 往返（${rHistory.length} 版全可读、链一致、包内无死对象、外键干净）`);

  // ---- e. 旧包兼容：1.2.3 包在 1.3.0 inspect + restore ----
  const legacyInspect = await cur.ipc('POST', '/projects/package/inspect', { path: legacyPackage });
  assert.equal(legacyInspect.title, '旧包一九二');
  const legacyRestored = await cur.ipc('POST', '/projects/package/restore', { path: legacyPackage });
  const legacyWork = await cur.ipc('GET', `/projects/${legacyRestored.id}/documents/${oldDoc}`);
  assert.ok(JSON.stringify(legacyWork.document).includes('旧版正文一二三'), 'e：旧包导入后正文完整');
  const legacyHistory = await cur.ipc('GET', `/projects/${legacyRestored.id}/documents/${oldDoc}/revisions`);
  assert.ok(legacyHistory.some(r => r.label === '旧定稿'), 'e：旧包版本链完整');
  console.log('通过：e 真 1.2.3 旧格式 .twbook 在 1.3.0 校验+导入成功（正文与版本链完整）');

  assert.equal(cur.uncaught.length, 0, `1.3.0 全程未捕获异常：${JSON.stringify(cur.uncaught)}`);
  console.log('QA 1.3.0 GC/包 独立边界 a/b/c/e 全部通过');
  success = true;
} finally {
  for (const s of sessions) await s.close().catch(() => {});
  if (!success) console.error('未完成（保留隔离目录供检查）');
  else {
    for (const s of sessions) {
      try { (await import('node:fs')).rmSync(s.temporary, { recursive: true, force: true }); } catch { /* WebView 可能占用 */ }
    }
    console.log('隔离目录已清理');
  }
}
process.exit(success ? 0 : 1);