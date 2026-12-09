// QA 1.4.0 版本对比·字级差异标识 实机核验（CDP，双隔离铁律）：
//   1. 改动行内：成对替换左右都黄（.diff-ch-replace）、纯增绿（.diff-ch-insert）、
//      纯删红划线（.diff-ch-delete）；未变的字无行内标记
//   2. 行底色维持既有方案：整行删红删除线 / 整行增绿 / 改动行黄底
//   3. emoji 按码点整字符标记；超长行（>2000 码点）退化整行黄底无行内 span
//   4. 分镜摘要行（［分镜图］）同样字级 diff
//   5. 统计行口径仍是行级；深浅两主题截图各一张（人工复核可读性）
//
// 双隔离：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER 缺一不可。
// 用法：node tests/qa-diff-inline-140.mjs（截图存 tests/artifacts/diff-inline-140-*.png）
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const artifactsDir = resolve(fileURLToPath(new URL('.', import.meta.url)), 'artifacts');
mkdirSync(artifactsDir, { recursive: true });

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-inline-'));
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
    evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${raw(method)}, path: ${raw(path)}, body: ${raw(body)} })`);
  const visible = selector => evaluate(`Boolean(document.querySelector(${raw(selector)})?.getClientRects().length)`);
  const waitVisible = selector => until(() => visible(selector), `界面未显示 ${selector}`);
  const clickButton = (container, label) => evaluate(`(() => {
    const button = [...document.querySelectorAll(${raw(`${container} button`)})]
      .find(b => b.textContent.trim() === ${raw(label)} && b.getClientRects().length);
    if (!button) return false; button.click(); return true;
  })()`);
  const screenshot = async name => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    const path = join(artifactsDir, `diff-inline-140-${name}.png`);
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

  // —— 造数据：小说项目 + 分镜摘要用 animation 项目各一（IPC 直灌，绕过编辑器输入）——
  // 书架列表只在挂载时拉一次：IPC 建完项目后重载页面让卡片出现
  const project = await ipc('POST', '/projects', { type: 'novel', title: '字级差异核验' });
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
  const finalize = async (id, label) => {
    const gen = (await ipc('GET', `/projects/${pid}/documents/${id}`)).generation;
    return ipc('POST', `/projects/${pid}/documents/${id}/revisions`, { generation: gen, operationId: randomUUID(), label });
  };

  const longLine = '很长'.repeat(1100); // 2200 码点 > 2000 阈值
  // 注意：纯删行与纯增行不能同时出现在中段/错位——行级 LCS + pairChanges 会把
  // 「删块+增块」配对成 change（既有行级行为）。分两章各测一个方向：
  //   第一章末尾纯删一行；第二章末尾纯增一行（离线已验证 kind 序列）。
  const oldLines = [
    '第一段保持不变，作为对照。',
    '今天下雨了，他慢慢地走进房间，把伞放在门口。', // 替换（雨→雪）+ 纯删（慢慢地）
    '出门😀回家，心情不错。',                      // emoji 替换
    longLine + '旧结尾',                           // 超长行退化
    '甲乙丙丁戊己庚辛壬癸',                        // 整行删除（末行）
  ];
  const newLines = [
    '第一段保持不变，作为对照。',
    '今天下雪了，他走进房间，把伞放在门口，抖了抖肩上的雪。', // 替换 + 纯增（尾句）
    '出门😭回家，心情不错。',
    longLine + '新结尾',
  ];
  await putWork(docId, paraDoc(docId, oldLines));
  await finalize(docId, '旧稿');
  await putWork(docId, paraDoc(docId, newLines));
  // 第二章：末尾纯增一行
  const added2 = await ipc('POST', `/projects/${pid}/documents`, { title: '纯增章', groupId: details.groups[0]?.id ?? null });
  const docId2 = added2.id ?? added2.document?.id ?? added2;
  await putWork(docId2, paraDoc(docId2, ['第二章基线内容。']));
  await finalize(docId2, '二章旧稿');
  await putWork(docId2, paraDoc(docId2, ['第二章基线内容。', '子丑寅卯辰巳午未申酉']));
  console.log('通过：两章新旧版本落库（定稿 + 当前工作稿）');

  // —— 进入写作窗（书架点卡片；先重载让 IPC 新建的项目进列表）——
  await send('Page.reload');
  await waitVisible('.bookshelf');
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('字级差异核验'))`), '书架未列出新项目');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('字级差异核验')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await until(() => evaluate(`document.querySelector('.editor-content .ProseMirror')?.textContent.includes('抖了抖肩上的雪')`), '当前稿未加载');

  // —— 打开版本面板 → 对比版本（默认左=当前工作稿，右=最新定稿「旧稿」）——
  await evaluate(`[...document.querySelectorAll('.rail-btn')].find(b => b.title === '版本').click()`);
  await waitVisible('.rev-top');
  assert.equal(await clickButton('.rev-top', '对比版本'), true, '找不到对比版本按钮');
  await waitVisible('.rev-cmp-cols');
  await until(() => evaluate(`Boolean(document.querySelector('.rev-cmp-cols .diff-ch-replace'))`), '未渲染字级替换 span');
  console.log('通过：对比视图渲染字级 span');

  // —— DOM 断言：三色 span 内容精确匹配 ——
  const dump = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('.rev-cmp-cols .dc-row')];
    return rows.map(el => ({
      cls: el.className,
      text: el.textContent,
      spans: [...el.querySelectorAll('span')].map(s => ({ cls: s.className, text: s.textContent })),
      strike: getComputedStyle(el).textDecorationLine,
    }));
  })()`);
  // 找包含指定文本的行（side: 0=左 1=右，grid 两列交错）
  const rowWith = (text, side) => dump.filter((_, i) => i % 2 === side).find(r => r.text.includes(text));
  const spanOf = (row, cls) => row.spans.filter(s => s.cls === cls).map(s => s.text);

  // 1) 替换：左（当前稿）「雪」黄、右（旧稿）「雨」黄
  const changeL = rowWith('今天下雪了', 0);
  const changeR = rowWith('今天下雨了', 1);
  assert.ok(changeL && changeR, '改动行两侧都在');
  assert.ok(changeL.cls.includes('dc-change') && changeR.cls.includes('dc-change'), '改动行两侧仍黄底');
  assert.deepEqual(spanOf(changeL, 'diff-ch-replace'), ['雪'], '左侧替换字应为「雪」');
  assert.deepEqual(spanOf(changeR, 'diff-ch-replace'), ['雨'], '右侧替换字应为「雨」');
  // 2) 方向约定与行级完全一致（diff 方向 = 左→右）：只在左出现的字 = delete
  //    红划线挂左侧（同行级 dc-del），只在右出现的字 = insert 绿挂右侧（同 dc-add）。
  //    左=当前稿多了尾句 → 左侧红划线「，抖了抖肩上的雪」；
  //    右=旧稿多了「慢慢地」 → 右侧绿「慢慢地」。
  assert.deepEqual(spanOf(changeL, 'diff-ch-delete'), ['，抖了抖肩上的雪'], '左侧独有文字应红划线');
  assert.deepEqual(spanOf(changeR, 'diff-ch-insert'), ['慢慢地'], '右侧独有文字应绿');
  const delSpanStyle = await evaluate(`(() => {
    const s = [...document.querySelectorAll('.rev-cmp-cols .diff-ch-delete')][0];
    return s ? getComputedStyle(s).textDecorationLine : null;
  })()`);
  assert.equal(delSpanStyle, 'line-through', '纯删 span 应有删除线');
  // 未变的字无行内标记：span 文本拼起来 ≠ 整行（equal 部分是裸文本）
  assert.ok(changeL.spans.reduce((n, s) => n + s.text.length, 0) < changeL.text.length, '未变字不应被 span 包裹');
  console.log('通过：替换黄（双侧）/ 纯增绿 / 纯删红划线，未变字无标记');

  // 3) emoji 整码点
  const emojiL = rowWith('出门😭回家', 0);
  const emojiR = rowWith('出门😀回家', 1);
  assert.deepEqual(spanOf(emojiL, 'diff-ch-replace'), ['😭'], 'emoji 替换应整码点（左）');
  assert.deepEqual(spanOf(emojiR, 'diff-ch-replace'), ['😀'], 'emoji 替换应整码点（右）');
  console.log('通过：emoji 按码点整字符标记');

  // 4) 超长行退化：仍是 dc-change 黄底，但无任何行内 span
  const longL = rowWith('新结尾', 0);
  const longR = rowWith('旧结尾', 1);
  assert.ok(longL.cls.includes('dc-change') && longR.cls.includes('dc-change'), '超长改动行仍黄底');
  assert.equal(longL.spans.length, 0, '超长行左侧不应有字级 span');
  assert.equal(longR.spans.length, 0, '超长行右侧不应有字级 span');
  console.log('通过：超长行（2200 码点）退化整行黄底');

  // 5) 整行增删维持行级既有语义：kind=add 恒绿底挂右列、kind=del 恒红划线挂左列
  //    （sideClass 按 kind 不按文本在哪侧——这是 1.3.0 起的既有行为，本任务不改）。
  //    左=当前稿比右=旧稿少末行 → 行级判 add → 旧稿文字显示在右列绿底。
  const soloRow = rowWith('甲乙丙丁戊己庚辛壬癸', 1);
  assert.ok(soloRow, `右列应有单侧行：${JSON.stringify(dump.map(r => [r.cls, r.text.slice(0, 18)]))}`);
  assert.ok(soloRow.cls.includes('dc-add'), '单侧行仍绿底（kind=add 既有语义）');
  assert.equal(soloRow.spans.length, 0, '单侧行不应有字级 span');
  const gapRow = dump.find(r => r.cls.includes('dc-gap'));
  assert.ok(gapRow, '对侧应有 dc-gap 占位');
  // 6) 统计口径仍是行级（改动 3 行：正文 / emoji / 超长；单侧 1 行）
  const stat = await evaluate(`document.querySelector('.rev-cmp-stat')?.textContent ?? ''`);
  assert.ok(stat.includes('改动 3 行'), `统计应含「改动 3 行」：${stat}`);
  assert.ok(stat.includes('新增 1 行'), `单侧行统计口径不变：${stat}`);
  console.log('通过：整行单侧行级方案不变、统计口径不变');

  // —— 浅色主题截图（1.7.0 #14：浅色 = 默认套 default）——
  await evaluate(`document.documentElement.dataset.theme = 'default'`);
  await sleep(200);
  await screenshot('light');

  // —— 深色主题：走真实入口（顶栏背景面板 → 主题下拉「溟夜」），再截图 ——
  await evaluate(`[...document.querySelectorAll('button.tb')].find(b => b.title.startsWith('背景')).click()`);
  await until(() => evaluate(`!!document.querySelector('.tw-bg-theme-select')`), '背景面板未打开');
  await evaluate(`(() => {
    const el = document.querySelector('.tw-bg-theme-select');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, 'deep-night');
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(() => evaluate(`document.documentElement.dataset.theme === 'deep-night'`), '未切到溟夜');
  await evaluate(`[...document.querySelectorAll('.tw-icon-btn')].find(b => b.title === '关闭')?.click()`);
  await sleep(200);
  // 深色下三色 span 计算样式仍非透明（可读性由截图人工复核）
  const darkColors = await evaluate(`(() => {
    const pick = cls => { const s = document.querySelector('.rev-cmp-cols .' + cls); return s ? getComputedStyle(s).backgroundColor : null; };
    return { replace: pick('diff-ch-replace'), insert: pick('diff-ch-insert'), del: pick('diff-ch-delete') };
  })()`);
  for (const [k, v] of Object.entries(darkColors)) assert.ok(v && v !== 'rgba(0, 0, 0, 0)', `深色主题 ${k} 底色应可见：${v}`);
  await screenshot('dark');
  console.log('通过：深浅两主题截图完成，三色 span 底色均可见');

  // —— 第二章：反向单侧行（左=当前稿多一行 → kind=del）仍红划线挂左列 ——
  await evaluate(`[...document.querySelectorAll('.tree-doc')].find(el => el.textContent.includes('纯增章')).click()`);
  await until(() => evaluate(`document.querySelector('.editor-content .ProseMirror')?.textContent.includes('第二章基线内容')`), '未切到纯增章');
  // 版本面板切章后仍开着（HistoryPanel 只重置对比态不卸载）：没开才点侧边栏
  if (!(await visible('.rev-top'))) {
    await evaluate(`[...document.querySelectorAll('.rail-btn')].find(b => b.title === '版本').click()`);
  }
  await waitVisible('.rev-top');
  assert.equal(await clickButton('.rev-top', '对比版本'), true);
  await waitVisible('.rev-cmp-cols');
  const addDump = await evaluate(`[...document.querySelectorAll('.rev-cmp-cols .dc-row')].map(el => ({ cls: el.className, text: el.textContent, spans: el.querySelectorAll('span').length, strike: getComputedStyle(el).textDecorationLine }))`);
  const delRow = addDump.filter((_, i) => i % 2 === 0).find(r => r.text.includes('子丑寅卯辰巳午未申酉'));
  assert.ok(delRow && delRow.cls.includes('dc-del') && delRow.strike === 'line-through', `反向单侧行仍红底删除线挂左列：${JSON.stringify(delRow)}`);
  assert.equal(delRow.spans, 0, '单侧行不应有字级 span');
  const stat2 = await evaluate(`document.querySelector('.rev-cmp-stat')?.textContent ?? ''`);
  assert.ok(stat2.includes('删除 1 行'), `删除统计口径不变：${stat2}`);
  console.log('通过：反向单侧行（第二章）红删除线与统计口径不变');

  // —— 分镜摘要行同样字级 diff（animation 项目，［分镜图］行）——
  const anim = await ipc('POST', '/projects', { type: 'animation', title: '分镜字级核验' });
  const aid = anim.id;
  const adetails = await ipc('GET', `/projects/${aid}`);
  const cut = adetails.documents[0].id;
  const aput = async doc => {
    const gen = (await ipc('GET', `/projects/${aid}/documents/${cut}`)).generation;
    await ipc('PUT', `/projects/${aid}/documents/${cut}/work`, { generation: gen, operationId: randomUUID(), document: doc });
  };
  const afinal = async label => {
    const gen = (await ipc('GET', `/projects/${aid}/documents/${cut}`)).generation;
    await ipc('POST', `/projects/${aid}/documents/${cut}/revisions`, { generation: gen, operationId: randomUUID(), label });
  };
  const sbDoc = asset => ({
    schema_version: 1, document_id: cut,
    nodes: [
      { id: 'picture', type: 'storyboard_picture', attrs: { asset }, content: [] },
      { id: 'c1', type: 'paragraph', content: [{ text: '镜头说明保持不变' }] },
      { id: 'duration', type: 'storyboard_duration', attrs: { in: '00:01', out: '00:04' }, content: [] },
    ],
  });
  await aput(sbDoc('old-shot.webp'));
  await afinal('旧分镜');
  await aput(sbDoc('new-shot.webp'));
  // 回书架打开动画项目：App 的 tab-pane 常驻不卸载，书架列表只在挂载时拉一次，
  // IPC 新建的项目必须 Page.reload 重新挂载才会出现（reload 后回最近作品标签）
  await send('Page.reload');
  await until(() => evaluate(`Boolean(document.querySelector('.tab-home'))`), '重载后无主页标签');
  await evaluate(`document.querySelector('.tab-home').click()`);
  await waitVisible('.bookshelf');
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('分镜字级核验'))`), '书架未列出动画项目');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('分镜字级核验')).click()`);
  // 分镜章编辑器在 .sb-card 内。App 多标签 pane 常驻，querySelector 会命中
  // 隐藏 pane 的同名节点——可见性判定必须限定在「可见 tab-pane」作用域内。
  const visibleInPane = selector => evaluate(`(() => {
    const pane = [...document.querySelectorAll('.tab-pane')].find(p => p.getClientRects().length);
    return Boolean(pane?.querySelector(${raw(selector)})?.getClientRects().length);
  })()`);
  await until(() => visibleInPane('.sb-card .editor-content .ProseMirror'), '分镜章编辑器未出现', 12000);
  // 后续操作全部限定在可见 pane 内（旧作品标签 pane 常驻，全局选择器会误点隐藏节点）
  const paneClick = (selector, filter) => evaluate(`(() => {
    const pane = [...document.querySelectorAll('.tab-pane')].find(p => p.getClientRects().length);
    const el = [...pane.querySelectorAll(${raw(selector)})].find(${filter});
    if (!el) return false; el.click(); return true;
  })()`);
  if (!(await visibleInPane('.rev-top'))) {
    assert.equal(await paneClick('.rail-btn', `b => b.title === '版本'`), true);
  }
  await until(() => visibleInPane('.rev-top'), '分镜章版本面板未打开');
  assert.equal(await paneClick('.rev-top button', `b => b.textContent.trim() === '对比版本'`), true);
  await until(() => visibleInPane('.rev-cmp-cols'), '分镜章对比视图未出现');
  const sbSpans = await evaluate(`(() => {
    const pane = [...document.querySelectorAll('.tab-pane')].find(p => p.getClientRects().length);
    const rows = [...pane.querySelectorAll('.rev-cmp-cols .dc-row')].filter(el => el.textContent.includes('分镜图'));
    return rows.map(el => ({ cls: el.className, text: el.textContent, spans: [...el.querySelectorAll('span')].map(s => ({ cls: s.className, text: s.textContent })) }));
  })()`);
  assert.ok(sbSpans.length >= 2, `分镜摘要行应两侧都在：${JSON.stringify(sbSpans)}`);
  // 字级 LCS 会保留公共子串「-shot.webp」，替换段恰是「new」/「old」——正是期望的精准定位
  const sbReplace = sbSpans.flatMap(r => r.spans.filter(s => s.cls === 'diff-ch-replace').map(s => s.text));
  assert.ok(sbReplace.includes('new') && sbReplace.includes('old'), `分镜图行应精准替换 new/old：${JSON.stringify(sbSpans)}`);
  await screenshot('storyboard-dark');
  console.log('通过：分镜摘要行（［分镜图］）同样字级 diff');

  assert.equal(uncaught.length, 0, `全程未捕获异常：${JSON.stringify(uncaught)}`);
  console.log('QA 1.4.0 字级差异标识实机核验全部通过');
  success = true;
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
  await sleep(600);
  const isolated = relative(resolve(tmpdir()), resolve(temporary));
  if (success && /^taleweaver-qa140-inline-[^\\/]+$/.test(isolated)) {
    try { rmSync(temporary, { recursive: true, force: true }); } catch { /* WebView 占用 */ }
    console.log('隔离目录已清理');
  } else console.error('保留隔离目录供检查:', temporary);
}
process.exit(success ? 0 : 1);
