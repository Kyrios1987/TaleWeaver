// 取色器越界验收（1.8.1）
//
// 回归的 bug：窗口没全屏时点「网格线 → 颜色」，原生 input[type=color] 的
// 浏览器级弹窗会被丢到窗口外面。现在换成 portal 浮层，本脚本的两条硬断言：
//   ① 浮层四边都在视口内（先按小视口 780×520 打开，再把视口缩到 640×420）
//   ② 取色确实落到 localStorage，且色块预览与色值一致
import {
  buildExe,
  launchApp,
  mainConn,
  waitExit,
  readyApp,
  seedProject,
  openProject,
  openSettings,
  closeSettings,
  clickTb,
  until,
} from './qa-160-lib.mjs';

let fails = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!cond) fails += 1;
};

const box = () =>
  `(() => {
    const el = document.querySelector('.tw-cpick');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      left: r.left, top: r.top, right: r.right, bottom: r.bottom,
      iw: window.innerWidth, ih: window.innerHeight,
      sv: !!document.querySelector('.tw-cpick-sv'),
      hue: !!document.querySelector('.tw-cpick-hue'),
      hex: document.querySelector('.tw-cpick-hex')?.value ?? null,
    };
  })()`;

const inside = b => b && b.left >= -0.5 && b.top >= -0.5 && b.right <= b.iw + 0.5 && b.bottom <= b.ih + 0.5;

async function clickAt(conn, x, y) {
  await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
}

