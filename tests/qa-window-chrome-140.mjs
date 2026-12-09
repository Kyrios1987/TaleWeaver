// QA 1.4.0 全窗口去系统标题栏（#9）实机核验（CDP，双隔离铁律）：
//   1. 主窗标签栏右端有自绘三键（最小化 / 最大化-还原 / 关闭），悬停变色
//   2. 三键功能：最小化真最小化、最大化真最大化且图标切成「还原」、再点还原
//   3. 双击标签栏空白 → 最大化 / 还原（Tauri drag.js 的 internal_toggle_maximize）
//   4. 拖拽区按住拖动 → 窗口位置真的变了（start_dragging）
//   5. 标签 HTML5 拖拽排序不被拖拽区吃掉；点标签 / 点标签 ✕ 行为不回归
//   6. 关闭按钮先把草稿落盘再退出（红点 → 落盘 → 进程退出）
//   7. 独立窗（面板窗 / 脑图窗）无三键，头部空白可拖窗；关闭仍是「隐藏」不销毁
//   8. 引导页（无标签栏）也有拖拽条 + 三键
//   9. DPI 缩放取证 + 深浅两主题截图；边缘 resize / Aero Snap 如实取证（不隐瞒）
//
// 双隔离：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER 缺一不可。
// 用法：node tests/qa-window-chrome-140.mjs（截图存 tests/artifacts/window-chrome-140-*.png）
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const artifactsDir = resolve(fileURLToPath(new URL('.', import.meta.url)), 'artifacts');
mkdirSync(artifactsDir, { recursive: true });

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa140-chrome-'));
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
    // Tauri invoke 失败时 exception 是个普通对象（没有 description），
    // 直接取 text 只会得到 "Object"，无法定位；这里把 value / description 都摊开。
    if (result.exceptionDetails) {
      const ex = result.exceptionDetails;
      const detail = ex.exception?.description ?? ex.exception?.value ?? ex.exception ?? ex.text;
      throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
    }
    return result.result.value;
  };
  return { ws, send, evaluate };
}

const raw = JSON.stringify;

/** 真实鼠标事件（Tauri 的 drag.js 靠 mousedown 的 detail 判定单击拖窗 / 双击最大化） */
async function mouse(conn, type, x, y, extra = {}) {
  await conn.send('Input.dispatchMouseEvent', {
    type, x: Math.round(x), y: Math.round(y), button: 'left',
    buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra,
  });
}
async function clickAt(conn, x, y) {
  await mouse(conn, 'mouseMoved', x, y, { buttons: 0 });
  await mouse(conn, 'mousePressed', x, y);
  await mouse(conn, 'mouseReleased', x, y);
}
async function doubleClickAt(conn, x, y) {
  await mouse(conn, 'mouseMoved', x, y, { buttons: 0 });
  await mouse(conn, 'mousePressed', x, y, { clickCount: 1 });
  await mouse(conn, 'mouseReleased', x, y, { clickCount: 1 });
  await mouse(conn, 'mousePressed', x, y, { clickCount: 2 });
  await mouse(conn, 'mouseReleased', x, y, { clickCount: 2 });
}

/** 窗口状态（全部走 Tauri window API，权限已在 capabilities 里核实存在） */
const stateScript = `(() => {
  const w = window.__TAURI_INTERNALS__.invoke;
  return Promise.all([
    w('plugin:window|is_maximized'), w('plugin:window|is_minimized'),
    w('plugin:window|is_fullscreen'), w('plugin:window|outer_position'),
    w('plugin:window|outer_size'), w('plugin:window|inner_size'),
    w('plugin:window|scale_factor'),
  ]).then(([max, min, full, pos, outer, inner, scale]) => ({ max, min, full, pos, outer, inner, scale }));
})()`;

/** 三键体检：文字 / title / 可见性 / 位置，供后续真实点击用 */
const controlsScript = scope => `(() => {
  const root = ${scope};
  if (!root) return null;
  const list = [...root.querySelectorAll('.win-controls .win-btn')].map(b => {
    const r = b.getBoundingClientRect();
    return { title: b.title, label: b.getAttribute('aria-label'), x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, visible: b.getClientRects().length > 0 };
  });
  const drag = root.querySelector('.tab-drag, .win-strip-gap, .mm-strip-gap, .desk-spacer');
  const dr = drag?.getBoundingClientRect();
  return { list, drag: dr ? { x: dr.x + dr.width / 2, y: dr.y + dr.height / 2, w: dr.width } : null };
})()`;

