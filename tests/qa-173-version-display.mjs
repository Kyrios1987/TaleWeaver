// 1.7.3 验收：设置弹窗底部的版本号。
//
// 为什么必须实测、不能只读代码：
//   ① 版本号走 getVersion() 异步返回，首帧是空串。模板若漏了 `appVersion &&`
//      就会闪出一个孤零零的 `v`——代码看起来对，用户看到的是错的。
//   ② 位置在 modal 内、body 之外，切页时不能被内容区滚动带走。
//      这一点只能量几何，读 JSX 读不出来。
//   ③ 值必须等于包里真实版本（1.7.3），不能是硬编码、也不能读成构建机残留。
//
// 跑法：node tests/qa-173-version-display.mjs [exePath]
// 默认用 release/portable-1.7.3/TaleWeaver.exe（真便携包，与用户手上一致）。
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  projectRoot, artifactsDir, launchApp, waitExit, mainConn, readyApp, openSettings, closeSettings,
} from './qa-160-lib.mjs';

const EXE = process.argv[2] ?? resolve(projectRoot, 'release/portable-1.7.3/TaleWeaver.exe');
const EXPECTED = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')).version;

let pass = 0;
const fails = [];
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fails.push(name); console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ''}`); }
};

const readFoot = conn => conn.evaluate(`(() => {
  const el = document.querySelector('.tw-settings-version');
  if (!el) return null;
  const cs = getComputedStyle(el);
  const box = el.getBoundingClientRect();
  const foot = el.closest('.tw-settings-foot');
  const modal = el.closest('.tw-modal');
  const body = document.querySelector('.tw-settings-content');
  return {
    text: el.textContent,
    textTrim: el.textContent.trim(),
    visible: el.getClientRects().length > 0,
    fontSize: cs.fontSize,
    color: cs.color,
    userSelect: cs.userSelect || cs.webkitUserSelect,
    footBottom: foot ? Math.round(foot.getBoundingClientRect().bottom) : null,
    modalTop: modal ? Math.round(modal.getBoundingClientRect().top) : null,
    modalBottom: modal ? Math.round(modal.getBoundingClientRect().bottom) : null,
    elBottom: Math.round(box.bottom),
    // 到弹窗底边的距离：foot 贴底的正确判据。
    // 不能用「elBottom 绝对值不变」——设置弹窗高度是内容驱动的（实测「快捷键」页比
    // 「外观」页矮 23px），切页时 foot 必然跟着整体上移；但那不是缺陷，贴底才是要求。
    gapToModalBottom: modal ? Math.round(modal.getBoundingClientRect().bottom - box.bottom) : null,
    inBody: body ? body.contains(el) : null,
    bodyScrollTop: body ? body.scrollTop : null,
    bodyScrollable: body ? body.scrollHeight > body.clientHeight + 1 : null,
  };
})()`);

const openSettingsTab = async (conn, label) => {
  const ok = await conn.evaluate(`(() => {
    const b = [...document.querySelectorAll('.tw-settings-tab')].find(x => x.textContent.trim() === ${JSON.stringify(label)});
    if (!b) return false; b.click(); return true;
  })()`);
  await sleep(400);
  return ok;
};

const run = async () => {
  console.log(`exe: ${EXE}`);
  console.log(`package.json version: ${EXPECTED}\n`);
  const inst = await launchApp({ exe: EXE, tag: 'qa173' });
  try {
    const conn = await mainConn(inst);
    await readyApp(conn);

    // ── A. 打开设置，读到版本号 ──
    await openSettings(conn);
    // getVersion() 是异步的，等它落位（最多 5s）。
    // 等待条件必须匹配「版本号已出现」这个事实本身：早先写成 includes('v')，
    // 而 "TaleWeaver" 里本来就有小写 v，于是首帧空串快照也能通过 —— 假绿。
    // 正确的判据是 foot 文本里出现 v 加数字。
    let foot = null;
    for (let i = 0; i < 50; i++) {
      foot = await readFoot(conn);
      if (foot && /v\d/.test(foot.textTrim)) break;
      await sleep(100);
    }
    console.log('A. 设置弹窗底部');
    console.log(`   原文: ${JSON.stringify(foot?.text)}`);
    console.log(`   距弹窗底边: ${foot?.gapToModalBottom}px，弹窗高: ${foot?.modalBottom - foot?.modalTop}px`);
    check('A1 版本号元素存在且可见', Boolean(foot && foot.visible), JSON.stringify(foot));
    check(
      'A2 版本号文本等于 package.json 的 version（不是硬编码旧值）',
      foot?.textTrim === `TaleWeaver · 故事编织者 v${EXPECTED}`,
      `期望 ${JSON.stringify(`TaleWeaver · 故事编织者 v${EXPECTED}`)}，实得 ${JSON.stringify(foot?.textTrim)}`,
    );
    // 首帧空串若没挡住，文本会是 "TaleWeaver · 故事编织者 v" 或结尾留空格
    check('A3 版本号后面确实有数字（首帧空串已被 appVersion && 挡住）',
      /v\d/.test(foot?.textTrim ?? '') && !/[·]\s*v$/.test(foot?.textTrim ?? ''),
      JSON.stringify(foot?.textTrim));
    check('A4 字号 11px', foot?.fontSize === '11px', `实得 ${foot?.fontSize}`);
    check('A5 可选中复制（user-select 不是 none）', foot?.userSelect !== 'none', `实得 ${foot?.userSelect}`);
    check('A6 不在内容滚动区内（切页位置不会动）', foot?.inBody === false, `inBody=${foot?.inBody}`);
    check(
      'A7 贴在弹窗底边（距底 < 40px）',
      foot && foot.gapToModalBottom !== null && foot.gapToModalBottom < 40,
      `gapToModalBottom=${foot?.gapToModalBottom}`,
    );

    // ── B. 切页后版本号仍在，且始终贴底 ──
    // 判据用「到弹窗底边的距离」而不是绝对坐标：设置弹窗高度由内容撑开
    // （实测「外观」页 749px、「快捷键」页 726px），切页时 foot 随整体上移是正常的，
    // 只有「脱离底边」或「被内容挤走」才是缺陷。
    const gap0 = foot?.gapToModalBottom;
    for (const tab of ['外观', '写作', '快捷键', 'AI 接入']) {
      const ok = await openSettingsTab(conn, tab);
      if (!ok) { console.log(`   （跳过：设置里没有「${tab}」页）`); continue; }
      const f = await readFoot(conn);
      check(`B 切到「${tab}」后版本号仍在且仍贴底`,
        Boolean(f?.visible) && /v\d/.test(f?.textTrim ?? '') && f.gapToModalBottom === gap0,
        `gap0=${gap0} gap=${f?.gapToModalBottom} 弹窗高=${f?.modalBottom - f?.modalTop} text=${JSON.stringify(f?.textTrim)}`);
    }

    // ── C. 内容区滚到底后版本号不被带走 ──
    // 注意：「外观」页默认视口下就已溢出 503px（scrollH 1167 / clientH 664），
    // 直接切回外观页再滚即可，不需要压矮视口。
    await openSettingsTab(conn, '外观');
    const scrolled = await conn.evaluate(`(() => {
      const b = document.querySelector('.tw-settings-content');
      if (!b) return 'no-container';
      if (b.scrollHeight <= b.clientHeight + 1) return 'no-scroll';
      b.scrollTop = b.scrollHeight;
      return b.scrollTop;
    })()`);
    await sleep(200);
    const fAfterScroll = await readFoot(conn);
    check(
      'C1 内容区确实滚动了（否则本条等于没验）',
      typeof scrolled === 'number' && scrolled > 0,
      `scroll=${scrolled}（'no-scroll' / 'no-container' 都说明没滚起来）`,
    );
    check(
      'C2 滚到底后版本号仍贴底（与内容滚动解耦）',
      fAfterScroll?.gapToModalBottom === gap0 && /v\d/.test(fAfterScroll?.textTrim ?? ''),
      `gap0=${gap0} gap=${fAfterScroll?.gapToModalBottom} text=${JSON.stringify(fAfterScroll?.textTrim)}`,
    );
    await conn.shot('qa173-settings-foot-scrolled');

    // ── E. 窗口压到最小高度：版本号不许跑到弹窗外框外面 ──
    // 这是本版新引入的真实缺陷的回归守卫。1.7.2 时该缺陷就已存在
    // （.tw-settings-body 的 min-height:420px 顶破 modal 的 max-height:86vh），
    // 只因为当时最后一个子元素是 overflow:hidden 的 body、多出来的被裁掉了，
    // 所以没人看见。1.7.3 在底部加了版本号，它成了暴露在外的那一个。
    // 主窗 minHeight=550，所以这个高度用户一定能拉到。
    console.log('\nE. 压矮视口（模拟把窗口拉到最小高度）');
    for (const h of [700, 620, 560, 550, 500]) {
      await conn.send('Emulation.setDeviceMetricsOverride', {
        width: 1280, height: h, deviceScaleFactor: 1, mobile: false,
      });
      await sleep(350);
      const f = await readFoot(conn);
      check(
        `E 视口高 ${h}px 时版本号不出外框（gapToModalBottom ≥ 0）`,
        f !== null && f.gapToModalBottom >= 0,
        `gapToModalBottom=${f?.gapToModalBottom} 弹窗高=${f?.modalBottom - f?.modalTop}`,
      );
    }
    await conn.shot('qa173-foot-min-height');
    await conn.send('Emulation.clearDeviceMetricsOverride');
    await sleep(300);

    // ── D. 关掉设置再开：值依然正确（不是一次性渲染侥幸） ──
    // 诊断已确认 getVersion() 连调 5 次都返回 1.7.3，重复打开不是问题；
    // 这里等的是「重新挂载后 appVersion 再次落到非空」，判据同样必须是 /v\d/。
    await closeSettings(conn);
    await sleep(400);
    const leftOver = await conn.evaluate(`document.querySelectorAll('.tw-modal.tw-settings').length`);
    check('D0 关闭后设置弹窗已卸载（不残留实例）', leftOver === 0, `残留 ${leftOver} 个`);
    await openSettings(conn);
    let f2 = null;
    for (let i = 0; i < 50; i++) {
      f2 = await readFoot(conn);
      if (f2 && /v\d/.test(f2.textTrim)) break;
      await sleep(100);
    }
    check('D 关掉设置再打开，版本号依然完整且贴底',
      f2?.textTrim === `TaleWeaver · 故事编织者 v${EXPECTED}` && f2?.gapToModalBottom === gap0,
      `${JSON.stringify(f2?.textTrim)} gap=${f2?.gapToModalBottom}`);

    await conn.shot('qa173-settings-foot');
  } finally {
    try { inst.app.kill(); } catch {}
    await waitExit(inst);
  }

  console.log(`\n===== ${pass} passed / ${fails.length} failed =====`);
  if (fails.length) { console.log('失败项：'); fails.forEach(f => console.log(`  - ${f}`)); process.exitCode = 1; }
};

run().catch(e => { console.error('FAILED:', e.message); process.exitCode = 1; });