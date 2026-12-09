// 诊断：霜晓主题 + 复用 profile 重开，能否复现「只剩顶栏一条、其余全空」。
// 同时对比 1.7.2 与 1.7.3，判断是否本版引入。
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { projectRoot, launchApp, waitExit, mainConn, readyApp } from './qa-160-lib.mjs';

const EXE = process.argv[2];
const THEME = process.argv[3] ?? 'frost-dawn';

const probe = `(() => {
  const g = sel => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { h: Math.round(b.height), w: Math.round(b.width), top: Math.round(b.top), vis: el.getClientRects().length > 0 };
  };
  return JSON.stringify({
    theme: document.documentElement.getAttribute('data-theme'),
    shell: g('.app-shell'), tabBar: g('.tab-bar'), tabBody: g('.tab-body'), shelf: g('.bookshelf'),
    win: { iw: innerWidth, ih: innerHeight },
    textLen: (document.body.innerText||'').length,
  });
})()`;

const run = async () => {
  let inst = await launchApp({ exe: EXE, tag: 'th' });
  const profile = inst.profileDir, data = inst.dataDir;
  try {
    const conn = await mainConn(inst);
    await readyApp(conn);
    // 切到霜晓
    await conn.evaluate(`localStorage.setItem('tw.theme', ${JSON.stringify(THEME)}); document.documentElement.setAttribute('data-theme', ${JSON.stringify(THEME)}); true`);
    await sleep(1200);
    console.log(`① 全新 + ${THEME}:`, await conn.evaluate(probe));
  } finally { try { inst.app.kill(); } catch {} await waitExit(inst); }

  // 复用 profile 重开（覆盖安装后的状态）
  inst = await launchApp({ exe: EXE, tag: 'th', dataDir: data, profileDir: profile });
  try {
    const conn = await mainConn(inst);
    await readyApp(conn, { allowOnboarding: false });
    await sleep(2500);
    console.log(`② 复用 profile（${THEME}）:`, await conn.evaluate(probe));
    await conn.shot(`diag173-theme-${THEME}`);
    const txt = await conn.evaluate(`(document.body.innerText||'').replace(/\\n/g,' | ').slice(0,200)`);
    console.log('   正文:', txt);
  } finally { try { inst.app.kill(); } catch {} await waitExit(inst); }
};

run().catch(e => { console.error('FAILED:', e.message); process.exitCode = 1; });
