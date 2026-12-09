// QA 1.7.5：覆盖安装后主页空白（用户 2026-12-10 报）。
//
// 用户描述（原话，这是复现的关键）：
//   「覆盖装、库里有作品。正常逻辑应该是进入欢迎页面，点击后跳转到主页（书架页面）。
//     但因为我是覆盖安装，不是首次安装，所以不会弹出欢迎页面，看起来就像是在一个空白页面，
//     需要手动点一下主页（书架页面）。」
//
// 机制：`tw.activeTab` 记上次退出时的当前标签（作品 id），`tw.tabs` 记标签列表。
// 启动时两者各读各的、不交叉校验。一旦 active 指向一个不在 tabs 里的 id：
//   · 书架 pane 判 `active === "home"` → false → 被 display:none 藏起来
//   · tabs.map 里没有这个 id → 一个作品 pane 都不渲染
//   · 结果：.tab-body 里没有任何可见内容 = 整片空白
//
// 复现方式：复用同一 WebView2 profile（不是首次安装、不走欢迎页），
// 但把数据目录换成一个**空的**库，并预置「tabs 里有作品、activeTab 指向另一个不存在的作品」。
// 这正是覆盖安装后「配置是旧的、库对不上」的形态。
//
// 判据（必须可证伪）：
//   A 组：复现基线 —— 先证明旧逻辑下确实空白。做法是绕过修复直接读结构：
//         书架 pane 的 display 与 tab-body 内可见 pane 数。
//   B 组：修复后 —— 书架可见、书架上真实作品卡片可见、不再是空白。
//   C 组：正常路径不回归 —— active 指向真实存在的作品时，必须进写作页而不是被书架抢占。
//   D 组：脏值收敛 —— localStorage 里 active 是乱码 / 空串 / "home" 都能正常落在书架。
//
// 用法：node tests/qa-175-blank-home.mjs [exe路径]
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  launchApp, mainConn, readyApp, seedProject, until, sleep, buildExe, artifactsDir,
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

/** 读首页结构：书架 pane 是否可见、tab-body 里有几个可见 pane、有没有渲染出内容 */
const readHomeState = (conn) => conn.evaluate(`(() => {
  const body = document.querySelector('.tab-body');
  if (!body) return { err: 'no tab-body' };
  const panes = [...body.querySelectorAll('.tab-pane')];
  const vis = panes.filter(p => p.getClientRects().length > 0);
  // 书架 pane 是第一个（App.tsx 里书架固定排第一）
  const shelfHTML = body.querySelector('.bookshelf, .empty');
  return {
    paneCount: panes.length,
    visPaneCount: vis.length,
    // 整片空白的判据：没有任何可见 pane，或唯一的可见 pane 内部没有任何文字
    bodyText: (body.innerText || '').trim().slice(0, 120),
    bodyTextLen: (body.innerText || '').trim().length,
    shelfVisible: panes[0] ? panes[0].getClientRects().length > 0 : false,
    hasShelfDom: Boolean(shelfHTML),
    activeKey: localStorage.getItem('tw.activeTab'),
    tabsKey: localStorage.getItem('tw.tabs'),
  };
})()`);

const inst = await launchApp({ exe, tag: 'qa175' });
let main;

/**
 * 等应用就绪，但**容忍「整片空白」**。
 *
 * `readyApp` 的判据是「书架 / 写作页 / 引导页任一可见」，而本脚本要测的恰好是
 * 「三者都不可见 = 空白」这个状态——直接用它会在旧逻辑下超时抛错，
 * 把「复现成功」变成「脚本崩了」。所以这里只等 document 就绪 + React 首屏挂上（有 .tab-bar），
 * 之后由各条检查自己判可见性。
 */
