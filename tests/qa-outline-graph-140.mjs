// QA 1.4.0 大纲独立窗导图闪烁修复 实机核验（CDP，双隔离铁律）：
//   1. 空大纲（无持久树）打开导图：静置 10 秒，SVG 节点重建计数 = 0（兜底树 id 稳定）
//   2. 有持久树的大纲打开导图：静置 10 秒，SVG 节点重建计数 = 0（签名比较归一 undefined/[]）
//   3. 编辑节点（文本模式改字）后导图正常刷新、数据落库；改完再静置 5 秒仍无重建
//   4. 脑图独立窗（MindMapWindow）不回归：静置 5 秒重建计数 = 0
//
// 闪烁根因（#8）：treeOf 兜底树每次现造新 id + JSON.stringify 比较未归一 undefined/[]，
// 两者都造成 setData → data_change → setData 回环，SVG 全量重建即肉眼闪烁。
// 探针：MutationObserver 统计 .os-mm / .mm-canvas 内 SVG <g> 节点的「非首次」插入次数。
//
// 双隔离：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER 缺一不可。
// 用法：node tests/qa-outline-graph-140.mjs（截图存 tests/artifacts/outline-graph-140-*.png）
import assert from 'node:assert/strict';

// Node 22 的错误源码渲染器（internal/errors/error_source）在解析本脚本里
// 含反引号的 assert 表达式时会自身抛 SyntaxError: Unterminated template，
// 把真实失败原因整个掩盖。这里抢先打印真实错误，保证失败可诊断。
process.on('uncaughtException', (e) => {
  console.log('【真实失败原因】' + (e && e.message ? e.message : String(e)));
  console.log('【调用栈】' + (e && e.stack ? e.stack.split('\n').slice(1, 6).join('\n') : ''));
  process.exit(1);
});

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const artifactsDir = resolve(fileURLToPath(new URL('.', import.meta.url)), 'artifacts');
mkdirSync(artifactsDir, { recursive: true });

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-outline-'));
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

let success = false;
const sockets = new Map();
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
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  return { ws, send, evaluate };
}

// 在指定容器上挂重建探针：统计 SVG <g> 的插入（首次渲染后清零基线）
const installProbe = (evaluate, selector) => evaluate(`(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return false;
  window.__twRebuild = { count: 0 };
  window.__twObserver?.disconnect();
  window.__twObserver = new MutationObserver(list => {
    for (const m of list) for (const n of m.addedNodes) {
      if (n.nodeType !== 1) continue;
      if (n.tagName === 'g' || n.querySelector?.('g')) window.__twRebuild.count += 1;
    }
  });
  window.__twObserver.observe(el, { childList: true, subtree: true });
  return true;
})()`);
const resetProbe = evaluate => evaluate(`(window.__twRebuild.count = 0, true)`);
const readProbe = evaluate => evaluate(`window.__twRebuild.count`);

