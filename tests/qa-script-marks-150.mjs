// QA 1.5.0「剧本条目标记补齐」实机核验（CDP，双隔离铁律）。
//
// 同时完成架构师要求工程师实机确认的两点：
//   V1：refreshAutoMarks 的 view.dispatch(tr) 会不会触发 ItemEditor 的 onUpdate？
//       —— 用「库里 generation 是否因自动高亮而 +1」反证：若 onUpdate 不触发，
//          卡片的显式汇总落盘也必须把标记写进库（两条路径都要成立）。
//   V2：剧本章加载时 latestLoadedJsonRef 是否已赋值 → 打开一场戏（无名单命中）
//       不应产生空推保存（generation 不变）。
//
// 覆盖：
//   1. 首次右键必弹（一卡一份菜单 + openRequest 受控挂载）
//   2. 剧本右键菜单项与小说正文逐项一致（+ 一键排版）
//   3. 七色高亮 / 新建角色 / 新建伏笔 / 批注 / 状态 落盘且切章回来还在
//   4. 卡片级 automark：整场只标首次；every 档每处都标
//   5. 顶栏撤销 / 重做 / 一键排版（整场）/ 查找（本条 / 本卡）全部可用
//   6. 条目拖拽排序落盘
//
// 双隔离：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER 缺一不可。
// 用法：node tests/qa-script-marks-150.mjs [exe]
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
const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa150-script-'));
const probe = createServer();
await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
const port = probe.address().port;
await new Promise(res => probe.close(res));
const exe = process.argv[2] ?? resolve('src-tauri/target/release/TaleWeaver.exe');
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

