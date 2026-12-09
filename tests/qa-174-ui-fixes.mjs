// QA 1.7.4 四项 UI 修正实机核验（CDP，双隔离铁律：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER）。
//
// 本轮改的四件事：
//   A. 脑图窗「收起」✕ 从拖拽条最左端挪到最右端（右上角，与系统窗关闭键同侧）。
//   B. AI 助手面板不再重复渲染「独立窗 / 回到侧边栏」——右栏头部与独立窗头部各只一处。
//   C. 右栏各面板的「独立窗」按钮统一成 .panel-expand 一款样式（原先大纲/角色/设定用
//      .tw-text-btn 无边框强调色文字，AI/资料库/灵感箱用 .panel-expand 带边框卡片）。
//   D. 独立窗跟随主窗换肤（原先各自 document 的 CSS 变量互不相通，主窗切了独立窗不变）。
//
// 判据刻意做成「可证伪」：
//   A 判 ✕ 的右边距到窗口右边 ≤ 一定值 **且** 在标题右侧（用相对关系，不用绝对坐标）。
//   B 判 mibi-head 里独立窗按钮数为 0（AiPanel 自己不再渲染），且 panel-title / desk-head 各 1。
//   C 判所有「独立窗」按钮的 computed 边框 / 颜色 / 字号完全一致（跨面板比对，不比常量）。
//   D 判主窗换肤后独立窗 documentElement.dataset.theme 跟着变，且 bg-editor 实际像素色变了。
//
// 用法：node tests/qa-174-ui-fixes.mjs [exe路径]
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import {
  launchApp, mainConn, windowConn, readyApp, seedProject, openProject,
  clickRail, clickTb, pickTheme, until, sleep, buildExe, artifactsDir,
} from './qa-160-lib.mjs';

const exe = process.argv[2] ? resolve(process.argv[2]) : buildExe;

let pass = 0;
let fail = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    failures.push(`${name}: ${e.message}`);
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