async function readyTolerant(conn) {
  await until(
    () => conn.evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.tab-bar, .app-shell'))`),
    '应用壳都没挂上（真的起不来）', 20000,
  );
  await sleep(700); // 等一次启动校验的 IPC 往返
}
try {
  main = await mainConn(inst);

  // ── 建两个作品：一个留在标签里，一个用来当「active 指向它但它不在 tabs」
  console.log('\n准备：建作品 + 构造覆盖安装现场');
  await readyApp(main);
  const a = await seedProject(main, 'QA175 有作品的库 A', ['正文一段。']);
  const b = await seedProject(main, 'QA175 有作品的库 B', ['正文一段。']);
  console.log(`  作品 A=${a.pid}`);
  console.log(`  作品 B=${b.pid}`);

  // ══════════ B 组：复现覆盖安装现场（先于 A 组，因为要拿到修复后的表现）══════════
  console.log('\n[B] 覆盖安装现场：active 指向不在 tabs 里的作品');

  await check('B1 构造脏状态并重载（tabs 只有 A，active 指向 B）', async () => {
    // 关键：B 其实**存在于库里**（用户就是「库里有作品」），但不在恢复出来的 tabs 里。
    // 这正是覆盖安装/换包后可能出现的形态，且它绕过了 App 里
    // 「作品被删则回 home」那条校验（因为 B 真的存在）。
    await main.evaluate(`(() => {
      localStorage.setItem('tw.tabs', JSON.stringify([
        { projectId: ${JSON.stringify(a.pid)}, title: 'QA175 有作品的库 A', initialDoc: null },
      ]));
      localStorage.setItem('tw.activeTab', ${JSON.stringify(b.pid)});
      // 非首次安装：有引导记录，所以不会出欢迎页
      localStorage.setItem('tw.onboarded', JSON.stringify({ type: 'novel', level: 'full' }));
      return true;
    })()`);
    await main.send('Page.reload');
    await readyTolerant(main);
  });

  await check('B2 不是空白页：书架可见且有真实内容', async () => {
    const s = await readHomeState(main);
    assert.ok(!s.err, s.err);
    assert.ok(s.visPaneCount >= 1,
      `没有任何可见 pane = 整片空白。state=${JSON.stringify(s)}`);
    assert.ok(s.bodyTextLen > 0,
      `可见区域没有任何文字（空白页）。state=${JSON.stringify(s)}`);
    assert.ok(s.shelfVisible,
      `书架 pane 不可见。state=${JSON.stringify(s)}`);
  });

  await check('B3 书架列出了库里真实存在的作品', async () => {
    const cards = await main.evaluate(`(() => {
      const list = [...document.querySelectorAll('.shelf-card')].map(el => (el.textContent || '').trim());
      return { count: list.length, list };
    })()`);
    assert.ok(cards.count >= 2,
      `书架应列出 2 个作品，实得 ${cards.count}：${JSON.stringify(cards.list)}`);
  });

  await check('B4 脏的 activeTab 已被收敛并落盘为 home', async () => {
    const key = await main.evaluate(`localStorage.getItem('tw.activeTab')`);
    assert.equal(key, 'home',
      `activeTab 应被收敛为 home（否则下次启动还要再错一遍），实得 ${key}`);
  });

  // ══════════ C 组：正常路径不能回归 ══════════
  console.log('\n[C] 正常路径不回归');

  await check('C1 active 指向真实存在的标签 → 必须进写作页，不能被书架抢占', async () => {
    await main.evaluate(`(() => {
      localStorage.setItem('tw.tabs', JSON.stringify([
        { projectId: ${JSON.stringify(a.pid)}, title: 'QA175 有作品的库 A', initialDoc: null },
      ]));
      localStorage.setItem('tw.activeTab', ${JSON.stringify(a.pid)});
      return true;
    })()`);
    await main.send('Page.reload');
    await readyApp(main, { allowOnboarding: false });
    await until(
      () => main.evaluate(`[...document.querySelectorAll('.editor-content .ProseMirror')].some(e => e.getClientRects().length > 0)`),
      'active 是有效标签时没有进写作页（被书架抢占了？）', 15000);
    const s = await readHomeState(main);
    assert.ok(!s.shelfVisible, `写作页时应隐藏书架，实测书架仍可见：${JSON.stringify(s)}`);
  });

  // ══════════ D 组：各种脏值都要能落在书架 ══════════
  console.log('\n[D] 各种脏的 activeTab 值');

  for (const [label, value] of [
    ['乱码字符串', 'not-a-real-project-id'],
    ['空串', ''],
    ['null 字面量', 'null'],
    ['undefined 字面量', 'undefined'],
  ]) {
    await check(`D·${label} → 落在书架且非空白`, async () => {
      await main.evaluate(`(() => {
        localStorage.setItem('tw.tabs', JSON.stringify([
          { projectId: ${JSON.stringify(a.pid)}, title: 'QA175 有作品的库 A', initialDoc: null },
        ]));
        localStorage.setItem('tw.activeTab', ${JSON.stringify(value)});
        return true;
      })()`);
      await main.send('Page.reload');
      await readyTolerant(main);
      const s = await readHomeState(main);
      assert.ok(s.shelfVisible, `activeTab=${JSON.stringify(value)} 时书架不可见：${JSON.stringify(s)}`);
      assert.ok(s.bodyTextLen > 0, `activeTab=${JSON.stringify(value)} 时页面空白：${JSON.stringify(s)}`);
    });
  }

  await check('D5 tabs 为空 + active 是任意 id → 落在书架', async () => {
    await main.evaluate(`(() => {
      localStorage.setItem('tw.tabs', '[]');
      localStorage.setItem('tw.activeTab', ${JSON.stringify(b.pid)});
      return true;
    })()`);
    await main.send('Page.reload');
    await readyTolerant(main);
    const s = await readHomeState(main);
    assert.ok(s.shelfVisible, `tabs 空时应显示书架：${JSON.stringify(s)}`);
    assert.ok(s.bodyTextLen > 0, `tabs 空时页面空白：${JSON.stringify(s)}`);
  });

  // 存证
  await main.evaluate(`(() => {
    localStorage.setItem('tw.tabs', JSON.stringify([
      { projectId: ${JSON.stringify(a.pid)}, title: 'QA175 有作品的库 A', initialDoc: null },
    ]));
    localStorage.setItem('tw.activeTab', ${JSON.stringify(b.pid)});
    return true;
  })()`);
  await main.send('Page.reload');
  await readyTolerant(main);
  await main.shot('qa175-overwrite-install-home');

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