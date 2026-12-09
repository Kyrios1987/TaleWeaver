// 反向证明：`scrollbar-color` 与 `::-webkit-scrollbar` 共存是否真的会毁掉方案
//
// 为什么必须做这条：
//   1.7.2 的全部价值都建立在「只用 ::-webkit-scrollbar、一行 scrollbar-color 都不写」上。
//   dist CSS 里 scrollbar-color 0 次只能证明今天没写，**不能证明写了会坏**。
//   如果这个约束是迷信，那下一个改 CSS 的人加一行 scrollbar-color 就会毫无理由地被 code review 拦下；
//   如果这个约束是真的，那它值得写进 CLAUDE.md 或注释里，因为它坏起来**不报任何错**。
//
// 做法：启动 1.7.2 正式包 → 现场注入 scrollbar-color → 量真实滚动条宽 + 读 thumb 伪元素 → 再移除 → 复原
// 判据：
//   注入前 10px，注入后若退回 15px 且 thumb 伪元素读不到自定义色 → 约束为真
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const EXE = resolve('release/portable-1.7.2/TaleWeaver.exe');
const out = [];
let fail = 0;
const ok = (l, p, d) => { if (!p) fail++; out.push(`${p ? '✅' : '❌'} ${l}${d !== undefined ? `  ${d}` : ''}`); };
const info = (s) => out.push(`   ${s}`);

const freePort = async () => { const s = createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; };
const port = await freePort();
const dataDir = mkdtempSync(join(tmpdir(), 'qa172rev-d-'));
const profileDir = mkdtempSync(join(tmpdir(), 'qa172rev-p-'));