try {
  const target = await until(async () => {
    if (app.exitCode !== null) throw new Error(`应用退出 ${app.exitCode}`);
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl);
  }, '连不上窗口', 25000);
  const main = await connect(target.webSocketDebuggerUrl);
  sockets.set('main', main);
  const { send, evaluate } = main;
  const raw = JSON.stringify;
  const ipc = (method, path, body = null) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${raw(method)}, path: ${raw(path)}, body: ${raw(body)} })`);
  // 多标签 pane 常驻不卸载：必须匹配「可见的那一个」，不能只看第一个
  const visible = selector => evaluate(`[...document.querySelectorAll(${raw(selector)})].some(el => el.getClientRects().length > 0)`);
  const waitVisible = selector => until(() => visible(selector), `界面未显示 ${selector}`);
  const screenshot = async (conn, name) => {
    const { data } = await conn.send('Page.captureScreenshot', { format: 'png' });
    const path = join(artifactsDir, `outline-graph-140-${name}.png`);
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

  // —— 造数据：A 项目空大纲（触发 treeOf 兜底），B 项目有持久树 ——
  const projA = await ipc('POST', '/projects', { type: 'novel', title: '大纲闪烁核验A' });
  const projB = await ipc('POST', '/projects', { type: 'novel', title: '大纲闪烁核验B' });
  const docB = (await ipc('GET', `/projects/${projB.id}`)).documents[0].id;
  const seedB = {
    outline: {
      total: '<p>开端</p><p>发展</p><p>结局</p>',
      // 章纲正文与树保持一致（setOutlineTree 的落库形态）：只有树没有正文时，
      // 主窗大纲面板的 RichText 会把空正文回写、连带清空树（既有行为，非本次修复对象）
      chapters: { [docB]: '<p>第一章要点</p>' },
      trees: {
        total: [
          { id: 'n-a', text: '开端', children: [{ id: 'n-a1', text: '引入人物', children: [], marks: [] }], marks: [] },
          { id: 'n-b', text: '发展', children: [], marks: [{ type: 'foreshadow', resolved: false }] },
          { id: 'n-c', text: '结局', children: [], marks: [] },
        ],
        [`c:${docB}`]: [
          { id: 'n-d', text: '第一章要点', children: [], marks: [] },
        ],
      },
    },
  };
  await ipc('PUT', `/projects/${projB.id}/planning`, { generation: 0, content: seedB });
  console.log('通过：造数据（A 空大纲 / B 持久树含伏笔标记）');

  const openProject = async title => {
    // IPC 建的项目书架不会自动刷新：重载页面（与 qa-roster-dnd-140 同法）
    await send('Page.reload');
    await until(() => evaluate(`Boolean(document.querySelector('.editor-content .ProseMirror')?.getClientRects().length) || Boolean(document.querySelector('.bookshelf')?.getClientRects().length)`), '重载后无界面');
    if (!(await visible('.bookshelf'))) await goHome();
    await waitVisible('.bookshelf');
    await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes(${raw(title)}))`), `书架未列出 ${title}`);
    await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${raw(title)})).click()`);
    await waitVisible('.editor-content .ProseMirror');
  };
  const goHome = () => evaluate(`[...document.querySelectorAll('.tab-item')].find(b => b.textContent.includes('主页')).click()`);
  // rail 按钮是开关语义：确保大纲面板打开。多标签常驻：只点「可见写作窗」里的 rail 按钮
  const ensureOutlinePanel = async () => {
    if (!(await visible('.tw-panel.outline'))) {
      assert.ok(await evaluate(`(() => {
        const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
        const b = [...(writer ?? document).querySelectorAll('.rail-btn')].find(x => x.title === '大纲');
        if (!b) return false; b.click(); return true;
      })()`), '图标栏没有大纲入口');
    }
    await waitVisible('.tw-panel.outline');
  };
  const openOutlineWindow = async () => {
    assert.ok(await evaluate(`(() => {
      const panel = [...document.querySelectorAll('.tw-panel.outline')].find(p => p.getClientRects().length > 0);
      const b = [...(panel ?? document).querySelectorAll('.tw-list-control button')].find(x => x.title === '在独立窗口中打开此面板');
      if (!b) return false; b.click(); return true;
    })()`), '大纲面板没有「独立窗」按钮');
    await sleep(900); // 等主窗 400ms 防抖落库，独立窗读库才拿到最新快照
    const winTarget = await until(async () => {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl && i.url.includes('view=panel') && i.url.includes('tool=outline'));
    }, '大纲独立窗未打开', 15000);
    const win = await connect(winTarget.webSocketDebuggerUrl);
    await win.send('Runtime.enable');
    await win.send('Page.bringToFront');
    await until(() => win.evaluate(`Boolean(document.querySelector('.os-studio')?.getClientRects().length)`), '独立窗大纲工作台未渲染');
    return win;
  };

  // —— 1. A 项目：空大纲兜底树，静置 10 秒无重建 ——
  await openProject('大纲闪烁核验A');
  await ensureOutlinePanel();
  const winA = await openOutlineWindow();
  sockets.set('winA', winA);
  await until(() => winA.evaluate(`Boolean(document.querySelector('.os-mm svg')?.getClientRects().length)`), 'A 导图 SVG 未渲染');
  await sleep(1500); // 等首帧渲染 / fit 完成
  assert.ok(await installProbe(winA.evaluate, '.os-mm'), 'A 探针挂载失败');
  await resetProbe(winA.evaluate);
  console.log('A（空大纲）静置 10 秒采样中…');
  await sleep(10000);
  const rebuildA = await readProbe(winA.evaluate);
  assert.equal(rebuildA, 0, `空大纲导图静置 10s 不应有节点重建（实测 ${rebuildA}）`);
  await screenshot(winA, 'empty-idle');
  console.log('通过：空大纲导图静置 10s 重建计数 = 0（兜底树 id 稳定）');

  // A 窗里编辑节点：文本模式改字 → 导图刷新 → 落库 → 再静置无重建
  assert.ok(await winA.evaluate(`(() => {
    const b = [...document.querySelectorAll('.os-mode button')].find(x => x.textContent.includes('文本模式'));
    if (!b) return false; b.click(); return true;
  })()`), '没有文本模式按钮');
  await until(() => winA.evaluate(`Boolean(document.querySelector('.os-row-input'))`), '文本模式未渲染');
  await winA.evaluate(`(() => {
    const input = document.querySelector('.os-row-input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '新开局');
    // React 18 受控 input 监听的是 change（不是原生 input）
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(() => winA.evaluate(`document.querySelector('.os-row-input')?.value === '新开局'`), '文本模式改字未生效');
  assert.ok(await winA.evaluate(`(() => {
    const b = [...document.querySelectorAll('.os-mode button')].find(x => x.textContent.includes('导图'));
    if (!b) return false; b.click(); return true;
  })()`));
  // 库的节点文字实际渲染在 foreignObject/HTML 里（svg text 选择器取不到）：直接读容器 textContent
  const graphHas = (conn, text) => conn.evaluate(`(document.querySelector('.os-mm')?.textContent ?? '').includes(${raw(text)})`);
  await until(() => graphHas(winA, '新开局'), '导图未反映文本模式的修改', 8000);
  await sleep(900); // 400ms 防抖落库
  const persistedA = await ipc('GET', `/projects/${projA.id}/planning`);
  assert.ok(JSON.stringify(persistedA.content.outline?.trees?.total ?? []).includes('新开局'), '编辑未落库');
  await resetProbe(winA.evaluate);
  await sleep(5000);
  assert.equal(await readProbe(winA.evaluate), 0, '编辑落库后再静置 5s 不应有重建');
  console.log('通过：编辑节点后导图刷新 + 落库 + 再静置无重建');
  // 关闭 A 独立窗（回到侧边栏），避免与 B 窗抢 planning 事件
  assert.ok(await winA.evaluate(`(() => {
    const b = document.querySelector('.desk-return');
    if (!b) return false; b.click(); return true;
  })()`));
  await sleep(500);

  // —— 2. B 项目：持久树，静置 10 秒无重建 ——
  await main.send('Page.bringToFront');
  await openProject('大纲闪烁核验B');
  await ensureOutlinePanel();
  const winB = await openOutlineWindow();
  sockets.set('winB', winB);
  await until(async () => (await graphHas(winB, '开端')) && (await graphHas(winB, '结局')), 'B 导图未渲染持久树');
  await sleep(1500);
  assert.ok(await installProbe(winB.evaluate, '.os-mm'), 'B 探针挂载失败');
  await resetProbe(winB.evaluate);
  console.log('B（持久树）静置 10 秒采样中…');
  await sleep(10000);
  const rebuildB = await readProbe(winB.evaluate);
  assert.equal(rebuildB, 0, `持久树导图静置 10s 不应有节点重建（实测 ${rebuildB}）`);
  await screenshot(winB, 'seeded-idle');
  console.log('通过：持久树导图静置 10s 重建计数 = 0（签名比较归一）');

  // B 窗切到章纲（另一棵树）再静置 3 秒：切树只应重建一次，随后稳定
  assert.ok(await winB.evaluate(`(() => {
    const row = [...document.querySelectorAll('.os-studio .tw-leaf-row')].find(x => x.textContent.length > 0);
    if (!row) return false; row.click(); return true;
  })()`), 'B 左栏没有章条目');
  await until(() => graphHas(winB, '第一章要点'), '切章后导图未刷新');
  await sleep(800);
  await resetProbe(winB.evaluate);
  await sleep(3000);
  assert.equal(await readProbe(winB.evaluate), 0, '切章后静置 3s 不应持续重建');
  console.log('通过：切章刷新一次后稳定');

  // —— 3. 脑图独立窗不回归 ——
  await main.send('Page.bringToFront');
  await sleep(600);
  // 取证：主窗当前视图与顶栏按钮（脑图入口 title 含「脑图」，Writer.tsx:2494）
  const mmDiag = await evaluate(`(() => {
    const tbs = [...document.querySelectorAll('button.tb')].filter(b => b.getClientRects().length > 0);
    return { hasWriter: Boolean(document.querySelector('.writer')),
      hasShelf: Boolean(document.querySelector('.bookshelf')),
      tbTitles: tbs.map(b => b.title),
      anyMind: [...document.querySelectorAll('button')].filter(x => (x.title || '').indexOf('脑图') >= 0).length };
  })()`);
  console.log(`脑图入口取证：${JSON.stringify(mmDiag)}`);
  // 用普通 Error 而非 assert：Node 22 的错误源码渲染器解析含模板字符串的
  // assert 表达式时自身会抛 SyntaxError，把真实原因掩盖。
  const mmClicked = await evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.title || '').indexOf('脑图') >= 0 && x.getClientRects().length > 0);
    if (!b) return false; b.click(); return true;
  })()`);
  if (!mmClicked) throw new Error('写作区没有可见的脑图入口：' + JSON.stringify(mmDiag));
  // 注意：Node 22 的错误源码渲染器在解析含模板字符串的 assert 表达式时自身会抛
  // SyntaxError（Unterminated template），把真实失败原因掩盖掉。这里显式捕获并打印。
  const mmTarget = await until(async () => {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl && i.url.includes('view=mindmap'));
  }, '脑图独立窗未打开', 15000).catch(async e => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    console.log(`脑图窗未打开，真实原因=${e.message}；当前所有窗口=${JSON.stringify(list.map(i => ({ type: i.type, url: i.url })))}`);
    throw new Error('脑图独立窗未打开（取证见上）');
  });
  const mm = await connect(mmTarget.webSocketDebuggerUrl);
  sockets.set('mm', mm);
  await mm.send('Runtime.enable');
  await mm.send('Page.bringToFront');
  await until(() => mm.evaluate(`Boolean(document.querySelector('.mm-window')?.getClientRects().length)`), '脑图窗未渲染');
  // 1.4.0 #9 后 .mm-window 加载中占位也渲染（只有拖拽条）——必须等左栏 .mm-side-head 真出现
  await until(() => mm.evaluate(`Boolean(document.querySelector('.mm-side-head'))`), '脑图窗左栏未渲染（仍在加载占位）', 15000);
  // 没有脑图时新建一张
  if (!(await mm.evaluate(`Boolean(document.querySelector('.mm-canvas svg'))`))) {
    // 必须给 assert 传 message：省略时 Node 22 会去解析源码表达式，
    // 遇到反引号模板就自身抛 SyntaxError，真实失败原因被完全掩盖。
    const mmNewClicked = await mm.evaluate(`(() => {
      const b = [...document.querySelectorAll('.mm-side-head button')].find(x => x.title === '新建脑图');
      if (!b) return false; b.click(); return true;
    })()`);
    if (!mmNewClicked) {
      const side = await mm.evaluate(`[...document.querySelectorAll('.mm-side-head button')].map(b => b.title)`);
      throw new Error('脑图窗找不到「新建脑图」按钮，实际按钮=' + JSON.stringify(side));
    }
    await until(() => mm.evaluate(`Boolean(document.querySelector('.mm-create'))`), '新建脑图表单未出现');
    const mmCreateClicked = await mm.evaluate(`(() => {
      const b = [...document.querySelectorAll('.mm-create-ops button')].find(x => x.textContent === '创建');
      if (!b) return false; b.click(); return true;
    })()`);
    if (!mmCreateClicked) {
      const ops = await mm.evaluate(`[...document.querySelectorAll('.mm-create-ops button')].map(b => b.textContent)`);
      throw new Error('新建脑图表单找不到「创建」按钮，实际按钮=' + JSON.stringify(ops));
    }
  }
  await until(() => mm.evaluate(`Boolean(document.querySelector('.mm-canvas svg')?.getClientRects().length)`), '脑图 SVG 未渲染');
  await sleep(1500);
  assert.ok(await installProbe(mm.evaluate, '.mm-canvas'), '脑图探针挂载失败');
  await resetProbe(mm.evaluate);
  await sleep(5000);
  assert.equal(await readProbe(mm.evaluate), 0, '脑图窗静置 5s 不应有重建（不回归）');
  await screenshot(mm, 'mindmap-idle');
  console.log('通过：脑图独立窗静置 5s 重建计数 = 0（不回归）');

  success = true;
  console.log('QA outline-graph-140 全部通过');
} finally {
  for (const s of sockets.values()) { try { s.ws.close(); } catch { /* 忽略 */ } }
  app.kill();
}
process.exit(success ? 0 : 1);
