import { buildExe, launchApp, mainConn, waitExit, readyApp, seedProject, openProject, openSettings } from './qa-160-lib.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const inst = await launchApp({ exe: buildExe, tag: 'dbg-cpick' });
try {
  const conn = await mainConn(inst);
  await readyApp(conn);
  await seedProject(conn, '取色调试', ['第一段。']);
  await openProject(conn, '取色调试');
  await conn.send('Emulation.setDeviceMetricsOverride', { width: 780, height: 520, deviceScaleFactor: 1, mobile: false });
  await openSettings(conn, '外观');

  const chip = await conn.evaluate(`(() => {
    const el = document.querySelector('.tw-modal.tw-settings .tw-color');
    el.scrollIntoView({ block: 'end' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  console.log('chip', chip);
  await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: chip.x, y: chip.y, button: 'left', buttons: 1, clickCount: 1 });
  await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: chip.x, y: chip.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(300);

  console.log('popover?', await conn.evaluate(`(() => {
    const p = document.querySelector('.tw-cpick');
    const sv = document.querySelector('.tw-cpick-sv');
    const out = { pop: null, sv: null };
    if (p) { const r = p.getBoundingClientRect(); out.pop = { l: r.left, t: r.top, r: r.right, b: r.bottom }; }
    if (sv) { const r = sv.getBoundingClientRect(); out.sv = { l: r.left, t: r.top, r: r.right, b: r.bottom }; }
    return out;
  })()`));

  // 装个探针：记录 SV 上收到的 pointerdown / mousedown
  await conn.evaluate(`(() => {
    window.__probe = [];
    const sv = document.querySelector('.tw-cpick-sv');
    for (const t of ['mousedown', 'pointerdown', 'click']) {
      sv.addEventListener(t, e => window.__probe.push(t + ':' + Math.round(e.clientX) + ',' + Math.round(e.clientY)), true);
    }
    document.addEventListener('mousedown', e => window.__probe.push('doc:' + (e.target?.className || e.target?.tagName)), true);
    return true;
  })()`);

  const pt = await conn.evaluate(`(() => { const r = document.querySelector('.tw-cpick-sv').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  console.log('click sv at', pt);
  await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0 });
  await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1 });
  await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(300);

  console.log('probe', await conn.evaluate('window.__probe'));
  console.log('after', await conn.evaluate(`(() => ({
    pop: !!document.querySelector('.tw-cpick'),
    hex: document.querySelector('.tw-cpick-hex')?.value ?? null,
    saved: JSON.parse(localStorage.getItem('tw.appearance') || '{}').gridColor ?? null,
    chipCss: getComputedStyle(document.querySelector('.tw-modal.tw-settings .tw-color-chip')).backgroundColor,
  }))()`));
} finally {
  await waitExit(inst);
}
