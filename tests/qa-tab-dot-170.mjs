// 审计补测：未保存圆点的完整生命周期（点亮 → 落盘 → 熄灭）
//
// 为什么单独补：现有断言只覆盖「打字后 dirty 红点出现」
//   · tests/qa-window-chrome-140.mjs:426  until(.tab-item.active .tab-dot.dirty)
//   · tests/qa-tabs-chrome-170.mjs:288-289 同上
// 「保存成功后 .dirty 必须移除」在 1.7.0 新标签结构（.tab-inner 包裹层）下没有断言。
// qa-reddot-package-assets-130 覆盖了「补落盘成功即熄红」逻辑，但那是 1.3.0 口径，
// 1.7.0 的 .tab-dot 结构变过（移到 .tab-inner 内），需在新结构上重新确认。
//
// 三段：
//   ① 打字 → .tab-dot 带 .dirty（且是红色系，不是普通灰点）
//   ② 等自动保存落盘（等 generation 推进 + 圆点 class 去掉 dirty）
//   ③ 再打字 → 再次变红（证明是可重复的生命周期，不是一次性状态）
//
// 用法：node tests/qa-tab-dot-170.mjs [exe路径]
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject,
  artifactsDir, until, sleep, buildExe,
} from './qa-160-lib.mjs';