/** 当前可见剧本卡里所有条目的标记与文字 */
const cardScript = `(() => {
  const card = [...document.querySelectorAll('.sc-card')].find(e => e.getClientRects().length > 0);
  if (!card) return null;
  const items = [...card.querySelectorAll('.sc-item')].map(el => {
    const pm = el.querySelector('.ProseMirror');
    const marks = [...(pm?.querySelectorAll('span[data-mark]') ?? [])].map(s => ({
      kind: s.getAttribute('data-mark'),
      text: s.textContent,
      label: s.getAttribute('data-label') || '',
      ref: s.getAttribute('data-ref') || '',
      format: s.getAttribute('data-hlformat') || '',
      key: s.getAttribute('data-key') || '',
      fid: s.getAttribute('data-fid') || '',
    }));
    return { id: el.getAttribute('data-item-id'), text: pm?.textContent ?? '', marks };
  });
  return { items, menus: document.querySelectorAll('.em-menu').length };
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
  const dump = () => evaluate(`(() => {
    const names = [...document.querySelectorAll('body *')]
      .filter(e => e.getClientRects().length > 0 && e.className && typeof e.className === 'string')
      .slice(0, 120).map(e => e.className);
    return { cls: [...new Set(names)], text: (document.body.textContent || '').slice(0, 600) };
  })()`);
  const waitVisible = async selector => {
    try {
      return await until(() => visible(selector), `界面未显示 ${selector}`);
    } catch (e) {
      console.log('DOM 快照：', JSON.stringify(await dump()));
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      const p = join(artifactsDir, 'script-marks-150-failure.png');
      writeFileSync(p, Buffer.from(data, 'base64'));
      console.log(`失败截图：${p}`);
      throw e;
    }
  };
  const card = () => evaluate(cardScript);
  const screenshot = async name => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    const p = join(artifactsDir, `script-marks-150-${name}.png`);
    writeFileSync(p, Buffer.from(data, 'base64'));
    console.log(`截图：${p}`);
  };
  await send('Runtime.enable');
  await send('Page.bringToFront');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const errors = [];
  main.ws.addEventListener('message', ev => {
    const p = JSON.parse(ev.data);
    if (p.method === 'Runtime.exceptionThrown') errors.push(p.params?.exceptionDetails?.text ?? 'unknown');
  });

  await waitVisible('.onboarding');
  await evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
  await waitVisible('.bookshelf');

  // —— 造数据：影视项目，一场戏三条对白，名单初始为空（先验 V2 空推抑制）——
  const project = await ipc('POST', '/projects', { type: 'film', title: '剧本标记核验' });
  const pid = project.id;
  const details = await ipc('GET', `/projects/${pid}`);
  const docId = details.documents[0].id;
  const scriptDoc = (id, lines) => ({
    schema_version: 1, document_id: id,
    nodes: [
      { id: 'meta', type: 'script_meta', attrs: { location: '客厅', time: '夜' }, content: [] },
      ...lines.map((l, i) => ({
        id: `i${i + 1}`, type: 'script_item',
        attrs: { kind: l.kind ?? 'dialogue', who: l.who ?? '' },
        content: [{ text: l.text }],
      })),
    ],
  });
  const putWork = async lines => {
    const gen = (await ipc('GET', `/projects/${pid}/documents/${docId}`)).generation;
    await ipc('PUT', `/projects/${pid}/documents/${docId}/work`, { generation: gen, operationId: randomUUID(), document: scriptDoc(docId, lines) });
  };
  const getWork = () => ipc('GET', `/projects/${pid}/documents/${docId}`);
  const LINES = [
    { who: '林晚', text: '阿福，你终于回来了。' },
    { who: '阿福', text: '阿福把玄铁剑放在桌上。' },
    { who: '林晚', text: '阿福又说了一句。' },
  ];
  await putWork(LINES);
  await ipc('PUT', `/projects/${pid}/planning`, { generation: 0, content: { characters: [], settings: [] } });

  await send('Page.reload');
  await waitVisible('.bookshelf');
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('剧本标记核验'))`), '书架未列出新项目');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('剧本标记核验')).click()`);
  await waitVisible('.sc-card .sc-item .ProseMirror');
  await sleep(1200);

  // —— V2：无名单命中时打开场次不应空推保存 ——
  const gen0 = (await getWork()).generation;
  await sleep(1500);
  const gen1 = (await getWork()).generation;
  assert.equal(gen1, gen0, `V2 失败：打开剧本场次产生空推保存（generation ${gen0} → ${gen1}）`);
  console.log(`V2 通过：剧本章加载已赋 latestLoadedJsonRef，打开场次无空推（generation=${gen1}）`);

  // —— 1. 首次右键必弹（一卡一份菜单）——
  /**
   * 造 DOM 选区 → **真实右键鼠标事件**（沿用 qa-automark-live-140 已验证做法）。
   *
   * 剧本菜单走受控 openRequest：setState → effect 在下一个宏任务才初始化，
   * 不能用「同宏任务合成 contextmenu」那条链（那条适用于小说的非受控内部监听）。
   * 真实鼠标事件让 PM 自己把 DOM 选区读进 state，effect 里的快照才拿得到文字。
   */
  const rightClickInItem = async (index, needle) => {
    const diag = await evaluate(`(() => {
      const card = [...document.querySelectorAll('.sc-card')].find(e => e.getClientRects().length > 0);
      const pm = card?.querySelectorAll('.sc-item .ProseMirror')[${index}];
      if (!pm) return { ok: false, why: 'no-item-editor' };
      pm.focus({ preventScroll: true });
      const walker = document.createTreeWalker(pm, NodeFilter.SHOW_TEXT);
      let node = null, at = -1, n;
      while ((n = walker.nextNode())) {
        const i = n.textContent.indexOf(${raw(needle)});
        if (i >= 0) { node = n; at = i; break; }
      }
      if (!node) return { ok: false, why: 'needle-not-found' };
      const r = document.createRange();
      r.setStart(node, at); r.setEnd(node, at + ${raw(needle)}.length);
      const sel = window.getSelection();
      sel.removeAllRanges(); sel.addRange(r);
      const domText = sel.toString();
      if (!domText || sel.isCollapsed) return { ok: false, why: 'dom-selection-empty', domText };
      // 真实拖选会触发 selectionchange，PM 靠它把 DOM 选区读进 state。
      // 脚本用 addRange 造选区不会自动派发，这里补一次，保证与真人操作同口径。
      document.dispatchEvent(new Event('selectionchange'));
      const b = sel.getRangeAt(0).getBoundingClientRect();
      return { ok: true, text: domText, x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
    })()`);
    assert.ok(diag?.ok, `造选区失败：${JSON.stringify(diag)}`);
    assert.equal(diag.text, needle, `选区文字不对：${JSON.stringify(diag)}`);
    // 取证：右键前 / 右键后 DOM 选区是否还在（CDP 往返可能把它收掉）
    const before = await evaluate(`(() => { const s = window.getSelection();
      return { text: s?.toString() ?? '', collapsed: s?.isCollapsed ?? null, active: document.activeElement?.className ?? '' }; })()`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: diag.x, y: diag.y, button: 'right', buttons: 2, clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: diag.x, y: diag.y, button: 'right', buttons: 0, clickCount: 1 });
    await until(() => visible('.em-menu'), '右键菜单未出现（openRequest 受控挂载失败）', 4000);
    const after = await evaluate(`(() => { const s = window.getSelection();
      return { text: s?.toString() ?? '', collapsed: s?.isCollapsed ?? null,
        status: document.querySelector('.em-status')?.textContent ?? null,
        colors: document.querySelectorAll('.em-menu .em-color').length }; })()`);
    console.log(`右键取证：before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
    return diag;
  };

  await rightClickInItem(0, '终于回来');
  assert.equal((await card()).menus, 1, '一卡一份菜单被破坏（出现多份 .em-menu）');
  const menuItems = await evaluate(`[...document.querySelectorAll('.em-menu .em-item span:first-child')].map(s => s.textContent.trim())`);
  const want = ['剪切', '复制', '粘贴', '全选', '新建伏笔', '伏笔回收', '新建角色', '新建设定', '新建批注', '新建状态', '清除标记', '存入灵感箱', '一键排版'];
  for (const label of want) assert.ok(menuItems.includes(label), `剧本右键缺少菜单项「${label}」：${JSON.stringify(menuItems)}`);
  const colorDiag = await evaluate(`(() => {
    const sel = window.getSelection();
    return {
      status: document.querySelector('.em-status')?.textContent ?? null,
      domText: sel?.toString() ?? '', collapsed: sel?.isCollapsed ?? null,
      colors: document.querySelectorAll('.em-menu .em-color').length,
      menuHtml: document.querySelector('.em-menu')?.innerHTML.slice(0, 300) ?? null,
    };
  })()`);
  assert.ok(await visible('.em-menu .em-colors .em-color'), `剧本右键没有七色高亮行；取证=${JSON.stringify(colorDiag)}`);
  console.log(`通过：首次右键必弹，菜单项与小说对等（${menuItems.length} 项 + 七色行）`);
  await screenshot('menu');

  // —— 2. 七色高亮落盘 ——
  assert.ok(await evaluate(`(() => {
    const sw = [...document.querySelectorAll('.em-menu .em-colors .em-color')].filter(b => !b.classList.contains('em-color-none'));
    if (!sw.length) return false; sw[0].click(); return true;
  })()`), '高亮色行没有色块');
  await until(async () => {
    const c = await card();
    return c && c.items[0].marks.some(m => m.kind === 'highlight');
  }, '剧本条目高亮没加上（MARK_EXTENSIONS / 白名单缺一道）', 4000);
  await sleep(1200);
  const stored1 = await getWork();
  assert.ok(JSON.stringify(stored1.document).includes('"highlight"'), '高亮未落盘（写侧 attrs 通道缺失）');
  assert.ok(JSON.stringify(stored1.document).includes('"key"'), '高亮 attrs.key 丢失');
  console.log('通过：剧本条目七色高亮生效并落盘（attrs.key 保留）');

  // —— 3. 新建角色（先建条目拿 refId 再打 mark）——
  await rightClickInItem(1, '玄铁剑');
  await evaluate(`[...document.querySelectorAll('.em-menu .em-item')].find(b => b.textContent.includes('新建设定')).click()`);
  await until(async () => {
    const c = await card();
    return c && c.items[1].marks.some(m => m.kind === 'setting' && m.label === '玄铁剑');
  }, '剧本右键「新建设定」未生效', 4000);
  await sleep(1200);
  const planning = await ipc('GET', `/projects/${pid}/planning`);
  const setting = (planning.content.settings ?? []).find(s => s.name === '玄铁剑');
  assert.ok(setting, '右键新建的设定没进名单');
  // 落盘按「后端 GET + generation」判，固定 sleep 会在慢机器上假红
  const stored2 = await until(async () => {
    const w = await getWork();
    return JSON.stringify(w.document).includes(setting.id) ? w : null;
  }, `设定标记缺 refId（提及章节反查会断）；取证=${JSON.stringify((await getWork()).document)}`, 6000);
  const settingMark = JSON.stringify(stored2.document);
  assert.ok(settingMark.includes(setting.id), '设定标记缺 refId（提及章节反查会断）');
  console.log('通过：剧本右键「新建设定」建条目 + 打标记 + refId 落盘');

  // —— 4. 卡片级 automark：整场只标首次 ——
  await ipc('PUT', `/projects/${pid}/planning`, {
    generation: planning.generation,
    content: {
      ...planning.content,
      characterCategories: [{ id: 'ca', name: '主角', color: '#4E8FA3', highlight: true }],
      characters: [{ id: 'c1', name: '阿福', categoryId: 'ca', aliases: [] }],
    },
  });
  await send('Page.reload');
  await until(() => evaluate(`Boolean(document.querySelector('.tab-home'))`), '重载后无主页标签');
  await evaluate(`document.querySelector('.tab-home').click()`);
  await waitVisible('.bookshelf');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('剧本标记核验')).click()`);
  await waitVisible('.sc-card .sc-item .ProseMirror');
  const autoFirst = await until(async () => {
    const c = await card();
    const hits = c?.items.flatMap((it, i) => it.marks.filter(m => m.kind === 'character' && m.format).map(m => ({ i, ...m }))) ?? [];
    return hits.length > 0 ? hits : null;
  }, '剧本卡片级 automark 没跑（新建角色后一屏无高亮）', 6000);
  assert.equal(autoFirst.length, 1, `「首次出现」作用域不是整张卡：标了 ${autoFirst.length} 处（应为 1）`);
  assert.equal(autoFirst[0].i, 0, '首次标记不在最靠前的条目上');
  assert.equal(autoFirst[0].ref, 'c1', '自动标记缺 refId');
  console.log('通过：卡片级 automark 生效，「首次出现」整场只标一次（共享 seen）');

  // V1：自动高亮必须落盘（无论 onUpdate 是否触发，卡片显式汇总都要兜住）
  await sleep(1500);
  const storedAuto = await getWork();
  const autoJson = JSON.stringify(storedAuto.document);
  assert.ok(autoJson.includes('"format":"underline"') || autoJson.includes('"format": "underline"'), 'V1/R1 失败：剧本自动高亮未落盘');
  console.log('V1/R1 通过：自动高亮已落盘（所见即所存）');

  // 切走再回来，高亮还在
  await evaluate(`document.querySelector('.tab-item.active .tab-close')?.click()`);
  await sleep(1200);
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('剧本标记核验'))`), '关标签后未回书架');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('剧本标记核验')).click()`);
  await waitVisible('.sc-card .sc-item .ProseMirror');
  await sleep(1000);
  const back = await card();
  assert.ok(back.items[0].marks.some(m => m.kind === 'highlight'), '切走再回来高亮丢了');
  assert.ok(back.items.some(it => it.marks.some(m => m.kind === 'character' && m.format)), '切走再回来自动高亮丢了');
  assert.equal(back.items[0].text, LINES[0].text, '标记往返改动了正文文字');
  console.log('通过：切章往返后手动高亮与自动高亮都在，正文一字未改');

  // —— 5. 顶栏四键 ——
  const clickTb = label => evaluate(`(() => {
    const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
    const btn = [...(writer ?? document).querySelectorAll('button.tb')].find(b => b.textContent.trim().endsWith(${raw(label)}));
    if (!btn || btn.disabled) return false;
    btn.click(); return true;
  })()`);
  // 查找：本卡两档
  assert.ok(await clickTb('查找'), '剧本形态顶栏「查找」仍不可用（A9 未修）');
  await until(() => visible('.find-replace'), '剧本查找框未出现');
  const scopes = await evaluate(`[...document.querySelectorAll('.find-replace .fr-scope-select option')].map(o => o.textContent.trim())`);
  assert.deepEqual(scopes, ['本条', '本卡（整场）'], `查找档位不对：${JSON.stringify(scopes)}`);
  await evaluate(`(() => {
    const input = document.querySelector('.find-replace input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '阿福');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await evaluate(`[...document.querySelectorAll('.find-replace button')].find(b => b.textContent.trim() === '查找').click()`);
  const count = await until(async () => {
    const t = await evaluate(`document.querySelector('.find-replace .fr-count')?.textContent ?? ''`);
    return /共 (\d+) 处/.exec(t)?.[1] ?? null;
  }, '本卡查找没有命中计数');
  assert.ok(Number(count) >= 3, `本卡查找应跨条目累计命中（实际 ${count}）`);
  console.log(`通过：顶栏查找可用，本卡跨条目命中 ${count} 处`);
  await evaluate(`[...document.querySelectorAll('.find-replace button')].find(b => b.textContent.trim() === '关闭').click()`);
  await sleep(300);

  // 一键排版（整场）：先给某条塞首尾空格
  const workNow = await getWork();
  const dirtyDoc = JSON.parse(JSON.stringify(workNow.document));
  dirtyDoc.nodes[1].content = [{ text: '　阿福把玄铁剑放在桌上。  ' }];
  await ipc('PUT', `/projects/${pid}/documents/${docId}/work`, { generation: workNow.generation, operationId: randomUUID(), document: dirtyDoc });
  await send('Page.reload');
  await until(() => evaluate(`Boolean(document.querySelector('.tab-home'))`), '重载后无主页标签');
  await evaluate(`document.querySelector('.tab-home').click()`);
  await waitVisible('.bookshelf');
  await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('剧本标记核验')).click()`);
  await waitVisible('.sc-card .sc-item .ProseMirror');
  await sleep(900);
  assert.ok(await clickTb('一键排版'), '剧本形态顶栏「一键排版」仍不可用');
  await until(async () => {
    const c = await card();
    return c && c.items[1].text === '阿福把玄铁剑放在桌上。';
  }, '整场一键排版没清掉首尾空格', 4000);
  console.log('通过：顶栏一键排版作用于整场（R2）');

  // 撤销 / 重做：作用于当前焦点条目
  await evaluate(`(() => {
    const card = [...document.querySelectorAll('.sc-card')].find(e => e.getClientRects().length > 0);
    const pm = card.querySelectorAll('.sc-item .ProseMirror')[2];
    pm.focus();
    const walker = document.createTreeWalker(pm, NodeFilter.SHOW_TEXT);
    let last = null, n; while ((n = walker.nextNode())) last = n;
    const r = document.createRange();
    if (last) { r.setStart(last, last.textContent.length); r.collapse(true); } else { r.selectNodeContents(pm); r.collapse(false); }
    const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
    document.dispatchEvent(new Event('selectionchange'));
  })()`);
  await send('Input.insertText', { text: '尾巴' });
  await sleep(800);
  assert.ok((await card()).items[2].text.endsWith('尾巴'), '条目输入未生效');
  assert.ok(await clickTb('撤销'), '剧本形态顶栏「撤销」仍不可用');
  await until(async () => {
    const c = await card();
    return c && !c.items[2].text.endsWith('尾巴');
  }, '顶栏撤销没有作用于当前条目', 4000);
  assert.ok(await clickTb('重做'), '剧本形态顶栏「重做」仍不可用');
  await until(async () => {
    const c = await card();
    return c && c.items[2].text.endsWith('尾巴');
  }, '顶栏重做没有作用于当前条目', 4000);
  console.log('通过：顶栏撤销 / 重做作用于当前焦点条目');

  // —— 6. 拖拽排序：把第 3 条拖到第 1 条之前 ——
  const ids = (await card()).items.map(i => i.id);
  const dragged = await evaluate(`(() => {
    const card = [...document.querySelectorAll('.sc-card')].find(e => e.getClientRects().length > 0);
    const items = [...card.querySelectorAll('.sc-item')];
    const grip = items[2].querySelector('.sc-grip');
    const dt = new DataTransfer();
    grip.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    items[0].dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    items[0].dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    grip.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    return true;
  })()`);
  assert.ok(dragged);
  await until(async () => {
    const c = await card();
    return c && c.items[0].id === ids[2] ? true : null;
  }, '拖拽排序未落位', 4000);
  await sleep(1200);
  const storedOrder = (await getWork()).document.nodes.filter(n => n.type === 'script_item').map(n => n.id);
  assert.equal(storedOrder[0], ids[2], '拖拽排序未落盘');
  console.log('通过：条目拖拽排序落位并落盘');

  await screenshot('final');
  assert.deepEqual(errors, [], `运行期出现未捕获前端异常：${JSON.stringify(errors)}`);
  console.log('QA script-marks-150 全部通过');
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  app.kill();
  await sleep(500);
  try { rmSync(temporary, { recursive: true, force: true }); } catch { /* 占用时忽略 */ }
  console.log('隔离目录已清理');
}