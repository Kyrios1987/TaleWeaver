// 诊断：覆盖安装后启动落在主页，内容却是空白。
// 用「复用同一 WebView2 profile」重开，模拟覆盖安装后的真实状态（localStorage 都有值）。
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { projectRoot, launchApp, waitExit, mainConn, readyApp, connect, until } from './qa-160-lib.mjs';

const EXE = process.argv[2] ?? resolve(projectRoot, 'release/portable-1.7.3/TaleWeaver.exe');

const probe = `(() => {
  const vis = el => el && el.getClientRects().length > 0;
  const grab = sel => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { w: Math.round(b.width), h: Math.round(b.height), top: Math.round(b.top), vis: vis(el),
             display: getComputedStyle(el).display, cls: el.className };
  };
  return JSON.stringify({
    theme: document.documentElement.getAttribute('data-theme'),
    bodyText: (document.body.innerText || '').slice(0, 120),
    bodyChildren: [...document.body.children].map(e => e.className || e.tagName),
    tabBody: grab('.tab-body'),
    tabPaneHome: grab('.tab-pane'),
    bookshelf: grab('.bookshelf'),
    tabBar: grab('.tab-bar'),
    tabs: [...document.querySelectorAll('.tab-item')].map(e => e.className + '|' + Math.round(e.getBoundingClientRect().width)),
    empty: grab('.empty'),
    crash: grab('.tw-crash'),
    ls: { tabs: localStorage.getItem('tw.tabs'), active: localStorage.getItem('tw.activeTab'), theme: localStorage.getItem('tw.theme') },
  });
})()`;

const run = async () => {
  // 第一次启动：全新 profile，走完引导，让 localStorage 建起来
  let inst = await launchApp({ exe: EXE, tag: 'blank' });
  let profile = inst.profileDir;
  let data = inst.dataDir;
  try {
    let conn = await mainConn(inst);
    await readyApp(conn);
    await sleep(1800);
    console.log('① 首次启动（全新）');
    console.log(await conn.evaluate(probe));
  } finally {
    try { inst.app.kill(); } catch {}
    await waitExit(inst);
  }

  // 第二次启动：复用同一个 profile 与同一个库 —— 这就是「覆盖安装后重开」的状态
  inst = await launchApp({ exe: EXE, tag: 'blank', dataDir: data, profileDir: profile });
  try {
    const conn = await mainConn(inst);
    await readyApp(conn, { allowOnboarding: false });
    await sleep(2500);
    console.log('\n② 复用 profile 重开（模拟覆盖安装后再启动）');
    console.log(await conn.evaluate(probe));
    await conn.shot('diag173-blank-home');
  } finally {
    try { inst.app.kill(); } catch {}
    await waitExit(inst);
  }
};

run().catch(e => { console.error('FAILED:', e.message); process.exitCode = 1; });