const inst = await launchApp({ exe: buildExe, tag: 'qa-colorpick' });
try {
  const conn = await mainConn(inst);
  await readyApp(conn);
  await seedProject(conn, '取色器验收', ['第一段：确认取色浮层不出窗口。']);
  await openProject(conn, '取色器验收');

  // 未全屏：先用一个明显小的视口
  await conn.send('Emulation.setDeviceMetricsOverride', {
    width: 780,
    height: 520,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await openSettings(conn, '外观');

  // 把「网格线 · 颜色」这一行滚到最底边——这是最容易把浮层顶出窗口的位置
  const chip = await conn.evaluate(`(() => {
    const el = document.querySelector('.tw-modal.tw-settings .tw-color');
    if (!el) return null;
    el.scrollIntoView({ block: 'end' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  ok(!!chip, '外观页找到「网格线 · 颜色」色块');
  if (!chip) throw new Error('找不到色块，后续断言无意义');

  await clickAt(conn, chip.x, chip.y);
  // 浮层是先渲染后定位（首帧在 -9999 占位），等它落到视口内再断言
  const opened = await until(async () => {
    const b = await conn.evaluate(box());
    return b && b.left > -100 ? b : null;
  }, '取色浮层没有出现或没有完成定位', 8000);

  ok(opened.sv, '浮层里有 HSV 取色板');
  ok(opened.hue, '浮层里有色相滑条');
  ok(/^#[0-9a-f]{6}$/.test(opened.hex ?? ''), `十六进制输入框初值合法（${opened.hex}）`);
  ok(inside(opened), `780×520 视口内：${Math.round(opened.left)},${Math.round(opened.top)} → ${Math.round(opened.right)},${Math.round(opened.bottom)}（视口 ${opened.iw}×${opened.ih}）`);

  // 再把视口缩小，浮层必须重新贴合窗口（TbPop 监听 resize）
  await conn.send('Emulation.setDeviceMetricsOverride', {
    width: 640,
    height: 420,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await new Promise(r => setTimeout(r, 300));
  const shrunkBox = await conn.evaluate(box());
  ok(inside(shrunkBox), `640×420 视口内：${Math.round(shrunkBox.left)},${Math.round(shrunkBox.top)} → ${Math.round(shrunkBox.right)},${Math.round(shrunkBox.bottom)}（视口 ${shrunkBox.iw}×${shrunkBox.ih}）`);

  // 点取色板右下角：饱和最高、明度最低 → 得到一支明确的暗色
  const sv = await conn.evaluate(`(() => {
    const r = document.querySelector('.tw-cpick-sv').getBoundingClientRect();
    return { x: r.right - 6, y: r.bottom - 6 };
  })()`);
  await clickAt(conn, sv.x, sv.y);
  await new Promise(r => setTimeout(r, 250));

  const after = await conn.evaluate(`(() => {
    const raw = localStorage.getItem('tw.appearance');
    const a = raw ? JSON.parse(raw) : {};
    const pick = document.querySelector('.tw-cpick-preview');
    const chipEl = document.querySelector('.tw-modal.tw-settings .tw-color-chip');
    return {
      saved: a.gridColor ?? null,
      hex: document.querySelector('.tw-cpick-hex')?.value ?? null,
      preview: pick ? getComputedStyle(pick).backgroundColor : null,
      chip: chipEl ? getComputedStyle(chipEl).backgroundColor : null,
    };
  })()`);
  ok(/^#[0-9a-f]{6}$/.test(after.saved ?? ''), `取色写入 localStorage（gridColor=${after.saved}）`);
  ok(after.hex === after.saved, `输入框回显与落库一致（${after.hex}）`);
  ok(after.preview === after.chip, `预览色块与字段色块同色（${after.preview}）`);

  // Esc 关闭
  await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  const closed = await until(async () => {
    const b = await conn.evaluate(box());
    return b === null ? true : null;
  }, 'Esc 关不掉取色浮层', 6000);
  ok(closed === true, 'Esc 关闭取色浮层');

  // Esc 会连设置弹窗一起关掉，重新打开再验「恢复默认」
  await openSettings(conn, '外观');
  const reset = await conn.evaluate(`(() => {
    const modal = document.querySelector('.tw-modal.tw-settings');
    const field = modal?.querySelector('.tw-color');
    const row = field?.closest('.tw-row');
    const link = [...(row?.querySelectorAll('.tw-link') ?? [])].find(b => b.textContent.includes('恢复默认'));
    if (!link) return { clicked: false, saved: null };
    link.click();
    const a = JSON.parse(localStorage.getItem('tw.appearance') || '{}');
    return { clicked: true, saved: a.gridColor ?? '' };
  })()`);
  ok(reset.clicked, '找到「恢复默认」按钮');
  ok(reset.saved === '', `恢复默认后 gridColor 清空（${JSON.stringify(reset.saved)}）`);

  // ── 第二段：浮层套浮层（写作页「背景」面板里的取色器）──
  // 背景面板本身就是 TbPop；内层取色器 portal 到 body，如果外部点击判定不认嵌套，
  // 点一下就整块面板连带关掉——这是最容易回归的一处。
  await closeSettings(conn);
  await conn.send('Emulation.setDeviceMetricsOverride', { width: 780, height: 520, deviceScaleFactor: 1, mobile: false });
  await clickTb(conn, '背景');
  const chip2 = await until(async () => {
    return conn.evaluate(`(() => {
      const el = document.querySelector('.tw-pop .tw-color');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
  }, '背景面板里找不到取色块', 8000);
  await clickAt(conn, chip2.x, chip2.y);
  const opened2 = await until(async () => {
    const b = await conn.evaluate(box());
    return b && b.left > -100 ? b : null;
  }, '面板里的取色浮层没有定位', 8000);
  ok(inside(opened2), `面板里的浮层也在窗口内：${Math.round(opened2.left)},${Math.round(opened2.top)} → ${Math.round(opened2.right)},${Math.round(opened2.bottom)}`);

  const pt2 = await conn.evaluate(`(() => { const r = document.querySelector('.tw-cpick-sv').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await clickAt(conn, pt2.x, pt2.y);
  await new Promise(r => setTimeout(r, 250));
  const nest = await conn.evaluate(`(() => ({
    panel: !!document.querySelector('.tw-pop .tw-grid-cap'),
    picker: !!document.querySelector('.tw-cpick'),
    saved: JSON.parse(localStorage.getItem('tw.appearance') || '{}').gridColor ?? '',
  }))()`);
  ok(nest.panel, '取色后「背景」面板仍然开着（嵌套浮层没被误判成外部点击）');
  ok(/^#[0-9a-f]{6}$/.test(nest.saved), `面板里取色也落库（${nest.saved}）`);

  await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await new Promise(r => setTimeout(r, 300));
  const afterEsc = await conn.evaluate(`(() => ({
    panel: !!document.querySelector('.tw-pop .tw-grid-cap'),
    picker: !!document.querySelector('.tw-cpick'),
  }))()`);
  ok(!afterEsc.picker && afterEsc.panel, `Esc 只关内层：取色器=${afterEsc.picker} 面板=${afterEsc.panel}`);

  await conn.send('Emulation.clearDeviceMetricsOverride');
} finally {
  await waitExit(inst);
}

console.log(fails === 0 ? '\n取色器越界验收全部通过' : `\n取色器越界验收失败 ${fails} 条`);
process.exit(fails === 0 ? 0 : 1);
