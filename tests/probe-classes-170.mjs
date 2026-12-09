// 探针：dump 各面板 / 书架 / 顶栏 的真实可见文本元素 class，用于审计脚本选对采样点。
import { launchApp, mainConn, readyBookshelf, seedProject, openProject, clickRail, clickTb, until, sleep, buildExe } from './qa-160-lib.mjs';

const inst = await launchApp({ exe: buildExe, tag: 'probe-classes' });
let conn;
try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  await seedProject(conn, '类名探针', ['正文一段。']);
  await sleep(400);
  await conn.send('Page.reload');
  await until(() => conn.evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.bookshelf, .onboarding'))`), '重载未就绪');
  if (await conn.visible('.onboarding')) await conn.evaluate(`[...document.querySelectorAll('.onboarding-actions button')].find(b => b.textContent.trim() === '开始创作').click()`);
  await until(() => conn.visible('.bookshelf'), '书架未出现');
  await sleep(400);

  const dump = async (label, scope) => {
    const got = await conn.evaluate(`(() => {
      const root = document.querySelector(${JSON.stringify(scope)});
      if (!root) return null;
      const out = [];
      for (const el of root.querySelectorAll('*')) {
        if (!el.getClientRects().length) continue;
        // 只收「自己直接含文本」的元素
        const own = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim();
        if (!own) continue;
        out.push({ cls: el.className && typeof el.className === 'string' ? el.className : String(el.className), text: own.slice(0, 18), color: getComputedStyle(el).color });
        if (out.length >= 14) break;
      }
      return out;
    })()`);
    console.log(`\n=== ${label}（${scope}）===`);
    console.log(got ? JSON.stringify(got, null, 1) : '（scope 不存在）');
  };

  await dump('书架', '.bookshelf');
  await openProject(conn, '类名探针');
  await sleep(400);
  await dump('顶栏', '.top-toolbar');
  await dump('图标栏', '.icon-rail');
  await dump('状态栏', '.status-bar');
  await dump('标签栏', '.tab-bar');

  for (const label of ['大纲', '角色', '设定', '灵感', 'AI 助手', '资料库']) {
    const ok = await clickRail(conn, label);
    if (!ok) { console.log(`\n=== ${label}: 无 rail 按钮 ===`); continue; }
    await sleep(500);
    const cls = await conn.evaluate(`(() => {
      const p = [...document.querySelectorAll('.tw-panel, .panel-list, .mibi-panel')].find(x => x.getClientRects().length);
      return p ? (typeof p.className === 'string' ? p.className : String(p.className)) : null;
    })()`);
    console.log(`\n=== ${label} 面板根 class: ${cls} ===`);
    await dump(label, cls ? '.' + String(cls).split(' ').join('.') : '.tw-panel');
    await clickRail(conn, label);
    await sleep(300);
  }
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
  await sleep(600);
}