const exe = resolve(process.argv[2] ?? buildExe);
const inst = await launchApp({ exe, tag: 'qa-tab-dot-170' });
let conn;
const log = [];
try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  const { pid, doc } = await seedProject(conn, '圆点往返', ['第一段底稿。']);
  await openProject(conn, '圆点往返');
  await until(() => conn.visible('.editor-content .ProseMirror'), '编辑器未就绪');
  await sleep(600);

  /** 读当前活动标签的圆点状态 + 计算色 + 落盘 generation */
  const readDot = async () => {
    const ui = await conn.evaluate(`(() => {
      const tab = [...document.querySelectorAll('.tab-item:not(.tab-home)')].find(t => t.classList.contains('active'));
      if (!tab) return { found: false };
      const dot = tab.querySelector('.tab-dot');
      if (!dot) return { found: false, reason: '无 .tab-dot' };
      const cs = getComputedStyle(dot);
      const inner = tab.querySelector('.tab-inner');
      return {
        found: true,
        dirty: dot.classList.contains('dirty'),
        classes: dot.className,
        bg: cs.backgroundColor,
        display: cs.display,
        hit: (() => { const r = dot.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })(),
        dotInsideInner: Boolean(inner && inner.contains(dot)),
        title: tab.querySelector('.tab-title')?.textContent ?? '',
        /** 圆点自带 title 提示（App.tsx:297）：dirty→有未保存的改动 / saved→已保存 */
        dotTitle: dot.title ?? '',
        /** 圆点本身不应承载点击（App.tsx:295-298 无 onClick）；pointer-events:none 后命中归 .tab-inner */
        dotHasOnClick: typeof dot.onclick === 'function',
        dotPointerEvents: cs.pointerEvents,
      };
    })()`);
    const gen = await conn.evaluate(
      `window.__TAURI_INTERNALS__.invoke('project_request', { method: 'GET', path: '/projects/${pid}/documents/${doc}' })`,
    ).then(r => (r && typeof r === 'object' ? r.generation : r)).catch(() => null);
    return { ui, gen };
  };

  const typeMore = async text => {
    await conn.evaluate(`(() => {
      const ed = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
      ed.focus();
      const sel = window.getSelection(); const r = document.createRange();
      r.selectNodeContents(ed); r.collapse(false); sel.removeAllRanges(); sel.addRange(r);
      return true;
    })()`);
    await conn.send('Input.insertText', { text });
  };

  // ===== 0. 基线：刚打开时不应是 dirty =====
  const base = await readDot();
  console.log('S0 基线:', JSON.stringify(base));
  assert.ok(base.ui.found, `活动标签没有 .tab-dot：${JSON.stringify(base.ui)}`);
  assert.equal(base.ui.dotInsideInner, true, `.tab-dot 应在 .tab-inner 内（1.7.0 #13 结构）：${JSON.stringify(base.ui)}`);
  const baseDirty = base.ui.dirty;

  // ===== 1. 打字 → 应变红 =====
  await typeMore('第二段打字触发红点。');
  await until(async () => (await readDot()).ui.dirty, '打字后圆点未变 dirty', 8000);
  const dirty = await readDot();
  console.log('S1 打字后:', JSON.stringify(dirty));
  assert.equal(dirty.ui.dirty, true, '打字后 .tab-dot 应带 dirty');
  assert.match(String(dirty.ui.classes), /tab-dot/, `class 应含 tab-dot：${dirty.ui.classes}`);
  // 尺寸必须可见（0 宽高的圆点等于看不见）
  assert.ok(dirty.ui.hit.w > 0 && dirty.ui.hit.h > 0,
    `dirty 圆点尺寸为 0，肉眼不可见：${JSON.stringify(dirty.ui.hit)}`);
  // 红色系判定：R 分量显著高于 G/B
  const rgb = /rgba?\(([^)]+)\)/.exec(String(dirty.ui.bg));
  assert.ok(rgb, `圆点背景色解析失败：${dirty.ui.bg}`);
  const [r, g, b] = rgb[1].split(',').map(v => parseFloat(v.trim()));
  assert.ok(r > g + 40 && r > b + 40,
    `dirty 圆点应是红色系（R 明显高于 G/B）：rgb(${r},${g},${b})`);
  log.push({ stage: 'S1', gen: dirty.gen, dirty: true, bg: dirty.ui.bg });

  // ===== 2. 等自动保存落盘 → 应熄灭 =====
  await until(async () => !(await readDot()).ui.dirty, '自动保存后圆点未熄灭（.dirty 仍在）', 20000);
  const saved = await readDot();
  console.log('S2 落盘后:', JSON.stringify(saved));
  assert.equal(saved.ui.dirty, false, '落盘后 .tab-dot 不应再带 dirty');
  assert.ok(saved.gen !== null && dirty.gen !== null && saved.gen > dirty.gen,
    `落盘后 generation 应推进：打字时 ${dirty.gen} → 落盘后 ${saved.gen}`);
  // 落盘真值：后端 GET 读回刚打的字（不只信 class）
  const body = await conn.evaluate(
    `window.__TAURI_INTERNALS__.invoke('project_request', { method: 'GET', path: '/projects/${pid}/documents/${doc}' })`,
  );
  const txt = JSON.stringify(body);
  assert.ok(txt.includes('第二段打字触发红点'), `后端未落盘刚打的字：${txt.slice(0, 300)}`);
  console.log(`S2 后端 GET generation=${body.generation}，含新字=true`);
  log.push({ stage: 'S2', gen: saved.gen, dirty: false });

  // ===== 3. 再打字 → 应再次变红（生命周期可重复）=====
  await typeMore('第三段再触发一次。');
  await until(async () => (await readDot()).ui.dirty, '第二次打字后圆点未变 dirty', 8000);
  const again = await readDot();
  console.log('S3 再打字后:', JSON.stringify(again));
  assert.equal(again.ui.dirty, true, '第二次打字后应再次变红');
  log.push({ stage: 'S3', gen: again.gen, dirty: true });

  // ===== 3b. 圆点自身的辅助信息与命中语义（1.7.0 pointer-events 修复后必须仍正确）=====
  // App.tsx:295-298 的 .tab-dot 只是 <span>，没有 onClick；样式上让出鼠标命中（pointer-events:none）。
  // 关键：它必须仍带 title 提示（无障碍/悬停说明），且不得因为让出命中而让「点圆点=点标签」失效。
  const dotMeta = await conn.evaluate(`(() => {
    const tab = [...document.querySelectorAll('.tab-item:not(.tab-home)')].find(t => t.classList.contains('active'));
    const dot = tab?.querySelector('.tab-dot');
    if (!dot) return null;
    const r = dot.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return {
      pointerEvents: getComputedStyle(dot).pointerEvents,
      title: dot.title,
      hitAtDotCente: hit ? String(hit.className?.baseVal ?? hit.className ?? hit.tagName) : 'none',
      hitInTab: Boolean(hit && hit.closest('.tab-item') === tab),
    };
  })()`);
  console.log('S3b 圆点元信息:', JSON.stringify(dotMeta));
  assert.ok(dotMeta, '读不到圆点元信息');
  assert.equal(dotMeta.pointerEvents, 'none',
    `圆点应让出鼠标命中（否则拖拽会被打断）：pointer-events=${dotMeta.pointerEvents}`);
  assert.match(String(dotMeta.title), /未保存|已保存/,
    `圆点应带「未保存/已保存」title 提示（App.tsx:297）：${JSON.stringify(dotMeta.title)}`);
  assert.equal(dotMeta.hitInTab, true,
    `圆点中心的命中应仍归属该标签（让出的是圆点自身，不是整标签）：${JSON.stringify(dotMeta)}`);
  log.push({ stage: 'S3b', pointerEvents: dotMeta.pointerEvents, title: dotMeta.title, hitAtDotCente: dotMeta.hitAtDotCente });

  // ===== 4. 再次落盘熄灭（证明可反复，不是一次性）=====
  await until(async () => !(await readDot()).ui.dirty, '第二次落盘后圆点未熄灭', 20000);
  const saved2 = await readDot();
  console.log('S4 再落盘后:', JSON.stringify(saved2));
  assert.equal(saved2.ui.dirty, false, '第二次落盘后应再次熄灭');
  log.push({ stage: 'S4', gen: saved2.gen, dirty: false });

  const errs = await conn.evaluate(`(window.__qaErrors ?? [])`);
  console.log('\n汇总：点亮 → 熄灭 → 再点亮 → 再熄灭 全通过');
  console.log('圆点位于 .tab-inner 内 =', base.ui.dotInsideInner, '；dirty 色 =', dirty.ui.bg);
  console.log('阶段流水:', JSON.stringify(log));
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
  await sleep(700);
}