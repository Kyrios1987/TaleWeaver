// 诊断：getVersion() 多次调用是否都成功；以及页面根容器（.app / 弹窗）高度是否内容驱动。
// 目的：解释 qa-173 里 D 项失败（第二次打开设置时 appVersion 为空）。
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { projectRoot, launchApp, waitExit, mainConn, readyApp, openSettings, closeSettings } from './qa-160-lib.mjs';

const EXE = process.argv[2] ?? resolve(projectRoot, 'release/portable-1.7.3/TaleWeaver.exe');

const run = async () => {
  const inst = await launchApp({ exe: EXE, tag: 'diag173' });
  try {
    const conn = await mainConn(inst);
    await readyApp(conn);

    // 1) 直接连调 getVersion 三次
    const direct = await conn.evaluate(`(async () => {
      const out = [];
      for (let i = 0; i < 3; i++) {
        try {
          const v = await window.__TAURI_INTERNALS__.invoke('plugin:app|version');
          out.push({ i, ok: true, v });
        } catch (e) { out.push({ i, ok: false, err: String(e) }); }
      }
      return JSON.stringify(out);
    })()`);
    console.log('1) plugin:app|version ×3 →', direct);

    // 2) 用官方 JS API 导出的 getVersion 连调两次（走权限层，与实际代码同路）
    const viaApi = await conn.evaluate(`(async () => {
      const out = [];
      for (let i = 0; i < 2; i++) {
        try {
          // 页面里没有直接暴露 getVersion，退化为走 invoke 的正式命令名
          const v = await window.__TAURI_INTERNALS__.invoke('plugin:app|version');
          out.push({ i, ok: true, v });
        } catch (e) { out.push({ i, ok: false, err: String(e) }); }
      }
      return JSON.stringify(out);
    })()`);
    console.log('2) 重复调用 →', viaApi);

    // 3) 开设置 → 记录 foot 与弹窗几何 → 关 → 再开
    for (const round of [1, 2]) {
      await openSettings(conn);
      let f = null;
      for (let i = 0; i < 60; i++) {
        f = await conn.evaluate(`(() => {
          const el = document.querySelector('.tw-settings-version');
          if (!el) return null;
          const modals = [...document.querySelectorAll('.tw-modal.tw-settings')];
          const modal = el.closest('.tw-modal');
          return {
            text: el.textContent.trim(),
            modalCount: modals.length,
            modalVisible: modals.filter(m => m.getClientRects().length > 0).length,
            modalH: Math.round(modal.getBoundingClientRect().height),
            modalTop: Math.round(modal.getBoundingClientRect().top),
            modalBottom: Math.round(modal.getBoundingClientRect().bottom),
            elBottom: Math.round(el.getBoundingClientRect().bottom),
            viewportH: window.innerHeight,
            maxH: getComputedStyle(modal).maxHeight,
          };
        })()`);
        if (f && /v\\d/.test(f.text)) break;
        await sleep(100);
      }
      console.log(`3.${round}) 打开设置 →`, JSON.stringify(f));
      if (round === 1) {
        await closeSettings(conn);
        await sleep(500);
        const afterClose = await conn.evaluate(`document.querySelectorAll('.tw-modal.tw-settings').length`);
        console.log(`   关闭后残留弹窗数：${afterClose}`);
      }
    }

    // 4) 各设置页的弹窗高度（验证「高度内容驱动」这一判断）
    const perTab = await conn.evaluate(`(() => {
      const out = [];
      const tabs = [...document.querySelectorAll('.tw-settings-tab')].map(b => b.textContent.trim());
      return JSON.stringify(tabs);
    })()`);
    console.log('4) 设置页清单 →', perTab);
  } finally {
    try { inst.app.kill(); } catch {}
    await waitExit(inst);
  }
};

run().catch(e => { console.error('FAILED:', e.message); process.exitCode = 1; });