const inst = await launchApp({ exe, tag: 'qa174' });
let main;
try {
  main = await mainConn(inst);
  await readyApp(main);
  const { pid } = await seedProject(main, 'QA174 界面修正', ['第一段正文。', '第二段正文。']);
  await main.send('Page.reload');
  await readyApp(main, { allowOnboarding: false });
  await openProject(main, 'QA174 界面修正');
  console.log(`\n作品 pid=${pid}，进入写作页`);

  // ============ B：AI 面板不重复渲染独立窗按钮 ============
  console.log('\n[B] AI 助手面板按钮去重');
  await check('打开 AI 助手面板', async () => {
    assert.ok(await clickRail(main, 'AI 助手'), '右栏图标栏没有「AI 助手」按钮');
    await until(() => main.visible('.mibi-panel'), 'AI 面板未出现');
  });

  await check('B1 AiPanel 自己的 mibi-head 里不再有独立窗 / 回到侧边栏', async () => {
    const r = await main.evaluate(`(() => {
      const head = document.querySelector('.mibi-panel .mibi-head');
      if (!head) return { err: 'no mibi-head' };
      const btns = [...head.querySelectorAll('button')];
      return {
        total: btns.length,
        texts: btns.map(b => (b.textContent || '').trim()),
      };
    })()`);
    assert.ok(!r.err, r.err);
    assert.ok(!r.texts.includes('独立窗'), `mibi-head 里仍有「独立窗」：${JSON.stringify(r.texts)}`);
    assert.ok(!r.texts.includes('回到侧边栏'), `mibi-head 里仍有「回到侧边栏」：${JSON.stringify(r.texts)}`);
  });

  await check('B2 面板头层只有一个「独立窗」按钮', async () => {
    const r = await main.evaluate(`(() => {
      const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
      const all = [...(w ?? document).querySelectorAll('button')]
        .filter(b => b.getClientRects().length && (b.textContent || '').trim() === '独立窗');
      return { count: all.length, classes: all.map(b => b.className) };
    })()`);
    assert.equal(r.count, 1, `「独立窗」按钮应只有 1 个，实得 ${r.count}：${JSON.stringify(r.classes)}`);
  });

  // ============ C：跨面板「独立窗」按钮样式一致 ============
  console.log('\n[C] 各面板独立窗按钮样式统一');

  /** 收集「独立窗」按钮的 computed 指纹（边框 / 颜色 / 字号 / 圆角 / 内边距） */
  const fingerprint = () => main.evaluate(`(() => {
    const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
    const b = [...(w ?? document).querySelectorAll('button')]
      .find(x => x.getClientRects().length && (x.textContent || '').trim() === '独立窗');
    if (!b) return null;
    const cs = getComputedStyle(b);
    return {
      className: b.className,
      border: cs.borderTopWidth + ' ' + cs.borderTopStyle + ' ' + cs.borderTopColor,
      color: cs.color,
      background: cs.backgroundColor,
      fontSize: cs.fontSize,
      borderRadius: cs.borderTopLeftRadius,
      padding: cs.paddingTop + ' ' + cs.paddingRight + ' ' + cs.paddingBottom + ' ' + cs.paddingLeft,
    };
  })()`);

  const prints = {};
  for (const [label, railTitle] of [['AI 助手', 'AI 助手'], ['大纲', '大纲'], ['角色', '角色'], ['设定', '设定']]) {
    await check(`C·${label} 面板的独立窗按钮可测量`, async () => {
      // clickRail 是「切换」语义：面板已经开着时再点一次会把它关掉。
      // 这里先读当前开的是哪个面板，已经对了就不点（第一版在这里把 AI 面板点没了，
      // 表现为「AI 助手面板里找不到独立窗按钮」——是测试的锅，不是产品的）。
      const opened = await main.evaluate(`(() => {
        const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
        const btn = [...(w ?? document).querySelectorAll('.rail-btn')].find(b => b.title === ${JSON.stringify(railTitle)});
        return Boolean(btn && btn.classList.contains('active'));
      })()`);
      if (!opened) {
        assert.ok(await clickRail(main, railTitle), `图标栏没有「${railTitle}」`);
      }
      await sleep(400);
      const fp = await fingerprint();
      assert.ok(fp, `${label} 面板里找不到「独立窗」按钮`);
      prints[label] = fp;
    });
  }

  await check('C1 四个面板的按钮指纹完全一致', async () => {
    const keys = Object.keys(prints);
    assert.ok(keys.length >= 3, `可测面板太少：${JSON.stringify(keys)}`);
    const base = prints[keys[0]];
    for (const k of keys.slice(1)) {
      const cur = prints[k];
      for (const field of ['border', 'color', 'fontSize', 'borderRadius', 'padding']) {
        assert.equal(cur[field], base[field],
          `${k} 与 ${keys[0]} 的 ${field} 不一致：${cur[field]} vs ${base[field]}`);
      }
    }
  });

  await check('C2 全部走同一个类名 .panel-expand', async () => {
    for (const [k, fp] of Object.entries(prints)) {
      assert.equal(fp.className, 'panel-expand', `${k} 面板的按钮类是 ${fp.className}`);
    }
  });

  // ============ D：独立窗跟随主窗换肤 ============
  console.log('\n[D] 独立窗跟随主题');

  // 先切到默认主题作为起点
  await check('D0 起点主题 = default', async () => {
    await main.evaluate(`localStorage.setItem('tw.appearance', JSON.stringify({ themeId: 'default', highlightTheme: 'A', gridLine: 'none', gridColor: '' })); true`);
    await main.send('Page.reload');
    await readyApp(main, { allowOnboarding: false });
    await openProject(main, 'QA174 界面修正');
    const t = await main.evaluate(`document.documentElement.dataset.theme`);
    assert.equal(t, 'default', `起点主题应为 default，实得 ${t}`);
  });

  // 从写作页打开「角色」独立窗（右栏面板头部就有入口）
  await check('D1 打开角色独立窗', async () => {
    assert.ok(await clickRail(main, '角色'), '图标栏没有「角色」');
    await sleep(400);
    const ok = await main.evaluate(`(() => {
      const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
      const b = [...(w ?? document).querySelectorAll('button')]
        .find(x => x.getClientRects().length && (x.textContent || '').trim() === '独立窗');
      if (!b) return false; b.click(); return true;
    })()`);
    assert.ok(ok, '没点到独立窗按钮');
  });

  const panel = await windowConn(inst, 'view=panel', '角色独立窗未出现');
  await check('D2 独立窗初始主题与主窗一致', async () => {
    await until(() => panel.evaluate(`document.readyState === 'complete'`), '独立窗未就绪');
    // 1.7.5：`readyState === 'complete'` 不代表 `data-theme` 已落上 ——
    // `applyAppearance()` 在 main.tsx 的模块初始化里跑，可能晚于 DOM complete 一两个任务。
    // 直接断言会偶发拿到 undefined（实跑撞到过一次）。
    // 这里等它落值，再断言值是对的；等不到才是真问题。
    const t = await until(
      async () => {
        const v = await panel.evaluate(`document.documentElement.dataset.theme || null`);
        return v || null;
      },
      '独立窗始终没有 data-theme（applyAppearance 没跑）', 8000,
    );
    assert.equal(t, 'default', `独立窗初始主题应为 default，实得 ${t}`);
  });

  await check('D3 主窗切到石墨后，独立窗跟着变', async () => {
    // 走真实入口：设置 → 外观 → 「石墨」卡片（不是直接写 localStorage —— 那只是模拟了
    // storage 事件，验不到 setAppearance → 落盘 → 跨窗事件这整条链路）。
    await pickTheme(main, 'graphite');
    await until(async () => (await panel.evaluate(`document.documentElement.dataset.theme`)) === 'graphite',
      '独立窗主题没跟上（仍停在 default）', 8000);
  });

  await check('D4 独立窗实际像素色也变了（不只是 data-theme 属性）', async () => {
    // 注意：不能拿 body 的背景色当判据 —— 窗口是 transparent + 圆角，body 背景本来就是
    // rgba(0,0,0,0)，底色画在 .desk-window（--paper）。第一版就断言错了，是测试的锅。
    const v = await panel.evaluate(`(() => {
      const cs = getComputedStyle(document.documentElement);
      const desk = document.querySelector('.desk-window');
      return {
        themeId: document.documentElement.dataset.theme,
        bgCard: cs.getPropertyValue('--bg-card').trim(),
        bgBase: cs.getPropertyValue('--bg-base').trim(),
        textPrimary: cs.getPropertyValue('--text-primary').trim(),
        deskBg: desk ? getComputedStyle(desk).backgroundColor : null,
        deskBorder: desk ? getComputedStyle(desk).borderTopColor : null,
      };
    })()`);
    // 石墨是深色皮：卡片底不可能是纯白，正文色也不可能是深灰
    assert.notEqual(v.bgCard.toLowerCase(), '#ffffff',
      `独立窗 --bg-card 仍是白色，皮肤没真正换：${JSON.stringify(v)}`);
    const lum = hex => {
      const m = /^#([0-9a-f]{6})$/i.exec((hex || '').trim());
      if (!m) return null;
      const n = parseInt(m[1], 16);
      return ((n >> 16) & 255) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114;
    };
    const cardLum = lum(v.bgCard);
    assert.ok(cardLum !== null && cardLum < 128,
      `石墨下 --bg-card=${v.bgCard} 亮度 ${cardLum?.toFixed(1)}，不是深色`);
    // desk-window 是实际画底色的元素，必须也是深色（证明不只是变量变了、渲染没跟上）
    const deskRgb = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(v.deskBg || '');
    assert.ok(deskRgb, `.desk-window 背景取不到：${v.deskBg}`);
    const deskLum = Number(deskRgb[1]) * 0.299 + Number(deskRgb[2]) * 0.587 + Number(deskRgb[3]) * 0.114;
    assert.ok(deskLum < 128,
      `.desk-window 实际背景 ${v.deskBg} 亮度 ${deskLum.toFixed(1)}，仍是浅色`);
  });

  await check('D5 主窗切回浅色，独立窗也跟回', async () => {
    await pickTheme(main, 'default');
    await until(async () => (await panel.evaluate(`document.documentElement.dataset.theme`)) === 'default',
      '独立窗没跟回 default', 8000);
    const card = await panel.evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--bg-card').trim()`);
    assert.equal(card, '#ffffff', `切回浅色后 --bg-card 应为 #ffffff，实得 ${card}`);
  });

  // ============ A：脑图窗 ✕ 在右上角 ============
  console.log('\n[A] 脑图窗收起按钮位置');

  await check('A1 打开脑图独立窗', async () => {
    assert.ok(await clickTb(main, '脑图'), '顶栏没有「脑图」按钮');
    await sleep(1200);
  });

  const mind = await windowConn(inst, 'view=mindmap', '脑图独立窗未出现');
  await check('A2 ✕ 在拖拽条最右端（右上角），且标题在它左侧', async () => {
    await until(() => mind.evaluate(`document.readyState === 'complete'`), '脑图窗未就绪');
    const r = await until(async () => {
      const v = await mind.evaluate(`(() => {
        const strip = document.querySelector('.mm-strip');
        const btn = document.querySelector('.mm-strip-close');
        const title = document.querySelector('.mm-strip-title');
        if (!strip || !btn || !title) return null;
        const s = strip.getBoundingClientRect();
        const b = btn.getBoundingClientRect();
        const t = title.getBoundingClientRect();
        return {
          winW: window.innerWidth,
          stripRight: Math.round(s.right),
          btnLeft: Math.round(b.left),
          btnRight: Math.round(b.right),
          btnCenterY: Math.round(b.top + b.height / 2),
          stripCenterY: Math.round(s.top + s.height / 2),
          titleRight: Math.round(t.right),
          gapRight: Math.round(s.right - b.right),
        };
      })()`);
      return v && v.btnRight > 0 ? v : null;
    }, '脑图拖拽条元素未渲染', 10000);

    // 判据一：按钮右边缘贴近窗口右边（留 6px margin + 少量余量），不是贴在左边
    assert.ok(r.gapRight >= 0 && r.gapRight <= 16,
      `✕ 距条右端 ${r.gapRight}px（应 ≤16px 贴近右上角），实测 ${JSON.stringify(r)}`);
    // 判据二：标题完全在按钮左侧（证明按钮确实在标题之后 = 最右）
    assert.ok(r.titleRight <= r.btnLeft,
      `标题右边缘 ${r.titleRight} 应在按钮左边缘 ${r.btnLeft} 左侧`);
    // 判据三：按钮不贴左边（旧 bug 时 btnLeft ≈ 6）
    assert.ok(r.btnLeft > r.winW * 0.5,
      `✕ 左边缘 ${r.btnLeft} 仍在窗口左半区（窗宽 ${r.winW}），说明没挪到右边`);
  });

  await check('A3 ✕ 垂直居中于拖拽条', async () => {
    const r = await mind.evaluate(`(() => {
      const strip = document.querySelector('.mm-strip').getBoundingClientRect();
      const btn = document.querySelector('.mm-strip-close').getBoundingClientRect();
      return { off: Math.abs(Math.round((btn.top + btn.height/2) - (strip.top + strip.height/2))) };
    })()`);
    assert.ok(r.off <= 2, `✕ 垂直偏离条中心 ${r.off}px`);
  });

  await mind.shot('qa174-mindmap-close');
  await panel.shot('qa174-panel-theme');
  await main.shot('qa174-writer-ai-panel');

  console.log(`\n================ 结果 ================`);
  console.log(`通过 ${pass} / 失败 ${fail}`);
  if (fail) {
    console.log('\n失败清单：');
    for (const f of failures) console.log(`  · ${f}`);
  }
  console.log(`截图目录：${artifactsDir}`);
} finally {
  try { inst.app.kill(); } catch { /* 已退出 */ }
}

if (fail > 0) process.exitCode = 1;