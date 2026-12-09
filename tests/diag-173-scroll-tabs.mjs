// 诊断：找出哪个设置页内容真的溢出（scrollHeight > clientHeight），
// 以及把视口压矮后 footer 是否仍然贴底、是否被内容滚动带走。
//
// 背景：qa-173 的 C 项在默认视口下返回 no-scroll（内容不足一屏），
// 等于这条测试什么也没验。要证明「footer 与内容滚动解耦」，必须真的把它滚起来。
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { projectRoot, launchApp, waitExit, mainConn, readyApp, openSettings } from './qa-160-lib.mjs';

const EXE = process.argv[2] ?? resolve(projectRoot, 'release/portable-1.7.3/TaleWeaver.exe');

const read = conn => conn.evaluate(`(() => {
  const c = document.querySelector('.tw-settings-content');
  const el = document.querySelector('.tw-settings-version');
  const modal = el?.closest('.tw-modal');
  if (!c || !el || !modal) return null;
  const cs = getComputedStyle(modal);
  return JSON.stringify({
    scrollH: c.scrollHeight, clientH: c.clientHeight,
    overflow: c.scrollHeight - c.clientHeight,
    scrollTop: c.scrollTop,
    modalH: Math.round(modal.getBoundingClientRect().height),
    modalMaxH: cs.maxHeight,
    modalBottom: Math.round(modal.getBoundingClientRect().bottom),
    footBottom: Math.round(el.getBoundingClientRect().bottom),
    gap: Math.round(modal.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom),
    viewportH: window.innerHeight,
  });
})()`);

const clickTab = async (conn, t) => {
  await conn.evaluate(`(() => {
    const b = [...document.querySelectorAll('.tw-settings-tab')].find(x => x.textContent.trim() === ${JSON.stringify(t)});
    if (b) b.click();
  })()`);
  await sleep(450);
};

const run = async () => {
  const inst = await launchApp({ exe: EXE, tag: 'diag173c' });
  try {
    const conn = await mainConn(inst);
    await readyApp(conn);
    await openSettings(conn);
    await sleep(1500);

    const tabs = JSON.parse(await conn.evaluate(`JSON.stringify([...document.querySelectorAll('.tw-settings-tab')].map(b => b.textContent.trim()))`));
    console.log('设置页：', tabs.join(' / '), '\n');

    console.log('=== 默认视口（175% 缩放下的 1639x1089）各页溢出情况 ===');
    for (const t of tabs) {
      await clickTab(conn, t);
      console.log(`  ${t}:`, await read(conn));
    }

    console.log('\n=== 压矮视口到 560px，逼出滚动 ===');
    await conn.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 560, deviceScaleFactor: 1, mobile: false });
    await sleep(600);
    await clickTab(conn, '外观');
    const before = JSON.parse(await read(conn));
    console.log('  压矮后 外观:', JSON.stringify(before));

    const scrolled = await conn.evaluate(`(() => {
      const c = document.querySelector('.tw-settings-content');
      c.scrollTop = c.scrollHeight;
      return c.scrollTop;
    })()`);
    await sleep(300);
    const after = JSON.parse(await read(conn));
    console.log('  滚到底后      :', JSON.stringify(after));
    console.log(`  scrollTop=${scrolled}`);
    console.log(`  gap 变化: ${before.gap} → ${after.gap}（相等=footer 未被带走）`);
    console.log(`  弹窗底边变化: ${before.modalBottom} → ${after.modalBottom}（相等=弹窗本身没被撑大）`);

    await conn.shot('diag173-scrolled-560');
    await conn.send('Emulation.clearDeviceMetricsOverride');
  } finally {
    try { inst.app.kill(); } catch {}
    await waitExit(inst);
  }
};

run().catch(e => { console.error('FAILED:', e.message); process.exitCode = 1; });