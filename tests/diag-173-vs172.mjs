// 对比 1.7.2：压矮视口时，设置弹窗的最后子元素是否也会溢出弹窗外框
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { projectRoot, launchApp, waitExit, mainConn, readyApp, openSettings } from './qa-160-lib.mjs';

const EXE = process.argv[2];
const run = async () => {
  const inst = await launchApp({ exe: EXE, tag: 'cmp' });
  try {
    const conn = await mainConn(inst);
    await readyApp(conn);
    await openSettings(conn);
    await sleep(1500);
    const probe = `(() => {
      const c = document.querySelector('.tw-settings-content');
      const modal = document.querySelector('.tw-modal.tw-settings');
      const foot = document.querySelector('.tw-settings-foot');
      const last = modal.lastElementChild;
      return JSON.stringify({
        hasFoot: !!foot,
        modalH: Math.round(modal.getBoundingClientRect().height),
        modalBottom: Math.round(modal.getBoundingClientRect().bottom),
        lastTag: last.className,
        lastBottom: Math.round(last.getBoundingClientRect().bottom),
        gap: Math.round(modal.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom),
        viewportH: window.innerHeight,
      });
    })()`;
    console.log('默认视口:', await conn.evaluate(probe));
    for (const h of [560, 620, 700, 500]) {
      await conn.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: h, deviceScaleFactor: 1, mobile: false });
      await sleep(400);
      console.log(`视口 ${h}:`, await conn.evaluate(probe));
    }
  } finally { try { inst.app.kill(); } catch {} await waitExit(inst); }
};
run().catch(e => { console.error('FAILED:', e.message); process.exitCode = 1; });
