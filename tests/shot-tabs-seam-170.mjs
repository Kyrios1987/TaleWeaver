// #13 衔接观感 A/B 对比样张（用户选「出对比图再定」）。
//
// A = 现状：工具条白底 var(--bg-card)，与选中标签的 --bg-editor 底之间有一道色差。
// B = 候选：工具条改 var(--bg-editor)，与选中标签底连成一片。
//     **B 只在运行时注入样式，不落码**——本脚本不修改任何源文件。
//
// 拍摄口径（两张严格一致，只差工具条底色）：
//   · 浅色主题（默认套 default）
//   · 一个选中的作品标签 + 一个未选中的作品标签（外加主页标签）
//   · 同窗口尺寸、同机位：只裁「标签栏 + 工具条 + 编辑区上沿」这一段
//   · 鼠标移到画面外，避免 hover 态污染对比
//
// 产物：tests/artifacts/tabs-seam-170-A.png / tabs-seam-170-B.png
// 用法：node tests/shot-tabs-seam-170.mjs [exe路径]
import { resolve, join } from 'node:path';
import { writeFileSync } from 'node:fs';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject,
  artifactsDir, until, sleep, buildExe,
} from './qa-160-lib.mjs';

const exe = process.argv[2]
  ? resolve(process.argv[2])
  : buildExe;

let inst = null;
const sockets = [];
try {
  inst = await launchApp({ exe, tag: 'shot-seam-170' });
  const main = await mainConn(inst);
  sockets.push(main);
  await readyBookshelf(main);

  // 两本作品：先开甲（将成为未选中），再开乙（将成为选中）
  await seedProject(main, '衔接样张甲', ['甲的正文第一段。', '甲的正文第二段。']);
  await openProject(main, '衔接样张甲');
  await main.evaluate(`document.querySelector('.tab-home')?.click(); true`);
  await sleep(400);
  await seedProject(main, '衔接样张乙', ['乙的正文第一段。', '乙的正文第二段。']);
  await openProject(main, '衔接样张乙');
  await sleep(700);

  // 浅色主题（默认套）
  await main.evaluate(`document.documentElement.dataset.theme = 'default'`);
  await sleep(250);

  // 鼠标移出画面，避免 hover 底污染 A/B 对比
  await main.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 700, button: 'none', buttons: 0 });
  await sleep(300);

  const tabs = await main.evaluate(`[...document.querySelectorAll('.tab-strip .tab-item')].map(t => ({
    text: (t.textContent || '').trim().slice(0, 20),
    active: t.classList.contains('active'),
    home: t.classList.contains('tab-home'),
  }))`);
  const works = tabs.filter(t => !t.home);
  if (works.length < 2 || works.filter(t => t.active).length !== 1) {
    throw new Error(`需要「一个选中 + 一个未选中」的作品标签，实得：${JSON.stringify(tabs)}`);
  }
  console.log('标签状态：', JSON.stringify(tabs));

  /** 裁切区：标签栏顶 → 编辑区上沿往下 60px（露出正文首行，看清衔接） */
  const clip = await main.evaluate(`(() => {
    const bar = document.querySelector('.tab-bar');
    const tb = document.querySelector('.top-toolbar');
    const ed = document.querySelector('.editor-area') ?? document.querySelector('.editor-main');
    if (!bar || !tb) return null;
    const b = bar.getBoundingClientRect();
    const t = tb.getBoundingClientRect();
    const e = ed ? ed.getBoundingClientRect() : t;
    return {
      x: 0,
      y: Math.max(0, Math.floor(b.top)),
      width: Math.ceil(innerWidth),
      height: Math.ceil(Math.min(innerHeight, e.top + 60) - Math.max(0, Math.floor(b.top))),
      toolbarBg: getComputedStyle(tb).backgroundColor,
      tabActiveBg: getComputedStyle(document.querySelector('.tab-item.active .tab-inner') ?? document.querySelector('.tab-item.active')).backgroundColor,
      bgEditor: getComputedStyle(document.documentElement).getPropertyValue('--bg-editor').trim(),
      bgCard: getComputedStyle(document.documentElement).getPropertyValue('--bg-card').trim(),
    };
  })()`);
  if (!clip) throw new Error('找不到标签栏或工具条');
  console.log('裁切区：', JSON.stringify(clip));

  const shoot = async name => {
    const { data } = await main.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1 },
      captureBeyondViewport: false,
    });
    const file = join(artifactsDir, `${name}.png`);
    writeFileSync(file, Buffer.from(data, 'base64'));
    console.log(`已存：${file}`);
    return file;
  };

  // —— A：现状（工具条 --bg-card 白底）——
  const a = await shoot('tabs-seam-170-A');
  const aBg = await main.evaluate(`getComputedStyle(document.querySelector('.top-toolbar')).backgroundColor`);
  console.log(`A 工具条底色 = ${aBg}（--bg-card ${clip.bgCard}）`);

  // —— B：运行时注入 .top-toolbar { background: var(--bg-editor) }（不落码）——
  await main.evaluate(`(() => {
    const s = document.createElement('style');
    s.id = 'tw-seam-probe-B';
    s.textContent = '.top-toolbar { background: var(--bg-editor) !important; }';
    document.head.appendChild(s);
    return true;
  })()`);
  await sleep(350);
  const bBg = await main.evaluate(`getComputedStyle(document.querySelector('.top-toolbar')).backgroundColor`);
  const b = await shoot('tabs-seam-170-B');
  console.log(`B 工具条底色 = ${bBg}（--bg-editor ${clip.bgEditor}）`);
  if (aBg === bBg) throw new Error(`A/B 工具条底色相同（${aBg}），注入未生效，对比无效`);

  // 撤掉注入，确认源码未被改动（B 只是运行时探针）
  await main.evaluate(`document.getElementById('tw-seam-probe-B')?.remove(); true`);
  await sleep(250);
  const backBg = await main.evaluate(`getComputedStyle(document.querySelector('.top-toolbar')).backgroundColor`);
  if (backBg !== aBg) throw new Error(`撤注入后底色未回到 A（${backBg} vs ${aBg}）`);

  console.log('\nDONE shot-tabs-seam-170');
  console.log(`A（现状 / 工具条白底）：${a}`);
  console.log(`B（候选 / 工具条同编辑区底）：${b}`);
  console.log('说明：B 仅运行时注入，源码未改；两张同窗口尺寸同机位，浅色默认主题，一选中 + 一未选中作品标签。');
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  inst?.app.kill();
}