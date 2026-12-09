// 诊断：网格线颜色色板的 input[type=color] 实际落在哪里。
// 关键怀疑：input 是 position:absolute 但父级 .tw-color 没有 position:relative，
// 于是它相对更外层（甚至 document）定位，系统调色板就贴着那个错位点popup。
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { projectRoot, launchApp, waitExit, mainConn, readyApp } from './qa-160-lib.mjs';

const EXE = process.argv[2] ?? resolve(projectRoot, 'release/portable-1.7.3/TaleWeaver.exe');

const run = async () => {
  const inst = await launchApp({ exe: EXE, tag: 'cp' });
  try {
    const conn = await mainConn(inst);
    await readyApp(conn);
    // 直接渲染出背景面板：走顶栏「背景」按钮
    const clicked = await conn.evaluate(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => (x.title||'').includes('背景') || (x.textContent||'').trim() === '背景');
      if (!b) return 'no-button';
      b.click(); return 'ok';
    })()`);
    console.log('点「背景」:', clicked);
    await sleep(900);

    const r = await conn.evaluate(`(() => {
      const inp = document.querySelector('.tw-color input[type="color"]');
      if (!inp) return JSON.stringify({ found: false, note: '没找到色板 input（面板可能没开）' });
      const b = inp.getBoundingClientRect();
      const parent = inp.parentElement;
      const pb = parent.getBoundingClientRect();
      const pcs = getComputedStyle(parent);
      const ics = getComputedStyle(inp);
      // 逐层找「最近已定位祖先」
      let anc = parent, chain = [];
      while (anc && anc !== document.documentElement) {
        const cs = getComputedStyle(anc);
        chain.push({ cls: anc.className || anc.tagName, pos: cs.position });
        if (cs.position !== 'static') break;
        anc = anc.parentElement;
      }
      return JSON.stringify({
        found: true,
        input: { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), pos: ics.position },
        parent: { cls: parent.className, pos: pcs.position, x: Math.round(pb.x), y: Math.round(pb.y), w: Math.round(pb.width), h: Math.round(pb.height) },
        offsetParent: inp.offsetParent ? (inp.offsetParent.className || inp.offsetParent.tagName) : null,
        positionedAncestor: chain[chain.length-1],
        viewport: { w: innerWidth, h: innerHeight },
        inViewport: b.top >= 0 && b.left >= 0 && b.bottom <= innerHeight && b.right <= innerWidth,
      });
    })()`);
    console.log(r);
    await conn.shot('diag173-colorpicker');
  } finally { try { inst.app.kill(); } catch {} await waitExit(inst); }
};

run().catch(e => { console.error('FAILED:', e.message); process.exitCode = 1; });
