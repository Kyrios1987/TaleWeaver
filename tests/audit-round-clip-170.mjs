// 审计 B2：8px 圆角裁剪 × 弹窗 / 右键菜单（十套主题逐套，CDP 双隔离）
//
// 两个层次，缺一不可：
//
//  ① 像素层（证明裁剪真的在 WebView 画布上发生）
//     CDP 截图 → 解码 PNG → 看窗口四角 alpha 是否为 0（被 8px 圆角裁掉），
//     四边中点与角内 12px 是否为实心。这条只能靠截图验：CSS overflow 裁剪发生在
//     WebView 画布内，与「OS 层窗口裁 1px」是两件事（后者见 qa-window-border-160）。
//
//  ② 几何层（证明贴角弹层不会被弧切掉）
//     在**真实树行**上派发 contextmenu，但把 clientX/clientY 设成视口极角坐标，
//     逼 ContextMenu 走 clamp 分支（src/components/panels/PanelKit.tsx:143-150：
//     x = max(4, min(x, innerWidth - w - 4))，y 同理）。然后检查菜单矩形是否
//     整体落在视口内、且其外接角不越过 8px 圆角弧。
//
// 本轮修正的两个首版缺陷（必须写清，否则「0 问题」不可信）：
//   a) `Page.captureScreenshot` 在切主题后偶发挂死（首版跑出
//      `Warning: Detected unsettled top-level await`，进程卡住）。→ 加 8s 超时竞速。
//   b) 首版在视口极角直接 `document.elementFromPoint(x,y)` 拿目标再派发 contextmenu，
//      极角处根本没有树行，命中的是 .app-shell 之类的容器，React 的 onContextMenu
//      不触发 → 菜单从未打开，但脚本把 `opened: false` 静默跳过、还打印「问题 0」。
//      这种「没打开」不能算通过。→ 改成在真实 `.tw-leaf-row` 上派发，只把坐标设成极角；
//      并把「菜单必须打开」升级为硬断言（本轮核心）。
//
// 用法：node tests/audit-round-clip-170.mjs
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject, clickRail,
  pickTheme, artifactsDir, until, sleep, buildExe, ALL_THEME_IDS, THEME_NAMES,
  openSettings, closeSettings,
} from './qa-160-lib.mjs';
import { decodePng, pixelAt } from './diag-seam-scan.mjs';

/** 实跑目标：可用 argv[2] 指定（如 release/portable-1.7.1/TaleWeaver.exe），默认工作树构建。
 *  仅新增入口参数，不改任何断言口径。 */
const exe = process.argv[2] ? resolve(process.argv[2]) : buildExe;

const RADIUS = 8;
/** PanelKit 的 clamp 边距（PanelKit.tsx:147-148 写死 4） */
const CLAMP_MARGIN = 4;
const CORNERS = ['bottom-right', 'bottom-left', 'top-right', 'top-left'];

const inst = await launchApp({ exe, tag: 'audit-round-clip' });
let conn;
const report = {
  generatedAt: new Date().toISOString(),
  radius: RADIUS,
  clampMargin: CLAMP_MARGIN,
  themes: {},
  problems: [],
  menuProbe: { opened: 0, expected: 0, failures: [] },
  errors: [],
};

/** 带超时的截图解码（首版挂死就死在这里） */
const shoot = async (timeout = 8000) => {
  const task = conn.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const guard = sleep(timeout).then(() => { throw new Error(`Page.captureScreenshot 超过 ${timeout}ms 未返回`); });
  const r = await Promise.race([task, guard]);
  return decodePng(Buffer.from(r.data, 'base64'));
};

