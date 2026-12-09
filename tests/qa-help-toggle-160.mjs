// QA 1.6.0 #6 助手按钮回归修复 独立实机核验（CDP，双隔离铁律）：
//   1. 完整档：顶栏「助手」点开 → 操作助手面板真的渲染（HelpPanel 内容可见）
//   2. 再点「助手」→ 面板关闭
//   3. 快捷键 F1（默认键位）开 / 再按 F1 关
//   4. 简洁档下也能开助手（panelAllowed 对 help 放行）
//   5. 助手开着时切档位（完整→简洁→完整）不被误关
//   6. B1 行为不回归：简洁档下非 locked 面板（灵感）仍被正确关闭
// 用法：node tests/qa-help-toggle-160.mjs [exe]（默认 release/portable-1.6.0/TaleWeaver.exe）
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject,
  clickTb, clickRail, openSettings, closeSettings, clickSettingsBtn,
  until, sleep, defaultExe,
} from './qa-160-lib.mjs';

const exe = resolve(process.argv[2] ?? defaultExe);
const inst = await launchApp({ exe, tag: 'qa160-help' });
let conn;
try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  const { pid } = await seedProject(conn, '助手回归160', ['第一段正文，供助手回归验证。']);
  await conn.evaluate(`document.querySelector('.tab-home')?.click(); true`);
  await until(() => conn.visible('.bookshelf'), '回书架失败');
  await openProject(conn, '助手回归160');

  const helpVisible = () => conn.evaluate(`(() => {
    const t = [...document.querySelectorAll('.panel-title span')].find(s => s.textContent.trim() === '操作助手' && s.getClientRects().length > 0);
    const body = [...document.querySelectorAll('.panel-list.help')].find(p => p.getClientRects().length > 0);
    return Boolean(t && body);
  })()`);

  // —— 1. 完整档点开助手 ——
  assert.equal(await clickTb(conn, '操作助手'), true, '顶栏找不到「助手」按钮');
  await until(helpVisible, '点「助手」后操作助手面板未渲染（#6 回归仍在）');
  const faqCount = await conn.evaluate(`document.querySelectorAll('.panel-list.help .help-item').length`);
  assert.ok(faqCount >= 5, `助手 FAQ 列表条目过少：${faqCount}`);
  await conn.shot('help-160-open-full');
  console.log('通过 1：完整档点「助手」→ 面板渲染，FAQ', faqCount, '条');

  // —— 2. 再点关闭 ——
  await clickTb(conn, '操作助手');
  await until(async () => !(await helpVisible()), '再点「助手」后面板未关闭');
  console.log('通过 2：再点「助手」→ 面板关闭');

  // —— 3. 快捷键 F1 开 / 关 ——
  await conn.evaluate(`document.querySelector('.editor-content .ProseMirror')?.focus(); true`);
  const pressF1 = async () => {
    await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'F1', code: 'F1', windowsVirtualKeyCode: 112, nativeVirtualKeyCode: 112 });
    await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'F1', code: 'F1', windowsVirtualKeyCode: 112, nativeVirtualKeyCode: 112 });
  };
  await pressF1();
  await until(helpVisible, '按 F1 后助手面板未打开（快捷键路径回归）');
  await pressF1();
  await until(async () => !(await helpVisible()), '再按 F1 后助手面板未关闭');
  console.log('通过 3：F1 开 / 再按 F1 关');

  // —— 4. 简洁档下也能开 ——
  await openSettings(conn, '界面');
  assert.equal(await clickSettingsBtn(conn, '简洁'), true, '界面页找不到「简洁」档按钮');
  await sleep(400);
  await closeSettings(conn);
  await sleep(400);
  await clickTb(conn, '操作助手');
  await until(helpVisible, '简洁档下点「助手」面板未打开');
  await conn.shot('help-160-open-simple');
  console.log('通过 4：简洁档下助手可开');

  // —— 5. 助手开着切档位不误关 ——
  await openSettings(conn, '界面');
  await clickSettingsBtn(conn, '完整');
  await sleep(400);
  await closeSettings(conn);
  await sleep(400);
  assert.equal(await helpVisible(), true, '简洁→完整 切档后助手被误关');
  await openSettings(conn, '界面');
  await clickSettingsBtn(conn, '简洁');
  await sleep(400);
  await closeSettings(conn);
  await sleep(400);
  assert.equal(await helpVisible(), true, '完整→简洁 切档后助手被误关');
  console.log('通过 5：切档位（完整↔简洁）助手不被误关');

  // —— 6. B1 不回归：简洁档下非 locked 面板仍被关 ——
  // 先回完整档开「灵感」（非 locked、非 history），再切简洁档：面板必须被自动关掉
  await openSettings(conn, '界面');
  await clickSettingsBtn(conn, '完整');
  await sleep(300);
  await closeSettings(conn);
  await sleep(300);
  // 先关掉助手，避免干扰
  if (await helpVisible()) { await clickTb(conn, '操作助手'); await sleep(300); }
  assert.equal(await clickRail(conn, '灵感'), true, '完整档图标栏找不到「灵感」');
  await until(() => conn.evaluate(`[...document.querySelectorAll('.panel-title span')].some(s => s.textContent.trim() === '灵感' && s.getClientRects().length > 0)`), '灵感面板未打开');
  await openSettings(conn, '界面');
  await clickSettingsBtn(conn, '简洁');
  await sleep(400);
  await closeSettings(conn);
  await sleep(400);
  const inspStill = await conn.evaluate(`[...document.querySelectorAll('.panel-title span')].some(s => s.textContent.trim() === '灵感' && s.getClientRects().length > 0)`);
  assert.equal(inspStill, false, 'B1 回归：简洁档下非 locked 的灵感面板未被自动关闭');
  console.log('通过 6：B1 准入行为不回归（简洁档自动关非 locked 面板）');

  console.log('DONE qa-help-toggle-160：全部通过');
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
}