const child = spawn(EXE, [], {
  env: { ...process.env, TALEWEAVER_DATA_DIR: dataDir, WEBVIEW2_USER_DATA_FOLDER: profileDir, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` },
  stdio: 'ignore', windowsHide: true,
});

let conn;
try {
  conn = await (async () => {
    for (let i = 0; i < 100; i++) {
      try {
        const l = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const t = l.find((x) => x.type === 'page');
        if (t) {
          const ws = new WebSocket(t.webSocketDebuggerUrl);
          await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
          let seq = 0; const pend = new Map();
          ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
          const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pend.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
          const evaluate = async (e) => {
            const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
            if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? 'eval err');
            return r.result?.result?.value;
          };
          return { send, evaluate, close: () => ws.close() };
        }
      } catch {}
      await sleep(250);
    }
    throw new Error('CDP 未就绪');
  })();

  await sleep(1800);
  const ver = await conn.evaluate('window.__TAURI__.app.getVersion()');
  info(`被测版本 ${ver}`);
  out.push('');

  // 造一个 200×160 的可滚容器（固定尺寸，避免布局差异影响测量）
  const measure = async (label) => await conn.evaluate(`(() => {
    let d = document.getElementById('qa-rev-probe');
    if (!d) {
      d = document.createElement('div');
      d.id = 'qa-rev-probe';
      d.style.cssText = 'position:fixed;left:4px;top:4px;width:200px;height:160px;overflow-y:scroll;overflow-x:hidden;z-index:2147483000';
      d.innerHTML = '<div style="height:1600px"></div>';
      document.body.appendChild(d);
    }
    const px = d.offsetWidth - d.clientWidth;
    const th = getComputedStyle(d, '::-webkit-scrollbar-thumb');
    const bar = getComputedStyle(d, '::-webkit-scrollbar');
    const dpr = window.devicePixelRatio;
    // 注意：offsetWidth / clientWidth 返回的就是 **CSS 像素**（整数），不需要再乘 dpr。
    // 第一版乘了 dpr 得出 12.5px，那是错的 —— 这也是个坑，记下来。
    return {
      dpr,
      realPx: px,                            // 真实渲染宽度（CSS px）
      sbWidth: bar.width,                    // computed 声明值（可能骗人）
      radius: th.borderRadius,               // computed 声明值（可能骗人）
      thumb: th.backgroundColor,             // computed 声明值（可能骗人）
      webkitActive: px !== 15 && px !== 17,  // 是否由 ::-webkit-scrollbar 接管
    };
  })()`);

  // ── 基线（未注入）
  out.push('【基线：只用 ::-webkit-scrollbar（1.7.2 官方状态）】');
  const base = await measure('base');
  info(`DPR=${base.dpr}  真实渲染宽=${base.realPx}px  computed=${base.sbWidth}  radius=${base.radius}  thumb=${base.thumb}`);
  ok('基线实际渲染宽 = 10px', base.realPx === 10, `${base.realPx}px`);
  ok('基线 thumb 圆角 5px', base.radius === '5px', base.radius);
  ok('基线 thumb 半透明可读（55%）', /0\.55\)/.test(base.thumb), base.thumb);

  // ── 注入 scrollbar-color（模拟「有人加了这一行」）
  out.push('');
  out.push('【注入 scrollbar-color 后（模拟后来者加了一行）】');
  await conn.evaluate(`(() => {
    const s = document.createElement('style');
    s.id = 'qa-rev-inject';
    // 只加这一行，不碰任何 ::-webkit-scrollbar 规则
    s.textContent = 'html, body, * { scrollbar-color: #888 transparent; }';
    document.head.appendChild(s);
    return true;
  })()`);
  await sleep(500);
  const after = await measure('after');
  info(`DPR=${after.dpr}  真实渲染宽=${after.realPx}px  computed=${after.sbWidth}  radius=${after.radius}  thumb=${after.thumb}`);
  const grew = after.realPx > base.realPx + 1;
  info(grew ? `   → 实际渲染宽 ${base.realPx}px → ${after.realPx}px（涨 ${after.realPx - base.realPx}px，回到系统默认）` : '   → 宽度未变');
  ok('注入 scrollbar-color 后真实渲染宽确实变大（::-webkit-scrollbar 被顶掉）', grew, `基线 ${base.realPx}px → 注入后 ${after.realPx}px`);
  // ★ 这是本轮最有价值的发现：computed 全部不报错，仍然"看起来正常"
  ok('★ 注入后 computed width 仍报 10px —— computed 骗人，不能作为验收依据', after.sbWidth === '10px', after.sbWidth);
  ok('★ 注入后 computed 圆角仍报 5px —— 骗人', after.radius === '5px', after.radius);
  ok('★ 注入后 computed thumb 色仍报 55% —— 骗人', after.thumb === base.thumb, after.thumb);
  info('   ↑ 结论：加一行 scrollbar-color，会静默把滚动条退回系统 15px，');
  info('     而 getComputedStyle 读到的 width/radius/backgroundColor 全部仍报正确值。');
  info('     任何靠 computed 断言的自动化测试都发现不了。这条约束必须写进代码注释。');

  // ── 移除注入，确认可完全恢复
  out.push('');
  out.push('【移除注入（确认可完全恢复，排除「一旦污染永久损坏」）】');
  await conn.evaluate(`(() => { document.getElementById('qa-rev-inject')?.remove(); document.getElementById('qa-rev-probe')?.remove(); return true; })()`);
  await sleep(400);
  const restored = await measure('restored');
  info(`DPR=${restored.dpr}  真实渲染宽=${restored.realPx}px  computed=${restored.sbWidth}  radius=${restored.radius}  thumb=${restored.thumb}`);
  ok('移除注入后真实渲染宽回到 10px', restored.realPx === 10, `${restored.realPx}px`);
  ok('移除注入后 computed 回到 10px', restored.sbWidth === '10px', restored.sbWidth);
  ok('移除注入后圆角回到 5px', restored.radius === '5px', restored.radius);
  ok('移除注入后 thumb 色回到基线', restored.thumb === base.thumb, restored.thumb);

  // ── 补充：scrollbar-width 是否也会顶掉
  out.push('');
  out.push('【对照：scrollbar-width 的哪一侧会顶掉（说清边界，避免过度归纳）】');
  // 先说清一件容易搞错的事：
  //   我第一次写的是 scrollbar-width:auto，结论是「没变化」——那不是产品特性，是 auto 本来就是默认值，等于没写。
  //   真正的边界是：**非 auto 值**（none / thin / 具体宽度）才会触发标准滚动条接管，auto 不会。
  //   所以下面分两个对照：
  //     auto  → 应保持 10px（等价于没写，web k it 规则照旧）
  //     none  → 应彻底无条（证明非 auto 值确实会接管）
  await conn.evaluate(`(() => {
    const s = document.createElement('style');
    s.id = 'qa-rev-inject-auto';
    s.textContent = 'html, body, * { scrollbar-width: auto; }';
    document.head.appendChild(s);
    return true;
  })()`);
  await sleep(450);
  const afterAuto = await measure('sw-auto');
  info(`注入 scrollbar-width:auto（=默认值）→ 真实渲染 ${afterAuto.realPx}px（应仍 10px，说明 auto 是 no-op）`);
  ok('scrollbar-width:auto 是 no-op（等于没写，webkit 规则照旧生效）', afterAuto.realPx === 10, `${afterAuto.realPx}px`);
  await conn.evaluate(`document.getElementById('qa-rev-inject-auto')?.remove()`);
  await sleep(300);

  await conn.evaluate(`(() => {
    const s = document.createElement('style');
    s.id = 'qa-rev-inject2';
    // 用 none 而非 thin —— thin 在 Chromium 下恰好也是 10px，
    // 与我们的目标值撞在一起，无法区分「我们的规则生效」与「系统 thin 生效」。
    s.textContent = 'html, body, * { scrollbar-width: none; }';
    document.head.appendChild(s);
    return true;
  })()`);
  await sleep(500);
  const afterNone = await measure('sw-none');
  info(`注入 scrollbar-width:none（非默认值）→ 真实渲染 ${afterNone.realPx}px  computed=${afterNone.sbWidth}  radius=${afterNone.radius}`);
  ok('scrollbar-width:none 确实接管（非 auto 值才会顶掉 webkit）', afterNone.realPx === 0,
    `${afterNone.realPx}px（基线 10px）`);
  ok('★ 且 computed 同样仍报 10px —— 同一类静默失效，测试读 computed 抓不到', afterNone.sbWidth === '10px', afterNone.sbWidth);
  await conn.evaluate(`document.getElementById('qa-rev-inject2')?.remove()`);
  await sleep(300);
  const final = await measure('final');
  ok('最终完全恢复 10px / 5px / 55%', final.realPx === 10 && final.radius === '5px' && /0\.55\)/.test(final.thumb),
    `${final.realPx}px / ${final.radius} / ${final.thumb}`);
  await conn.evaluate(`document.getElementById('qa-rev-probe')?.remove()`);

  conn.close();
} catch (e) {
  ok('脚本执行', false, String(e.message).slice(0, 240));
} finally {
  child.kill();
  await sleep(700);
  try { rmSync(dataDir, { recursive: true, force: true }); rmSync(profileDir, { recursive: true, force: true }); } catch {}
}

console.log(out.join('\n'));
console.log(`\n${fail === 0 ? '反向验证成立 —— 该约束是真实的，不是迷信' : `${fail} FAIL`}`);
mkdirSync('tests/logs', { recursive: true });
writeFileSync('tests/logs/qa-172-scrollbar-counterproof.log', out.join('\n') + '\n');
process.exit(fail === 0 ? 0 : 1);