/** Tauri window 插件调用（最大化/还原等） */
const evaluateInvoke = cmd => conn.evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)})`);

try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  await conn.evaluate(`(() => {
    window.__qaErrors = [];
    window.addEventListener('error', e => window.__qaErrors.push(String(e.message)));
    window.addEventListener('unhandledrejection', e => window.__qaErrors.push('rejection: ' + String(e.reason)));
  })()`);
  await seedProject(conn, '圆角审计', ['沈砚舟握着玄铁令走进雨里。']);
  await openProject(conn, '圆角审计');
  await sleep(400);

  // —— 造树行：右键菜单只挂在真实树行上（.tw-leaf-row 带 onContextMenu）——
  await clickRail(conn, '角色');
  await sleep(400);
  for (let i = 0; i < 2; i++) {
    const created = await conn.evaluate(`(() => {
      const b = [...document.querySelectorAll('.tw-panel.role button')].find(x => (x.textContent||'').includes('新建角色'));
      if (!b) return false; b.click(); return true;
    })()`);
    if (!created) throw new Error('角色面板找不到「新建角色」按钮');
    await sleep(500);
  }
  const roleRows = await conn.evaluate(`document.querySelectorAll('.tw-panel.role .tw-leaf-row').length`);
  console.log(`造数据：角色树行 ${roleRows} 条`);
  assert.ok(roleRows > 0, `角色面板没有可用于右键的真实树行：${roleRows}`);

  /** ① 像素层：四角 alpha 必须 0；四边中点与角内 12px 必须实心 */
  const cornerProbe = async () => {
    const png = await shoot();
    const W = png.w, H = png.h;
    const at = (x, y) => {
      const p = pixelAt(png, x, y);
      return { x, y, a: p[3] ?? 255, rgb: [p[0], p[1], p[2]] };
    };
    /**
     * 沿左上角对角线向内扫，找第一处 alpha>250 的像素。
     * 目的：证明「透明角」是 8px 圆弧裁出来的，而不是「整张截图四周都透明」
     * （后者也会让 (0,0) alpha=0，是典型假绿）。
     *
     * 几何推导（首版这里写错了，记下来免得重犯）：
     *   圆角弧的圆心在 (R, R)，半径 R。沿对角线 (0,0)→(R,R) 方向往里走，
     *   与圆的交点到角的距离是  R·√2 − R = R·(√2 − 1) ≈ 0.414R。
     *   **不是 R。** 首版按「≈ R·dpr」判，于是把正确的 4.24px 误判成「太靠内」，
     *   十套主题各报一条 diag-out-of-range（10 条假问题）。产品没问题，是我算错了。
     *   正确期望：R·dpr·(√2−1)。R=8、dpr=1.25 → 8×1.25×0.414 = 4.14px。
     * 判据：±1.5 物理像素容差（抗抗锯齿与取整）。只作旁证，硬判据仍是
     * 四角 alpha≈0 + 四边中点 alpha=255。
     */
    const diagScan = (limit = 40) => {
      for (let d = 1; d <= limit; d++) {
        const p = pixelAt(png, d, d);
        if ((p[3] ?? 255) > 250) return { d, dist: Math.round(d * Math.SQRT2 * 100) / 100 };
      }
      return { d: null, dist: null };
    };
    return {
      size: { W, H, ch: png.ch },
      corners: {
        'top-left': at(0, 0),
        'top-right': at(W - 1, 0),
        'bottom-left': at(0, H - 1),
        'bottom-right': at(W - 1, H - 1),
      },
      edges: {
        top: at(W >> 1, 0),
        bottom: at(W >> 1, H - 1),
        left: at(0, H >> 1),
        right: at(W - 1, H >> 1),
      },
      inside: { 'top-left': at(12, 12), 'bottom-right': at(W - 13, H - 13) },
      diag: diagScan(),
      dpr: await conn.evaluate(`window.devicePixelRatio`),
    };
  };

  /**
   * 确保角色面板打开。
   * 注意：clickRail 是**开关**语义（点一次开、再点一次关）。首版在四个角各调一次
   * clickRail('角色')，于是面板在开 / 关 / 开 / 关 之间来回切——偶数次探测时面板恰好
   * 是关的，.tw-leaf-row 不可见，菜单打不开，20/40 失败。
   * 这不是产品问题，是我把「开关」当「确保」用了。改为：先查可见性，不可见才点。
   */
  const ensureRolePanel = async () => {
    const visible = await conn.evaluate(`(() => {
      const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
      const p = [...(w ?? document).querySelectorAll('.tw-panel.role')].find(x => x.getClientRects().length > 0);
      return Boolean(p);
    })()`);
    if (!visible) {
      const ok = await clickRail(conn, '角色');
      if (!ok) throw new Error('图标栏「角色」按钮未找到');
      await until(() => conn.evaluate(`Boolean([...document.querySelectorAll('.tw-panel.role')].find(x => x.getClientRects().length))`),
        '角色面板未打开');
    }
    await sleep(220);
  };

  /**
   * ② 几何层：在真实树行上派发 contextmenu，坐标取视口极角。
   * 返回 { opened, rect, ... } —— opened=false 会被上游记成失败，不再静默放过。
   */
  const menuAtCorner = async corner => {
    await ensureRolePanel();
    const fired = await conn.evaluate(`(() => {
      const row = [...document.querySelectorAll('.tw-panel.role .tw-leaf-row')].find(x => x.getClientRects().length);
      if (!row) return { ok: false, reason: '无可见树行' };
      const vw = window.innerWidth, vh = window.innerHeight;
      const map = {
        'bottom-right': [vw - 2, vh - 2],
        'bottom-left': [2, vh - 2],
        'top-right': [vw - 2, 2],
        'top-left': [2, 2],
      };
      const [cx, cy] = map[${JSON.stringify(corner)}];
      row.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, view: window, button: 2, buttons: 2, clientX: cx, clientY: cy,
      }));
      return { ok: true, vw, vh, cx, cy, rowTag: row.className };
    })()`);
    if (!fired.ok) return { opened: false, reason: fired.reason };
    await sleep(300);
    const menu = await conn.evaluate(`(() => {
      const el = [...document.querySelectorAll('.tw-menu')].find(x => x.getClientRects().length);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        x: r.x, y: r.y, right: r.right, bottom: r.bottom, w: r.width, h: r.height,
        vw: window.innerWidth, vh: window.innerHeight,
        items: el.querySelectorAll('.tw-menu-item').length,
        radius: getComputedStyle(el).borderRadius,
      };
    })()`);
    // 关菜单：Escape 是 ContextMenu 的 document keydown（捕获阶段）
    await conn.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`);
    await sleep(180);
    const stillOpen = await conn.evaluate(`[...document.querySelectorAll('.tw-menu')].some(x => x.getClientRects().length)`);
    return { opened: Boolean(menu), fired, menu, stillOpen };
  };

  /**
   * 越界判定：
   *  · 矩形必须整体落在视口内（留 CLAMP_MARGIN 余量）
   *  · 若同时贴右边与下边，其外接角到圆角弧心的距离不得 > RADIUS
   *    （>RADIUS 即说明落在圆角弧外侧 = 被裁区域）
   */
  const geometryProblems = m => {
    const out = [];
    if (m.x < -0.5 || m.y < -0.5 || m.right > m.vw + 0.5 || m.bottom > m.vh + 0.5) {
      out.push(`菜单越出视口：rect=(${m.x.toFixed(1)},${m.y.toFixed(1)})-(${m.right.toFixed(1)},${m.bottom.toFixed(1)}) 视口=${m.vw}x${m.vh}`);
    }
    const pairs = [
      ['right', 'bottom', m.vw - RADIUS, m.vh - RADIUS, m.right, m.bottom],
      ['left', 'bottom', RADIUS, m.vh - RADIUS, m.x, m.bottom],
      ['right', 'top', m.vw - RADIUS, RADIUS, m.right, m.y],
      ['left', 'top', RADIUS, RADIUS, m.x, m.y],
    ];
    for (const [e1, e2, cx, cy, px, py] of pairs) {
      const nearE1 = e1 === 'right' ? px > m.vw - RADIUS : px < RADIUS;
      const nearE2 = e2 === 'bottom' ? py > m.vh - RADIUS : py < RADIUS;
      if (!nearE1 || !nearE2) continue;
      const dist = Math.hypot(px - cx, py - cy);
      if (dist > RADIUS) {
        out.push(`菜单${e2 === 'bottom' ? '下' : '上'}${e1 === 'right' ? '右' : '左'}角落在 ${RADIUS}px 圆角弧外：距弧心 ${dist.toFixed(2)}px > ${RADIUS}px`);
      }
    }
    return out;
  };

  for (const id of ALL_THEME_IDS) {
    await openProject(conn, '圆角审计');
    await pickTheme(conn, id);
    const t = { name: THEME_NAMES[id] };

    // ① 像素
    t.pixels = await cornerProbe();
    for (const [k, v] of Object.entries(t.pixels.corners)) {
      if (v.a > 8) {
        report.problems.push({ theme: id, ui: '圆角像素', kind: 'corner-not-clipped', detail: `${k} alpha=${v.a}（应 ≈0）` });
      }
    }
    for (const [k, v] of Object.entries(t.pixels.edges)) {
      if (v.a < 250) {
        report.problems.push({ theme: id, ui: '圆角像素', kind: 'edge-transparent', detail: `${k} 边中点 alpha=${v.a}（应 255）` });
      }
    }
    for (const [k, v] of Object.entries(t.pixels.inside)) {
      if (v.a < 250) {
        report.problems.push({ theme: id, ui: '圆角像素', kind: 'inside-transparent', detail: `角内 12px ${k} alpha=${v.a}（应 255）` });
      }
    }
    // 对角扫描旁证：透明区不得过大（否则四角 alpha=0 也能通过，是假绿）
    // 期望 = R·dpr·(√2−1)（弧与对角线交点距角的距离），误差 ±1.5 物理像素
    if (t.pixels.diag.d === null) {
      report.problems.push({ theme: id, ui: '圆角像素', kind: 'diag-never-solid', detail: '沿对角线 40px 内都是透明，透明区过大' });
    } else {
      const want = RADIUS * t.pixels.dpr * (Math.SQRT2 - 1);
      const tol = 1.5;
      if (Math.abs(t.pixels.diag.dist - want) > tol) {
        report.problems.push({
          theme: id, ui: '圆角像素', kind: 'diag-out-of-range',
          detail: `对角首个实心点距角 ${t.pixels.diag.dist}px，期望 ${want.toFixed(2)}±${tol}px（R=8 × dpr=${t.pixels.dpr} × (√2−1)）`,
        });
      }
    }

    // ② 菜单几何
    t.menus = {};
    for (const corner of CORNERS) {
      const r = await menuAtCorner(corner);
      t.menus[corner] = r;
      report.menuProbe.expected++;
      if (!r.opened) {
        report.menuProbe.failures.push({ theme: id, corner, reason: r.reason ?? '菜单未打开' });
        report.problems.push({
          theme: id, ui: `右键菜单@${corner}`, kind: 'menu-not-opened',
          detail: `真实树行上派发 contextmenu 后菜单没打开（${r.reason ?? '未知'}）→ 该角几何未验，不能算通过`,
        });
        continue;
      }
      report.menuProbe.opened++;
      if (r.stillOpen) {
        report.problems.push({ theme: id, ui: `右键菜单@${corner}`, kind: 'menu-not-closed', detail: 'Escape 后菜单仍可见' });
      }
      for (const bad of geometryProblems(r.menu)) {
        report.problems.push({ theme: id, ui: `右键菜单@${corner}`, kind: 'clip-geometry', detail: bad, menu: r.menu });
      }
    }

    report.themes[id] = t;
    const bad = report.problems.filter(p => p.theme === id).length;
    const alphaOf = k => t.pixels.corners[k].a;
    console.log(`[${id}] 四角 alpha=${['top-left', 'top-right', 'bottom-right', 'bottom-left'].map(alphaOf).join('/')}`
      + ` 边中点=${['top', 'bottom', 'left', 'right'].map(k => t.pixels.edges[k].a).join('/')}`
      + ` 对角=${t.pixels.diag.dist ?? '∞'}px(dpr=${t.pixels.dpr})`
      + ` 菜单 ${Object.values(t.menus).filter(m => m.opened).length}/4`
      + ` 问题 ${bad}`);
  }

  // ============ ③ 弹窗 × 圆角（设置弹窗是最大的一个，最容易被裁 / 溢出）============
  // 目的：不是验「弹窗自己有没有圆角」（它有 12px，与窗口 8px 无关），而是验
  //      「弹窗在最大内容量时是否仍完整落在视口内、不被窗口裁掉，且四角/四边都可点到」。
  report.modals = {};
  for (const id of ALL_THEME_IDS) {
    await openProject(conn, '圆角审计');
    await pickTheme(conn, id);
    await openSettings(conn, '外观');
    await until(() => conn.visible('.tw-modal.tw-settings'), '设置弹窗未打开');
    const m = await conn.evaluate(`(() => {
      const el = [...document.querySelectorAll('.tw-modal.tw-settings')].find(x => x.getClientRects().length);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const mask = el.closest('.tw-modal-mask') ?? el.parentElement;
      const mr = mask?.getBoundingClientRect();
      return {
        x: r.x, y: r.y, right: r.right, bottom: r.bottom, w: r.width, h: r.height,
        vw: window.innerWidth, vh: window.innerHeight,
        radius: cs.borderRadius, overflow: cs.overflow,
        maskH: mr ? mr.height : null,
        /**
         * 角内命中检查：必须取「角内 14px」而不是「角内 2px」。
         * 第一版取 (right-2, y+2) —— 弹窗自带 12px 圆角，2px 处本就在弧外，
         * elementFromPoint 按规范返回背后的 mask 是**正确行为**，不是缺陷。
         * 我把正确的 CSS 圆角语义误判成「角被裁」，十套主题各报 2 条假问题（已修）。
         * 改取 14px（> 12px 圆角半径），该点应落在弹窗自身或其子元素上。
         */
        hitTR: (() => { const e = document.elementFromPoint(r.right - 14, r.y + 14); return e ? String(e.className || e.tagName) : 'none'; })(),
        hitBL: (() => { const e = document.elementFromPoint(r.x + 14, r.bottom - 14); return e ? String(e.className || e.tagName) : 'none'; })(),
        /** 反向取证：角部 2px 处命中 mask 是期望行为（证明圆角真的在） */
        cornerOutside: (() => { const e = document.elementFromPoint(r.right - 1, r.y + 1); return e ? String(e.className || e.tagName) : 'none'; })(),
      };
    })()`);
    report.modals[id] = m;
    if (!m) {
      report.problems.push({ theme: id, ui: '设置弹窗', kind: 'modal-not-opened', detail: '设置弹窗未打开' });
    } else {
      if (m.x < -0.5 || m.y < -0.5 || m.right > m.vw + 0.5 || m.bottom > m.vh + 0.5) {
        report.problems.push({ theme: id, ui: '设置弹窗', kind: 'modal-out-of-viewport', detail: `rect=(${m.x.toFixed(1)},${m.y.toFixed(1)})-(${m.right.toFixed(1)},${m.bottom.toFixed(1)}) 视口=${m.vw}x${m.vh}` });
      }
      // 弹窗四角 14px 处必须仍属于弹窗自身（或其子元素），不能落到 mask 上
      for (const k of ['hitTR', 'hitBL']) {
        if (m[k] === 'none' || /tw-modal-mask/.test(m[k])) {
          report.problems.push({ theme: id, ui: '设置弹窗', kind: 'modal-corner-clipped', detail: `${k} 命中 ${m[k]}（角内 14px 仍应为弹窗自身或其子元素）` });
        }
      }
      // 反向取证：角部 1px 处命中 mask 是**期望**行为（证明 12px 圆角真的在裁）
      if (!/tw-modal-mask/.test(String(m.cornerOutside))) {
        report.problems.push({ theme: id, ui: '设置弹窗', kind: 'modal-corner-not-rounded', detail: `角部 1px 处命中 ${m.cornerOutside}，期望 tw-modal-mask（说明弹窗 12px 圆角没生效）` });
      }
    }
    console.log(`[${id}] 设置弹窗 ${m ? `${Math.round(m.w)}x${Math.round(m.h)} @(${Math.round(m.x)},${Math.round(m.y)}) 圆角=${m.radius}` : '未打开'}`);
    await closeSettings(conn);
    await sleep(220);
  }

  // ============ ④ 最大化必须恢复直角（否则屏幕四角露出桌面）============
  // .app-shell.maximized { border-radius: 0 } 是 1.7.0 #12 定的（styles.css:6274-6278）。
  // 若这条失效，最大化时四角会是透明的 → 直接看到桌面背景，是明显视觉缺陷。
  report.maximized = {};
  await openProject(conn, '圆角审计');
  await evaluateInvoke('plugin:window|toggle_maximize');
  await until(async () => await conn.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|is_maximized')`), '最大化未生效');
  await sleep(700);
  {
    const png = await shoot();
    const W = png.w, H = png.h;
    const at = (x, y) => (pixelAt(png, x, y)[3] ?? 255);
    const corners = { 'top-left': at(0, 0), 'top-right': at(W - 1, 0), 'bottom-left': at(0, H - 1), 'bottom-right': at(W - 1, H - 1) };
    const cls = await conn.evaluate(`document.querySelector('.app-shell')?.className ?? ''`);
    report.maximized = { corners, size: { W, H }, className: cls };
    for (const [k, a] of Object.entries(corners)) {
      if (a < 250) {
        report.problems.push({ theme: '-', ui: '最大化', kind: 'maximized-corner-transparent', detail: `${k} alpha=${a}（最大化应直角、四角不透明，否则露出桌面）` });
      }
    }
    console.log(`最大化：.app-shell class="${cls}" 四角 alpha=${Object.values(corners).join('/')}`);
    // 还原
    await evaluateInvoke('plugin:window|toggle_maximize');
    await until(async () => !(await conn.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|is_maximized')`)), '还原未生效');
    await sleep(600);
    const back = await shoot();
    const backCorner = pixelAt(back, 0, 0)[3] ?? 255;
    report.maximized.afterRestoreCornerAlpha = backCorner;
    if (backCorner > 8) {
      report.problems.push({ theme: '-', ui: '最大化', kind: 'restore-corner-not-clipped', detail: `还原后左上角 alpha=${backCorner}（应恢复 8px 圆角裁剪 ≈0）` });
    }
    console.log(`还原：左上角 alpha=${backCorner}（应 ≈0，圆角恢复）`);
  }

  report.errors = await conn.evaluate(`window.__qaErrors ?? []`);
  writeFileSync(join(artifactsDir, 'audit-170-round-clip.json'), JSON.stringify(report, null, 2));
  console.log(`\n汇总：菜单打开 ${report.menuProbe.opened}/${report.menuProbe.expected}；问题 ${report.problems.length}；前端异常 ${report.errors.length}`);
  for (const f of report.menuProbe.failures) console.log(`  未打开 [${f.theme}] ${f.corner}: ${f.reason}`);
  for (const p of report.problems) console.log(`  - [${p.theme}] ${p.ui} ${p.kind}: ${p.detail}`);

  // —— 硬断言（本轮核心：不许静默放过「没打开」）——
  assert.deepEqual(report.errors, [], `运行期出现未捕获前端异常：${JSON.stringify(report.errors)}`);
  assert.equal(report.menuProbe.opened, report.menuProbe.expected,
    `右键菜单有 ${report.menuProbe.expected - report.menuProbe.opened} 次未打开，这些角的几何未被验证：${JSON.stringify(report.menuProbe.failures.slice(0, 4))}`);
  const clipProblems = report.problems.filter(p => ['clip-geometry', 'menu-not-opened', 'modal-out-of-viewport', 'modal-corner-clipped', 'modal-corner-not-rounded', 'modal-not-opened', 'maximized-corner-transparent', 'restore-corner-not-clipped', 'corner-not-clipped', 'edge-transparent', 'inside-transparent', 'diag-never-solid', 'diag-out-of-range'].includes(p.kind));
  assert.deepEqual(clipProblems, [], `存在圆角裁剪问题：${JSON.stringify(clipProblems.slice(0, 6))}`);
  console.log('\n通过：十套主题下四角均被 8px 圆角裁掉（对角交点 4.24px = 8×1.25×(√2−1)，非透明区过大）、'
    + '四边与角内实心、贴角右键菜单 40/40 全部打开且未越出圆角弧、设置弹窗完整落在视口内且四角命中自身、最大化四角转直角且还原后圆角恢复');
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
  await sleep(700);
}