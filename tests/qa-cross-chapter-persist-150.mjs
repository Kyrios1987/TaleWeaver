// QA 独立深挖（qa-140 / 1.5.0）：跨章伏笔回收后，**本章填坑标记是否落盘**。
//
// 起因：复跑 tests/qa-foreshadow-recover-140.mjs 在第 7 段末尾断言失败：
//   AssertionError: 跨章回收前本章未先落盘（第 429 行）
//   —— 跨章回收已写回别章（第一章埋坑 resolved=true / recoveredDoc 正确），
//      但本章（第二章）工作稿里查不到 "recovery":true。
//
// 代码线索（只读，未改）：Writer.tsx recoverForeshadow 跨章分支
//   1927  const localSaved = await flushSave();          // 先落本章（此时还没打填坑标记）
//   1933  fillEditor.commands.command(tr => {
//   1936    tr.addMark(...recovery:true...);
//   1937    tr.setMeta("addToHistory", false);           // ← 1.5.0 新增：防半截配对
//   1938  })
//   1945  await api.loadWork / saveWork(别章)            // 之后不再 flush 本章
//   怀疑：addToHistory:false 之外，这笔 tr 是否还会触发 onUpdate → scheduleSave？
//   若不触发，本章填坑标记就只在内存，切章 / 关窗可能丢。
//
// 本脚本按时间线逐点取磁盘真值（后端 GET + generation），区分三种情形：
//   ① 立刻落盘（正常）
//   ② 防抖后落盘（可接受，只是慢）
//   ③ 静置不落、但切章 / 关标签时落盘（兜底可用，仍属延迟风险）
//   ④ 切章 / 关标签 / 重开后都没有 → **用户可感知的数据丢失（真缺陷）**
//
// 双隔离铁律：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER。
// 用法：node tests/qa-cross-chapter-persist-150.mjs [exe]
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
const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-cross-'));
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
    const file = join(artifactsDir, `cross-chapter-persist-150-${name}.png`);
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

  const proj = await ipc('POST', '/projects', { type: 'novel', title: '跨章落盘深挖150' });
  const pid = proj.id;
  const det = await ipc('GET', `/projects/${pid}`);
  const ch1 = det.documents[0].id;
  // 追加第二章
  const newDoc = await ipc('POST', `/projects/${pid}/documents`, { title: '第二章', groupId: det.documents[0].group_id });
  const ch2 = newDoc.id;
  const FID = randomUUID();
  const BURY = '祖传玉佩';
  const FILL = '玉佩终于交还到了主人手里';

  // 第一章：埋坑（foreshadow，未回收）
  const g1 = (await ipc('GET', `/projects/${pid}/documents/${ch1}`)).generation;
  await ipc('PUT', `/projects/${pid}/documents/${ch1}/work`, {
    generation: g1, operationId: randomUUID(),
    document: {
      schema_version: 1, document_id: ch1,
      nodes: [{ id: 'p0', type: 'paragraph', content: [
        { text: '他摸了摸怀里的' },
        { text: BURY, marks: [{ type: 'foreshadow', attrs: { id: FID, resolved: false, recovery: false, recoveredDoc: '', recoveredText: '' } }] },
        { text: '，眼神一暗。' },
      ] }],
    },
  });
  // 第二章：填坑句（先不打标记，等右键回收）
  const g2 = (await ipc('GET', `/projects/${pid}/documents/${ch2}`)).generation;
  await ipc('PUT', `/projects/${pid}/documents/${ch2}/work`, {
    generation: g2, operationId: randomUUID(),
    document: { schema_version: 1, document_id: ch2, nodes: [{ id: 'p0', type: 'paragraph', content: [{ text: `${FILL}。` }] }] },
  });
  await send('Page.reload');
  await until(() => evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.bookshelf, .tab-home'))`), '重载未就绪');
  if (await visible('.tab-home')) await evaluate(`document.querySelector('.tab-home').click()`);
  await waitVisible('.bookshelf');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('跨章落盘深挖150')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await sleep(1200);

  /** 磁盘真值：某章工作稿里指定 id 的 foreshadow 标记（按 recovery 分流）+ generation */
  const diskState = async docId => {
    const w = await ipc('GET', `/projects/${pid}/documents/${docId}`);
    const runs = (w.document.nodes ?? []).flatMap(n => (Array.isArray(n.content) ? n.content : []));
    const ms = runs.flatMap(r => (r.marks ?? [])
      .filter(m => m.type === 'foreshadow' && m.attrs?.id === FID)
      .map(m => ({ text: r.text, recovery: m.attrs.recovery === true, resolved: m.attrs.resolved === true, recoveredDoc: m.attrs.recoveredDoc ?? '', recoveredText: m.attrs.recoveredText ?? '' })));
    return { generation: w.generation, fill: ms.find(m => m.recovery) ?? null, bury: ms.find(m => !m.recovery) ?? null };
  };
  /** DOM 真值：当前章编辑器里的 recovery 标记 */
  const domFill = () => evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    if (!ed) return null;
    return [...ed.querySelectorAll('span[data-mark="foreshadow"]')]
      .map(el => ({ text: el.textContent, recovery: el.getAttribute('data-recovery'), resolved: el.getAttribute('data-resolved') }));
  })()`);
  const selectText = needle => evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus({ preventScroll: true });
    const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const i = n.textContent.indexOf(${raw(needle)});
      if (i === -1) continue;
      const range = document.createRange();
      range.setStart(n, i); range.setEnd(n, i + ${raw(needle)}.length);
      const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
      if (!sel.toString()) return false;
      const r = range.getBoundingClientRect();
      n.parentElement.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, buttons: 2,
        clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2) }));
      return true;
    }
    return false;
  })()`);

  // 切到第二章
  assert.ok(await evaluate(`(() => {
    const r = [...document.querySelectorAll('.tree-doc')].find(x => x.querySelector('.tree-doc-name')?.textContent === '第二章');
    if (!r) return false; r.click(); return true;
  })()`), '左树找不到第二章');
  await until(async () => (await evaluate(`document.querySelector('.editor-content .ProseMirror')?.textContent ?? ''`)).includes(FILL), '未切到第二章', 10000);
  await sleep(800);
  const before = await diskState(ch2);
  console.log(`T0 回收前第二章磁盘：${JSON.stringify(before)}`);

  // 右键 → 伏笔回收 → 点第一章的坑（点列表项即确认）
  assert.ok(await selectText(FILL), '造选区失败');
  await until(() => visible('.em-menu'), '右键菜单未出现');
  assert.ok(await evaluate(`(() => {
    const b = [...document.querySelectorAll('.em-menu .em-item')].find(x => x.textContent.includes('伏笔回收'));
    if (!b || b.disabled) return false; b.click(); return true;
  })()`), '「伏笔回收」不可点');
  const picker = await until(() => evaluate(`(() => {
    const p = document.querySelector('.tw-fspick');
    if (!p || !p.getClientRects().length) return null;
    return { items: [...p.querySelectorAll('.tw-fspick-item')].map(x => x.textContent) };
  })()`), '回收弹窗未打开');
  console.log(`回收弹窗待选项=${JSON.stringify(picker.items)}`);
  await evaluate(`document.querySelector('.tw-fspick-item').click()`);
  await until(async () => !(await visible('.tw-fspick')), '点选后弹窗未关闭');

  // T1：即时（DOM 应有，磁盘可能还没）
  const t1Dom = await domFill();
  const t1Disk = await diskState(ch2);
  const t1Other = await diskState(ch1);
  console.log(`T1 即时：DOM=${JSON.stringify(t1Dom)}；第二章磁盘=${JSON.stringify(t1Disk)}；第一章磁盘=${JSON.stringify(t1Other)}`);
  await shot('t1-immediate');

  // T2：静置 2.5s（远超 400ms 保存防抖 + 350ms automark）
  await sleep(2500);
  const t2Disk = await diskState(ch2);
  console.log(`T2 静置 2.5s 后第二章磁盘=${JSON.stringify(t2Disk)}`);
  await shot('t2-after-idle');

  // T3：在本章继续打字（触发一次正常的 onUpdate → scheduleSave）。
  // 注意：光标落在段末时，PM 的 storedMarks 可能让新字继承相邻的 foreshadow mark，
  // 那属于「段末追加继承标记」的既有编辑器行为，会干扰本脚本对 fill.text 的判读。
  // 所以这里**新起一段**再打字，与填坑句物理隔开，避免误判成「标记漂移」。
  // 探针铁律（本轮踩坑）：回收确认后 **PM 选区仍停在填坑句上（非折叠）**。
  // 只 collapse DOM Range 不会同步到 PM，随后按 Enter 会把整句选区替换掉，
  // 造成「正文丢失」的假红。必须先在**同一次 evaluate 内**造一个真正折叠的
  // DOM 选区并让 PM 同步（用 selection.collapse 到末段末字符之后），再断言 collapsed。
  // PM 会把 DOM 选区拉回自己的 state.selection，光造 DOM Range 无效。
  // 可靠办法：用**真实键盘 End / ArrowRight**（CDP Input）让 PM 自己把选区折叠到行尾。
  await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus({ preventScroll: true });
  })()`);
  for (const k of [{ key: 'End', code: 'End', vk: 35 }, { key: 'ArrowRight', code: 'ArrowRight', vk: 39 }]) {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk });
    await sleep(200);
  }
  const collapsedOk = await evaluate(`window.getSelection().isCollapsed`);
  console.log(`T3 真实键盘折叠选区=${collapsedOk}`);
  await sleep(300);
  // 记录按键前的 DOM 选区与正文，便于判断 Enter 是否把整段选掉了
  const preEnter = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    const sel = window.getSelection();
    return { text: ed.textContent, selText: sel.toString(), collapsed: sel.isCollapsed, paras: ed.children.length };
  })()`);
  console.log(`T3 Enter 前=${JSON.stringify(preEnter)}`);
  assert.ok(preEnter.collapsed, `T3 选区未折叠，Enter 会替换正文（探针问题）：${JSON.stringify(preEnter)}`);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await sleep(300);
  const postEnter = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    const sel = window.getSelection();
    return { text: ed.textContent, selText: sel.toString(), collapsed: sel.isCollapsed, paras: ed.children.length };
  })()`);
  console.log(`T3 Enter 后=${JSON.stringify(postEnter)}`);
  await evaluate(`document.execCommand('insertText', false, '新段落打字。')`);
  await sleep(2000);
  const t3Disk = await diskState(ch2);
  const t3All = await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    return [...ed.querySelectorAll('span[data-mark="foreshadow"]')].map(el => ({ text: el.textContent, recovery: el.getAttribute('data-recovery') }));
  })()`);
  const t3Text = await evaluate(`document.querySelector('.editor-content .ProseMirror')?.textContent ?? null`);
  const t3DiskText = (await ipc('GET', `/projects/${pid}/documents/${ch2}`)).document.nodes.map(n => (n.content ?? []).map(r => r.text ?? '').join('')).join('\\n');
  console.log(`T3 新段落打字后磁盘=${JSON.stringify(t3Disk)}；DOM 全部 foreshadow=${JSON.stringify(t3All)}`);
  console.log(`T3 正文 DOM=${JSON.stringify(t3Text)}`);
  console.log(`T3 正文磁盘=${JSON.stringify(t3DiskText)}；原填坑句仍在=${t3DiskText.includes(FILL)}`);

  // T4：切回第一章（触发 flushSave），再查第二章
  assert.ok(await evaluate(`(() => {
    const r = [...document.querySelectorAll('.tree-doc')].find(x => x.querySelector('.tree-doc-name')?.textContent === '第一章');
    if (!r) return false; r.click(); return true;
  })()`), '切回第一章失败');
  await sleep(2000);
  const t4Disk = await diskState(ch2);
  console.log(`T4 切章后第二章磁盘=${JSON.stringify(t4Disk)}`);
  await shot('t4-after-switch');

  // T5：切回第二章看 DOM 是否还在（内存有没有丢）
  assert.ok(await evaluate(`(() => {
    const r = [...document.querySelectorAll('.tree-doc')].find(x => x.querySelector('.tree-doc-name')?.textContent === '第二章');
    if (!r) return false; r.click(); return true;
  })()`));
  await sleep(1800);
  const t5Dom = await domFill();
  const t5Disk = await diskState(ch2);
  console.log(`T5 切回第二章：DOM=${JSON.stringify(t5Dom)}；磁盘=${JSON.stringify(t5Disk)}`);

  // T6：关标签 → 重开（最终幸存判定）
  await evaluate(`document.querySelector('.tab-item.active .tab-close')?.click()`);
  await sleep(1500);
  const t6Disk = await diskState(ch2);
  console.log(`T6 关标签后第二章磁盘=${JSON.stringify(t6Disk)}`);
  // 关标签后可能停在书架 / 主页（左树不在），必须先确保回到写作视图再点章
  const backToWriter = await evaluate(`(() => {
    if (document.querySelector('.tab-home')?.getClientRects().length) { document.querySelector('.tab-home').click(); return 'home'; }
    return document.querySelector('.tree-doc') ? 'writer' : 'unknown';
  })()`);
  console.log(`T6 关标签后视图=${backToWriter}`);
  await sleep(1200);
  if (await visible('.bookshelf')) {
    await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('跨章落盘深挖150'))?.click()`);
    await waitVisible('.editor-content .ProseMirror');
    await sleep(1200);
  }
  const clickedCh2 = await evaluate(`(() => {
    const r = [...document.querySelectorAll('.tree-doc')].find(x => x.querySelector('.tree-doc-name')?.textContent === '第二章');
    if (!r) return false; r.click(); return true;
  })()`);
  console.log(`T6 重开点第二章=${clickedCh2}`);
  // 重开必须等正文真的加载出来再读 DOM，否则 null 是「还没加载」的假红
  await until(async () => (await evaluate(`document.querySelector('.editor-content .ProseMirror')?.textContent ?? ''`)).includes(FILL), 'T6 重开第二章正文未加载', 12000).catch(() => null);
  await sleep(1500);
  const t6Text = await evaluate(`document.querySelector('.editor-content .ProseMirror')?.textContent ?? null`);
  const t6Dom = await domFill();
  console.log(`T6 重开第二章正文=${JSON.stringify(t6Text)}；DOM 标记=${JSON.stringify(t6Dom)}`);
  await shot('t6-after-reopen');

  const persistedEarly = Boolean(t1Disk.fill || t2Disk.fill);
  const persistedByType = Boolean(t3Disk.fill);
  const persistedBySwitch = Boolean(t4Disk.fill || t5Disk.fill);
  // 幸存判定：磁盘有 recovery 标记 + 重开 DOM 有 recovery 标记。
  // 另单独记「标记文字是否仍等于填坑句」——T3 观察到 fill.text 变成了新打的字，
  // 需要区分「标记整体丢失」与「标记范围漂移到了别的文字上」。
  const survivedReopen = Boolean(t6Disk.fill) && Boolean((t6Dom ?? []).some(x => x.recovery === 'true'));
  const fillTextIntact = t6Disk.fill?.text === FILL;
  console.log(`补充取证：磁盘 fill.text=${JSON.stringify(t6Disk.fill?.text)}；应等于填坑句「${FILL}」=${fillTextIntact}`);
  console.log(`  T2 时 fill.text=${JSON.stringify(t2Disk.fill?.text)}；T3 打字后 fill.text=${JSON.stringify(t3Disk.fill?.text)}`);
  const otherOk = Boolean(t1Other.bury?.resolved);

  console.log('');
  console.log(`判定汇总：别章埋坑写回=${otherOk}；即时/防抖内落盘=${persistedEarly}；打字后落盘=${persistedByType}；切章后落盘=${persistedBySwitch}；关标签+重开幸存=${survivedReopen}`);
  const verdict = survivedReopen ? (persistedEarly ? 'PASS' : 'PASS(延迟落盘)') : 'FAIL(数据丢失)';
  console.log(`结论：${verdict}`);
  if (!persistedEarly) {
    console.log('  ↑ 说明：跨章回收本章填坑标记未在保存防抖窗口内落盘（Writer.tsx:1933-1939 的 tr 设了 addToHistory:false，');
    console.log('    该笔改动之后没有再 flushSave）。若最终切章/关窗能兜住，属延迟风险；若兜不住即用户可感知丢数据。');
  }
  console.log(`前端未捕获异常=${JSON.stringify(errors.slice(0, 3))}`);
  assert.ok(otherOk, '跨章回收未写回别章埋坑（更严重的问题）');
  assert.ok(survivedReopen, '跨章回收本章填坑标记在关标签+重开后丢失（用户可感知数据丢失）');
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  app.kill();
  await sleep(500);
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* 占用时忽略 */ }
  console.log('隔离目录已清理');
}