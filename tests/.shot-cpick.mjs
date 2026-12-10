// 取色器截图：未全屏（900×600 小视口）+ 常规尺寸各一张
import { buildExe, launchApp, mainConn, waitExit, readyApp, seedProject, openProject, openSettings, until } from './qa-160-lib.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const inst = await launchApp({ exe: buildExe, tag: 'shot-cpick' });
try {
  const conn = await mainConn(inst);
  await readyApp(conn);
  await seedProject(conn, '取色器验收', ['正文一段，用来看网格线与新取色器。', '第二段：取色浮层不该跑出窗口。']);
  await openProject(conn, '取色器验收');

  for (const vp of [{ w: 900, h: 600, name: 'colorpicker-narrow' }, { w: 1280, h: 860, name: 'colorpicker-normal' }]) {
    await conn.send('Emulation.setDeviceMetricsOverride', { width: vp.w, height: vp.h, deviceScaleFactor: 1, mobile: false });
    await sleep(200);
    await openSettings(conn, '外观');
    const chip = await conn.evaluate(`(() => {
      const el = document.querySelector('.tw-modal.tw-settings .tw-color');
      if (!el) return null;
      el.scrollIntoView({ block: 'end' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: chip.x, y: chip.y, button: 'left', buttons: 1, clickCount: 1 });
    await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: chip.x, y: chip.y, button: 'left', buttons: 0, clickCount: 1 });
    await until(async () => {
      const b = await conn.evaluate(`(() => { const el = document.querySelector('.tw-cpick'); if (!el) return null; const r = el.getBoundingClientRect(); return { l: r.left, t: r.top }; })()`);
      return b && b.l > -100 ? b : null;
    }, '浮层未定位', 8000);
    // 取一支明确的色，浮层里能看到选色点
    const pt = await conn.evaluate(`(() => { const r = document.querySelector('.tw-cpick-sv').getBoundingClientRect(); return { x: r.left + r.width * 0.62, y: r.top + r.height * 0.32 }; })()`);
    await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0 });
    await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1 });
    await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(250);
    await conn.shot(vp.name);
    // 关掉，下一轮重开
    await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(200);
  }
  await conn.send('Emulation.clearDeviceMetricsOverride');
} finally {
  // waitExit 只等 15s；app 不退时 WebSocket 还开着，node 进程会永远挂着（必须显式退出）
  await waitExit(inst).catch(() => false);
  process.exit(0);
}