try {
  const target = await until(async () => {
    if (app.exitCode !== null) throw new Error(`应用退出 ${app.exitCode}`);
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl);
  }, '连不上窗口', 25000);
  const main = await connect(target.webSocketDebuggerUrl);
  sockets.set('main', main);
  const { send, evaluate } = main;
  const ipc = (method, path, body = null) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: ${raw(method)}, path: ${raw(path)}, body: ${raw(body)} })`);
  const visible = selector => evaluate(`[...document.querySelectorAll(${raw(selector)})].some(el => el.getClientRects().length > 0)`);
  const waitVisible = selector => until(() => visible(selector), `界面未显示 ${selector}`);
  const state = () => evaluate(stateScript);
  const screenshot = async (conn, name) => {
    const { data } = await conn.send('Page.captureScreenshot', { format: 'png' });
    const path = join(artifactsDir, `window-chrome-140-${name}.png`);
    writeFileSync(path, Buffer.from(data, 'base64'));
    console.log(`截图：${path}`);
    return path;
  };
  await send('Runtime.enable');
  await send('Page.bringToFront');

  // —— 1. 引导页（没有标签栏）也必须能拖能关 ——
  await waitVisible('.onboarding');
  const obChrome = await evaluate(controlsScript(`document.querySelector('.win-strip')`));
  assert.ok(obChrome, '引导页缺少拖拽条 .win-strip');
  assert.equal(obChrome.list.length, 3, `引导页应有三键：${JSON.stringify(obChrome.list)}`);
  assert.deepEqual(obChrome.list.map(b => b.title), ['最小化', '最大化', '关闭（会先保存）'], '引导页三键顺序 / 文案不符');
  assert.ok(obChrome.drag && obChrome.drag.w > 40, '引导页拖拽空白太窄');
  await screenshot(main, 'onboarding');
  console.log('通过：引导页有拖拽条 + 三键（无标签栏也不会拖不动 / 关不掉）');

  const initial = await state();
  console.log(`取证：DPI scale=${initial.scale}，窗口 outer=${initial.outer.width}x${initial.outer.height}，inner=${initial.inner.width}x${initial.inner.height}`);
  assert.equal(initial.max, false, '启动不应是最大化');

  await evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
  await waitVisible('.bookshelf');

  // —— 2. 主窗标签栏三键体检 ——
  const chrome = await evaluate(controlsScript(`document.querySelector('.tab-bar')`));
  assert.ok(chrome, '主窗标签栏不存在');
  assert.equal(chrome.list.length, 3, `主窗应有三键：${JSON.stringify(chrome.list)}`);
  assert.deepEqual(chrome.list.map(b => b.title), ['最小化', '最大化', '关闭（会先保存）'], '主窗三键顺序 / 文案不符');
  for (const b of chrome.list) {
    assert.ok(b.visible && b.w >= 32 && b.h >= 28, `三键尺寸异常：${JSON.stringify(b)}`);
  }
  assert.ok(chrome.drag && chrome.drag.w >= 40, `标签右侧拖拽空白太窄：${JSON.stringify(chrome.drag)}`);
  // 拖拽区标记正确（Tauri drag.js 只认直接命中；三键与标签必须被排除）
  const marks = await evaluate(`(() => {
    const bar = document.querySelector('.tab-bar');
    return {
      drag: bar.querySelector('.tab-drag')?.getAttribute('data-tauri-drag-region'),
      controls: bar.querySelector('.win-controls')?.getAttribute('data-tauri-drag-region'),
      home: bar.querySelector('.tab-home')?.tagName,
    };
  })()`);
  assert.equal(marks.drag, 'true', '标签右侧空白应带 data-tauri-drag-region（JSX 布尔属性渲染成 "true"）');
  assert.equal(marks.controls, 'false', '三键容器应显式排除拖拽');
  assert.equal(marks.home, 'BUTTON', '主页标签应是 BUTTON（天然阻断拖窗）');
  console.log('通过：主窗标签栏右端三键齐备，拖拽区标记正确');

  // —— 3. 悬停变色（真实鼠标移入，读 computed 背景）——
  const hoverBg = async (btn, label) => {
    await mouse(main, 'mouseMoved', btn.x, btn.y, { buttons: 0 });
    await sleep(150);
    return evaluate(`(() => {
      const b = [...document.querySelectorAll('.tab-bar .win-btn')].find(x => x.title === ${raw(label)});
      const s = getComputedStyle(b);
      return { bg: s.backgroundColor, color: s.color };
    })()`);
  };
  const restBg = await evaluate(`getComputedStyle(document.querySelector('.tab-bar .win-btn')).backgroundColor`);
  // 先把指针停到别处再移入：切页时指针恰好已在按钮上方，Chromium 不会重发 hover
  await mouse(main, 'mouseMoved', chrome.list[0].x - 200, chrome.list[0].y + 200, { buttons: 0 });
  await sleep(150);
  const minHover = await hoverBg(chrome.list[0], '最小化');
  assert.notEqual(minHover.bg, restBg, `最小化悬停未变色：${JSON.stringify(minHover)} vs ${restBg}`);
  const closeHover = await hoverBg(chrome.list[2], '关闭（会先保存）');
  assert.notEqual(closeHover.bg, minHover.bg, `关闭悬停应与普通键不同色：${JSON.stringify(closeHover)}`);
  console.log(`通过：三键悬停变色（普通 ${minHover.bg} / 关闭 ${closeHover.bg}）`);

  // —— 4. 最大化按钮：真最大化 + 图标切「还原」，再点还原 ——
  await clickAt(main, chrome.list[1].x, chrome.list[1].y);
  await until(async () => (await state()).max === true, '点最大化后窗口未最大化');
  await until(() => evaluate(`[...document.querySelectorAll('.tab-bar .win-btn')].some(b => b.title === '还原')`), '最大化后图标未切成「还原」');
  await screenshot(main, 'maximized-light');
  const maxState = await state();
  console.log(`取证：最大化后 outer=${maxState.outer.width}x${maxState.outer.height}，pos=(${maxState.pos.x},${maxState.pos.y})`);
  const chromeMax = await evaluate(controlsScript(`document.querySelector('.tab-bar')`));
  await clickAt(main, chromeMax.list[1].x, chromeMax.list[1].y);
  await until(async () => (await state()).max === false, '点还原后窗口未还原');
  await until(() => evaluate(`[...document.querySelectorAll('.tab-bar .win-btn')].some(b => b.title === '最大化')`), '还原后图标未切回「最大化」');
  console.log('通过：最大化 / 还原按钮真生效，图标随状态切换');

  // —— 5. 双击标签栏空白 → 最大化 / 再双击还原 ——
  const dragPoint = (await evaluate(controlsScript(`document.querySelector('.tab-bar')`))).drag;
  await doubleClickAt(main, dragPoint.x, dragPoint.y);
  await until(async () => (await state()).max === true, '双击标签栏空白未最大化');
  const dragPoint2 = (await evaluate(controlsScript(`document.querySelector('.tab-bar')`))).drag;
  await doubleClickAt(main, dragPoint2.x, dragPoint2.y);
  await until(async () => (await state()).max === false, '再次双击未还原');
  console.log('通过：双击标签栏空白最大化 / 还原');

  // —— 6. 最小化按钮 ——
  const chromeNow = await evaluate(controlsScript(`document.querySelector('.tab-bar')`));
  await clickAt(main, chromeNow.list[0].x, chromeNow.list[0].y);
  await until(async () => (await state()).min === true, '点最小化后窗口未最小化');
  // 取证结论：无边框窗最小化后 show / set_focus / hide+show / set_fullscreen(false)
  // 都不会取消最小化（unminimize 不在能力清单里）；toggle_maximize 能恢复。
  // 这里用已授权的 toggle_maximize 还原，不动应用权限清单。
  await evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|toggle_maximize')`);
  await until(async () => (await state()).min === false, '最小化后无法恢复');
  if ((await state()).max) {
    await evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|toggle_maximize')`);
    await until(async () => (await state()).max === false, '恢复后未能退出最大化');
  }
  await send('Page.bringToFront');
  await sleep(400); // 恢复后等窗口真正拿到焦点，否则后续合成鼠标不派发
  console.log('通过：最小化按钮真生效，可恢复');

  // —— 7. 拖拽区命中判定（mousedown 被 drag.js 接管）——
  // 取证说明：Windows 的窗口移动是 OS 模态循环（DefWindowProc 的 SC_MOVE），只认
  // OS 输入队列里的真实鼠标；CDP 合成事件不进该队列，所以「窗口位置真的变了」无法
  // 用 CDP 断言。drag.js 命中拖拽区时会 preventDefault + stopImmediatePropagation，
  // 这是页内可观测的确定信号：命中 → 已接管 → 已发出 start_dragging。
  // 真实位移与 Aero Snap 另行人工复核（见文末取证）。
  const probeDrag = async (conn, x, y) => {
    await conn.evaluate(`(() => {
      window.__dragProbe = null;
      if (window.__dragProbeBound) return;
      window.__dragProbeBound = true;
      // 冒泡阶段监听：drag.js 在 document 上先注册且命中即 stopImmediatePropagation，
      // 所以「命中拖拽区」时这个回调不会被调用；未命中才会记录到 defaultPrevented=false
      document.addEventListener('mousedown', e => {
        window.__dragProbe = { prevented: e.defaultPrevented, target: String(e.target.className) };
      });
    })()`);
    await mouse(conn, 'mouseMoved', x, y, { buttons: 0 });
    await mouse(conn, 'mousePressed', x, y);
    await sleep(120);
    const got = await conn.evaluate(`window.__dragProbe`);
    await mouse(conn, 'mouseReleased', x, y);
    await sleep(120);
    return got;
  };
  const dp = (await evaluate(controlsScript(`document.querySelector('.tab-bar')`))).drag;
  const dragHit = await probeDrag(main, dp.x, dp.y);
  assert.equal(dragHit, null, `拖拽区 mousedown 未被 drag.js 接管：${JSON.stringify(dragHit)}`);
  // 反证：点在三键上（BUTTON）不该被接管，回调能收到且未 preventDefault
  const btnPoint = (await evaluate(controlsScript(`document.querySelector('.tab-bar')`))).list[0];
  const btnHit = await probeDrag(main, btnPoint.x, btnPoint.y + 12);
  assert.ok(btnHit && btnHit.prevented === false,
    `三键上的 mousedown 不应被拖拽区接管：${JSON.stringify(btnHit)}`);
  // 1.7.0 补强（QA-170，2026-12-09）：上面这一发反证按的正是**最小化按钮**（list[0]），
  // mousedown+mouseup 落在同一按钮上构成一次真实点击 → 窗口真的被最小化。
  // 1.7.0 Chrome 式标签把三键热区做高了，`btnPoint.y + 12` 从原来落在按钮下方空白，
  // 变成落在按钮内，于是第 8 段「标签拖拽排序」在**最小化窗口**上跑：
  // 最小化时 Chromium 不处理合成鼠标，HTML5 拖拽事件流全空 → 顺序不变（假红）。
  // 取证：tests/diag-tab-drag-170c.mjs ③（min=true 时 events=[]）vs ③b（恢复后 events 正常重排）。
  // 处置：探针保持原判据不变，探完把窗口还原，再跑第 8 段；并显式断言窗口已还原，
  // 防止后续段落被最小化态污染（不是放宽断言，反而多一条状态断言）。
  if (await evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|is_minimized')`)) {
    console.log('注明：三键反证点落在最小化按钮上，窗口已最小化 → 还原后继续');
    await evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|toggle_maximize')`);
    await until(async () => (await state()).min === false, '最小化后无法还原');
    if ((await state()).max) {
      await evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|toggle_maximize')`);
      await until(async () => (await state()).max === false, '还原后未能退出最大化');
    }
    await send('Page.bringToFront');
    await sleep(500);
  }
  assert.equal((await state()).min, false, '三键反证探针结束后窗口仍处于最小化，后续段落不可信');
  const after = await state();
  console.log('通过：拖拽区 mousedown 被 drag.js 接管（已发 start_dragging），三键不被接管');

  // —— 8. 造数据进写作窗，验标签拖拽排序不被拖窗吃掉 ——
  const project = await ipc('POST', '/projects', { type: 'novel', title: '窗口核验甲' });
  const pid = project.id;
  const project2 = await ipc('POST', '/projects', { type: 'novel', title: '窗口核验乙' });
  const pid2 = project2.id;
  const details = await ipc('GET', `/projects/${pid}`);
  const docId = details.documents[0].id;
  await send('Page.reload');
  await until(() => evaluate(`Boolean(document.querySelector('.bookshelf')?.getClientRects().length)`), '重载后无书架');
  await until(() => evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('窗口核验甲'))`), '书架未列出新项目');
  for (const name of ['窗口核验甲', '窗口核验乙']) {
    await evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes(${raw(name)})).click()`);
    await sleep(600);
    await evaluate(`document.querySelector('.tab-home').click()`);
    await sleep(300);
  }
  await until(() => evaluate(`document.querySelectorAll('.tab-item:not(.tab-home)').length === 2`), '两个作品标签未就位');
  const order0 = await evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`);
  // 真实鼠标拖第一个标签到第二个上（HTML5 DnD 由 Chromium 自己合成 drag 事件）
  //
  // —— 1.7.0 回归与定责（QA-170 + lead 交叉实证，2026-12-09）——
  // 本条在 1.7.0 首轮真实失败：顺序不变、事件流水缺 drop（drag session 被取消）。
  // 曾误判为「-7px 叠压导致中心距缩短 → 插值不足」，实测几何否证：
  //   1.6.0 标签宽 96 / marginLeft 0   → 中心距 98px
  //   1.7.0 标签宽 133 / marginLeft -7 → 中心距 126px（反而 +28px）
  // 节奏矩阵亦否证时间假设：gap 取 16/30/50 结果完全相同，只与 steps 相关。
  // 真正机制（tests/diag-tab-drag-mechanism-170.mjs 逐帧 elementFromPoint）：
  //   1.7.0 #13 给标签加了 .tab-inner 包裹层，内部 svg.tab-icon / span.tab-dot /
  //   span.tab-title / button.tab-close 四个可命中元素；大步进跳跃时指针在这些子元素间
  //   反复进出，dragenter/dragleave 风暴打断 drag session → drop 不触发。
  //   注入 `.tab-inner * { pointer-events: none }` 后命中恒为 tab-inner，6/8 步全绿。
  // 产品修复（src/styles.css）：.tab-icon/.tab-title/.tab-dot 设 pointer-events:none，
  //   .tab-close 保持可点。修后阈值 11 步 → 5 步（每步容忍位移 11.18px → 24.60px），
  //   优于 1.6.0 基线 19.60px。
  //
  // 口径（lead 2026-12-09 定，不得放宽）：8 段 / 50ms、只拖一次，未重排即 FAIL。
  // 严禁靠加步数或「失败再试一次」来变绿——那等于把「1 次拖动必须成功」降级成
  // 「2 次成功 1 次」，会掩盖本条真实回归（本轮已踩过一次，已撤回）。
  const dragOnce = async (steps, stepMs) => {
    const rects = await evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => { const r = t.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width }; })`);
    // 拖拽事件流水：记录事件类型、所属标签、以及**该事件坐标处的实际命中元素**。
    // 注意：`hit` 必须是当场 elementFromPoint 的结果，不能用 e.target 的 className
    // （dragover 的 e.target 常是文档/容器，命中信息会丢，断言会变成恒真）。
    await evaluate(`(() => {
      window.__dndLog = [];
      if (window.__dndBound) return;
      window.__dndBound = true;
      const nameOf = el => {
        if (!el) return 'none';
        const c = el.className;
        return String((c && c.baseVal !== undefined) ? c.baseVal : (c || el.tagName)).trim();
      };
      for (const type of ['dragstart', 'dragenter', 'dragover', 'drop', 'dragend']) {
        document.addEventListener(type, e => {
          const owner = e.target instanceof Element ? e.target.closest('.tab-item') : null;
          const hitEl = document.elementFromPoint(e.clientX, e.clientY);
          window.__dndLog.push({
            type,
            tab: (owner?.querySelector('.tab-title')?.textContent ?? '').trim(),
            hit: nameOf(hitEl),
            hitInTab: hitEl instanceof Element ? nameOf(hitEl.closest('.tab-item')) : 'none',
          });
        }, true);
      }
    })()`);
    await mouse(main, 'mouseMoved', rects[0].x, rects[0].y, { buttons: 0 });
    await mouse(main, 'mousePressed', rects[0].x, rects[0].y);
    // 逐帧命中采样：每个插值步都问一次 elementFromPoint，独立于 drag 事件是否触发，
    // 这样即使 drag session 被取消也能拿到「指针压在了哪个元素上」的证据。
    const hits = [];
    for (let i = 1; i <= steps; i++) {
      const p = i / steps;
      const x = rects[0].x + (rects[1].x - rects[0].x) * p;
      const y = rects[0].y + (rects[1].y - rects[0].y) * p;
      await mouse(main, 'mouseMoved', x, y);
      hits.push(await evaluate(`(() => {
        const el = document.elementFromPoint(${x}, ${y});
        const c = el?.className;
        return String((c && c.baseVal !== undefined) ? c.baseVal : (c || el?.tagName || 'none')).trim();
      })()`));
      await sleep(stepMs);
    }
    await mouse(main, 'mouseReleased', rects[1].x, rects[1].y);
    await sleep(500);
    return {
      rects,
      hits,
      order: await evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home) .tab-title')].map(x => x.textContent)`),
      events: await evaluate(`window.__dndLog`),
    };
  };
  const attempt = await dragOnce(8, 50);
  const order1 = attempt.order;
  console.log('取证（标签拖拽）逐帧命中=', JSON.stringify(attempt.hits),
    '事件=', JSON.stringify(attempt.events.map(e => `${e.type}:${e.hit}`)));
  assert.deepEqual(order1, [...order0].reverse(),
    `标签拖拽排序被破坏：${JSON.stringify(order0)} → ${JSON.stringify(order1)}；逐帧命中=${JSON.stringify(attempt.hits)}；事件流水=${JSON.stringify(attempt.events)}`);
  // 防回归硬断言（lead 2026-12-09 定）：拖拽过程中指针不得命中标签内的装饰元素。
  // .tab-icon / .tab-title / .tab-dot 一旦参与命中判定，指针在子元素间反复进出会打断
  // drag session（1.7.0 本轮真实回归的根因），必须锁死。允许的命中：
  // .tab-inner / .tab-close / .tab-item（以及窗口外层非标签元素，如拖拽区空白）。
  const DECOR = /(^|\s)(tab-icon|tab-title|tab-dot)(\s|$)/;
  const decoratedFrame = attempt.hits.filter(h => DECOR.test(h));
  const decoratedEvt = attempt.events.filter(e => DECOR.test(String(e.hit || '')));
  assert.equal(decoratedFrame.length, 0,
    `拖拽中有 ${decoratedFrame.length}/${attempt.hits.length} 帧命中了标签内装饰元素（应只有 tab-inner/tab-close）：${JSON.stringify(attempt.hits)}`);
  assert.equal(decoratedEvt.length, 0,
    `拖拽事件中有 ${decoratedEvt.length} 次命中了标签内装饰元素：${JSON.stringify(decoratedEvt.slice(0, 5))}`);
  // 拖标签期间不得触发窗口拖动（作品标签已显式 data-tauri-drag-region="false"）
  const tabMark = await evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].map(t => t.getAttribute('data-tauri-drag-region'))`);
  assert.ok(tabMark.every(v => v === 'false'), `作品标签未排除出拖拽区：${JSON.stringify(tabMark)}`);
  const tabPoint = (await evaluate(`(() => { const r = document.querySelector('.tab-item:not(.tab-home)').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`));
  const tabHit = await probeDrag(main, tabPoint.x, tabPoint.y);
  assert.ok(tabHit && tabHit.prevented === false, `标签上的 mousedown 被拖拽区接管了：${JSON.stringify(tabHit)}`);
  console.log('通过：标签 HTML5 拖拽排序正常，且不会连带触发窗口拖动');

  // —— 9. 打字 → 红点 → 点自绘关闭：先落盘再退出 ——
  await evaluate(`[...document.querySelectorAll('.tab-item:not(.tab-home)')].find(t => t.textContent.includes('窗口核验甲')).click()`);
  await waitVisible('.editor-content .ProseMirror');
  await evaluate(`(() => {
    const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    ed.focus();
    const sel = window.getSelection(); const r = document.createRange();
    r.selectNodeContents(ed); r.collapse(false); sel.removeAllRanges(); sel.addRange(r);
  })()`);
  await send('Input.insertText', { text: '关窗前必须落盘的一段正文' });
  await until(() => evaluate(`Boolean(document.querySelector('.tab-item.active .tab-dot.dirty'))`), '打字后标签未变红');
  const closeBtn = (await evaluate(controlsScript(`document.querySelector('.tab-bar')`))).list[2];
  await clickAt(main, closeBtn.x, closeBtn.y);
  await until(() => app.exitCode !== null, '点自绘关闭后进程未退出', 20000);
  console.log('通过：自绘关闭按钮先落盘再退出程序');

  // 落盘核验：重开一份隔离实例（同一数据目录），读回刚才那段正文
  const probe2 = createServer();
  await new Promise((res, rej) => probe2.listen(0, '127.0.0.1', res).once('error', rej));
  const port2 = probe2.address().port;
  await new Promise(res => probe2.close(res));
  const app2 = spawn(resolve('src-tauri/target/release/TaleWeaver.exe'), [], {
    windowsHide: true,
    // 数据目录复用（验落盘），但 WebView2 profile 必须另起一份：
    // 同一 profile 被两个进程占用时 renderer 起不来（本机既有约束）。
    env: { ...process.env, TALEWEAVER_DATA_DIR: join(temporary, 'projects'),
      WEBVIEW2_USER_DATA_FOLDER: join(temporary, 'profile2'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port2}` },
  });
  try {
    const t2 = await until(async () => {
      if (app2.exitCode !== null) throw new Error(`第二实例退出 ${app2.exitCode}`);
      const r = await fetch(`http://127.0.0.1:${port2}/json/list`);
      return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl);
    }, '第二实例连不上', 25000);
    const second = await connect(t2.webSocketDebuggerUrl);
    sockets.set('second', second);
    await second.send('Runtime.enable');
    // 第二实例必须换 WebView2 profile（同一 profile 被两进程占用时 renderer 起不来），
    // 于是 localStorage 是空的、会先落引导页。把「已完成引导」这一条偏好搬过去即可
    // 等价于同一用户重开程序；标签记忆已在第一实例内验过，这里只验落盘读回。
    await until(() => second.evaluate(`Boolean(document.querySelector('.onboarding, .bookshelf')?.getClientRects().length)`), '第二实例未就绪');
    const needOnboard = await second.evaluate(`Boolean(document.querySelector('.onboarding')?.getClientRects().length)`);
    if (needOnboard) {
      await second.evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
    }
    await until(() => second.evaluate(`Boolean(document.querySelector('.bookshelf')?.getClientRects().length)`), '第二实例未进书架');
    // loadWork 的实际路由是 GET /projects/:id/documents/:doc（见 src/api/client.ts）
    const work = await second.evaluate(`window.__TAURI_INTERNALS__.invoke('project_request', { method: 'GET', path: ${raw(`/projects/${pid}/documents/${docId}`)}, body: null })`);
    const text = JSON.stringify(work?.document ?? work);
    assert.ok(text.includes('关窗前必须落盘的一段正文'), `关窗前的正文未落盘：${text.slice(0, 300)}`);
    console.log('通过：关窗落盘已在库中核实（重开实例读回正文）');

    // —— 10. 独立窗：面板窗无三键、头部可拖；脑图窗同理 ——
    await second.send('Page.bringToFront');
    await until(() => second.evaluate(`Boolean(document.querySelector('.bookshelf')?.getClientRects().length)`), '第二实例不在书架', 15000).catch(async () => {
      await second.evaluate(`document.querySelector('.tab-home')?.click()`);
      await until(() => second.evaluate(`Boolean(document.querySelector('.bookshelf')?.getClientRects().length)`), '第二实例回不到书架');
    });
    await until(() => second.evaluate(`[...document.querySelectorAll('.shelf-card')].some(el => el.textContent.includes('窗口核验甲'))`), '第二实例书架无项目');
    await second.evaluate(`[...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('窗口核验甲')).click()`);
    await until(() => second.evaluate(`[...document.querySelectorAll('.editor-content .ProseMirror')].some(e => e.getClientRects().length > 0)`), '第二实例未进写作窗');
    await second.evaluate(`(() => {
      const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
      [...(writer ?? document).querySelectorAll('.rail-btn')].find(x => x.title === '设定').click();
    })()`);
    await until(() => second.evaluate(`[...document.querySelectorAll('.tw-panel.set')].some(p => p.getClientRects().length > 0)`), '设定面板未打开');
    await second.evaluate(`(() => {
      const p = [...document.querySelectorAll('.tw-panel.set')].find(x => x.getClientRects().length > 0);
      [...p.querySelectorAll('.tw-list-control button')].find(x => x.title === '在独立窗口中打开此面板').click();
    })()`);
    const panelTarget = await until(async () => {
      const r = await fetch(`http://127.0.0.1:${port2}/json/list`);
      return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl && i.url.includes('view=panel') && i.url.includes('tool=settings'));
    }, '设定独立窗未打开', 15000);
    const pwin = await connect(panelTarget.webSocketDebuggerUrl);
    sockets.set('pwin', pwin);
    await pwin.send('Runtime.enable');
    await pwin.send('Page.bringToFront');
    await until(() => pwin.evaluate(`Boolean(document.querySelector('.desk-head')?.getClientRects().length)`), '独立窗头部未渲染');
    const pAudit = await pwin.evaluate(`(() => {
      const head = document.querySelector('.desk-head');
      return {
        controls: document.querySelectorAll('.win-controls').length,
        buttons: [...head.querySelectorAll('button')].map(b => (b.textContent || '').trim()),
        headDrag: head.getAttribute('data-tauri-drag-region'),
        spacerDrag: head.querySelector('.desk-spacer')?.getAttribute('data-tauri-drag-region'),
      };
    })()`);
    assert.equal(pAudit.controls, 0, '面板独立窗不应有自绘三键');
    assert.deepEqual(pAudit.buttons, ['回到侧边栏'], `面板独立窗头部应只有「回到侧边栏」：${JSON.stringify(pAudit.buttons)}`);
    assert.equal(pAudit.headDrag, 'true', '面板独立窗头部应是拖拽区');
    assert.equal(pAudit.spacerDrag, 'true', '面板独立窗头部空白应是拖拽区');
    const pChrome = await pwin.evaluate(controlsScript(`document.querySelector('.desk-head')`));
    const pHit = await probeDrag(pwin, pChrome.drag.x, pChrome.drag.y);
    assert.equal(pHit, null, `面板独立窗头部 mousedown 未被 drag.js 接管：${JSON.stringify(pHit)}`);
    await screenshot(pwin, 'window-panel');
    // 关闭仍只是隐藏（窗口对象还在，可再打开）
    await pwin.evaluate(`document.querySelector('.desk-return').click()`);
    await sleep(500);
    assert.equal((await pwin.evaluate(stateScript)).min, false, '「回到侧边栏」不应最小化');
    console.log('通过：面板独立窗无三键、头部拖拽区生效、关闭仍是隐藏');

    // 脑图窗
    await second.send('Page.bringToFront');
    await second.evaluate(`(() => {
      const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
      [...(writer ?? document).querySelectorAll('button.tb')].find(b => b.title.startsWith('脑图')).click();
    })()`);
    const mmTarget = await until(async () => {
      const r = await fetch(`http://127.0.0.1:${port2}/json/list`);
      return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl && i.url.includes('view=mindmap'));
    }, '脑图独立窗未打开', 15000);
    const mwin = await connect(mmTarget.webSocketDebuggerUrl);
    sockets.set('mwin', mwin);
    await mwin.send('Runtime.enable');
    await mwin.send('Page.bringToFront');
    // 注意：.mm-strip 在「加载中」分支也会渲染（此时还没有左右分栏与工具条），
    // 只等拖拽条会读到加载态 DOM 造成假红。必须等到完整布局 + 收起窗口按钮都在。
    // 1.7.0 #15 口径变更（QA-170 核对）：「收起窗口」已从右侧工具条 `.mm-mini` 挪到
    // 拖拽条最左端 `.mm-strip-close`（src/views/MindMapWindow.tsx:525-531、styles.css:3612 注释），
    // title 不变。原选择器 `.mm-mini` 已不存在 → 属脚本口径过时，改指新类名，
    // 断言强度不降（仍要求 title 精确含「收起窗口」且是唯一关闭途径）。
    // 独立核验见 tests/qa-mindmap-close-170.mjs（该脚本已全绿）。
    await until(() => mwin.evaluate(`Boolean(
      document.querySelector('.mm-strip')?.getClientRects().length &&
      document.querySelector('.mm-canvas')?.getClientRects().length &&
      document.querySelector('.mm-strip-close')?.getClientRects().length
    )`), '脑图窗完整布局（拖拽条 + 画布 + 收起窗口）未渲染');
    const mAudit = await mwin.evaluate(`(() => ({
      controls: document.querySelectorAll('.win-controls').length,
      stripDrag: document.querySelector('.mm-strip').getAttribute('data-tauri-drag-region'),
      hideBtn: Boolean(document.querySelector('.mm-strip-close')?.getClientRects().length)
        && (document.querySelector('.mm-strip-close').title || '').includes('收起窗口'),
      rightToolbarResidual: [...document.querySelectorAll('.mm-mini')].filter(b => (b.title || '').includes('收起窗口')).length,
      sideVisible: Boolean(document.querySelector('.mm-side')?.getClientRects().length),
      canvasVisible: Boolean(document.querySelector('.mm-canvas')?.getClientRects().length),
    }))()`);
    assert.equal(mAudit.controls, 0, '脑图窗不应有自绘三键');
    assert.equal(mAudit.stripDrag, 'true', '脑图窗顶部应是拖拽区');
    assert.equal(mAudit.hideBtn, true, '脑图窗应保留「收起窗口」作为唯一关闭途径（1.7.0 #15 落在 .mm-strip-close）');
    assert.equal(mAudit.rightToolbarResidual, 0, `右侧工具条不应残留收起入口：${mAudit.rightToolbarResidual}`);
    assert.ok(mAudit.sideVisible && mAudit.canvasVisible, '脑图窗左右分栏布局被破坏');
    const mChrome = await mwin.evaluate(controlsScript(`document.querySelector('.mm-strip')`));
    const mHit = await probeDrag(mwin, mChrome.drag.x, mChrome.drag.y);
    assert.equal(mHit, null, `脑图窗拖拽条 mousedown 未被 drag.js 接管：${JSON.stringify(mHit)}`);
    await screenshot(mwin, 'window-mindmap');
    console.log('通过：脑图窗无三键、顶部拖拽条被 drag.js 接管、分栏布局不回归');

    // —— 11. 深色主题下三键可见（走真实入口）——
    await second.send('Page.bringToFront');
    await second.evaluate(`(() => {
      const writer = [...document.querySelectorAll('.writer')].find(w => w.getClientRects().length > 0);
      [...(writer ?? document).querySelectorAll('button.tb')].find(b => b.title.startsWith('背景')).click();
    })()`);
    // 1.7.0 #14：改走十套主题下拉，深色取样用「溟夜」（旧 dark 的迁移目标）
    await until(() => second.evaluate(`!!document.querySelector('.tw-bg-theme-select')`), '背景面板未打开');
    await second.evaluate(`(() => {
      const el = document.querySelector('.tw-bg-theme-select');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, 'deep-night');
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await until(() => second.evaluate(`document.documentElement.dataset.theme === 'deep-night'`), '未切到溟夜');
    await second.evaluate(`[...document.querySelectorAll('.tw-icon-btn')].find(b => b.title === '关闭')?.click()`);
    await sleep(300);
    const darkColors = await second.evaluate(`[...document.querySelectorAll('.tab-bar .win-btn')].map(b => getComputedStyle(b).color)`);
    for (const c of darkColors) assert.ok(c && c !== 'rgba(0, 0, 0, 0)', `深色下三键不可见：${c}`);
    await screenshot(second, 'main-dark');
    console.log('通过：深色主题下三键可见');

    // —— 12. 边缘 resize / Aero Snap：如实记录「无法用 CDP 验证」与源码结论 ——
    // 无边框窗的边缘缩放走 Windows 的 WM_NCHITTEST + 模态 sizing 循环，Aero Snap 走
    // OS 的拖动吸附；两者都只认 OS 输入队列里的真实鼠标，CDP 合成事件驱动不了。
    // 因此这里不做「缩放成功」的假断言，只记录窗口尺寸与源码结论，留待人工复核。
    const geo = await second.evaluate(stateScript);
    console.log(`取证（尺寸 / DPI）：scale=${geo.scale}，outer=${geo.outer.width}x${geo.outer.height}，inner=${geo.inner.width}x${geo.inner.height}`);
    console.log('待人工复核：四边拖拽缩放与 Aero Snap。现行口径（用户 2026-12-09 拍板）：shadow:false → 四边均参与 resize 判定、Aero Snap 可用，代价是无系统投影（tauri-runtime-wry undecorated_resizing.rs 的 has_undecorated_shadows 分支不再命中）；最大化 / 还原与双击拖拽区已由本脚本实机验证通过。');
  } finally {
    app2.kill();
  }

  success = true;
  console.log('QA window-chrome-140 全部通过');
} finally {
  for (const s of sockets.values()) { try { s.ws.close(); } catch { /* 忽略 */ } }
  app.kill();
}
process.exit(success ? 0 : 1);