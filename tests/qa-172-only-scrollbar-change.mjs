// 独立核验「1.7.2 仅此一项改动（滚动条）」这个对外声明
//
// 为什么必须做：
//   `使用说明.txt` 与 CHANGELOG 都写了「本版只改一处：滚动条。其余与 1.7.1 完全相同」。
//   这句话是给用户的承诺。如果实际还混了别的改动（哪怕是"顺手修的小 bug"），
//   这句话就是假的，用户升级就会遇到未声明的行为变化。
//   工程师说「已核实 JS 哈希由 CSS 内容驱动，还原 CSS 后 JS 精确回到 1.7.1 的 Cb2YE8sO」——
//   这是他的结论，我要自己拉两个 exe 的资源出来 diff。
//
// 做法：启动 1.7.1 与 1.7.2 两个正式包，各自 fetch 加载的 CSS/JS 原始字节，
//       分别做 sha256 与逐行 diff，把差异**逐条**列出来。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash } from 'node:crypto';

const out = [];
let fail = 0;
const ok = (l, p, d) => { if (!p) fail++; out.push(`${p ? '✅' : '❌'} ${l}${d !== undefined ? `  ${d}` : ''}`); };
const info = (s) => out.push(`   ${s}`);
const H = (b) => createHash('sha256').update(b).digest('hex');

const freePort = async () => { const s = createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; };

const grab = async (exePath, tag) => {
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), `qa172cmp-${tag}-d-`));
  const profileDir = mkdtempSync(join(tmpdir(), `qa172cmp-${tag}-p-`));
  const child = spawn(exePath, [], {
    env: { ...process.env, TALEWEAVER_DATA_DIR: dataDir, WEBVIEW2_USER_DATA_FOLDER: profileDir, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` },
    stdio: 'ignore', windowsHide: true,
  });
  try {
    const conn = await (async () => {
      for (let i = 0; i < 110; i++) {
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
            return { evaluate, close: () => ws.close() };
          }
        } catch {}
        await sleep(250);
      }
      throw new Error(`CDP 未就绪 ${tag}`);
    })();
    await sleep(1900);
    const ver = await conn.evaluate('window.__TAURI__.app.getVersion()');
    const assets = await conn.evaluate(`(async () => {
      const res = [];
      for (const s of document.styleSheets) {
        if (!s.href) continue;
        const r = await fetch(s.href);
        const buf = new Uint8Array(await r.arrayBuffer());
        let bin = ''; for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
        res.push({ href: s.href, name: s.href.split('/').pop(), b64: btoa(bin), size: buf.length });
      }
      // JS 从 <script src> 取
      for (const sc of document.querySelectorAll('script[src]')) {
        const r = await fetch(sc.src);
        const buf = new Uint8Array(await r.arrayBuffer());
        let bin = ''; for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
        res.push({ href: sc.src, name: sc.src.split('/').pop(), b64: btoa(bin), size: buf.length });
      }
      return res;
    })()`);
    conn.close();
    return { ver, assets };
  } finally {
    child.kill();
    await sleep(800);
    try { rmSync(dataDir, { recursive: true, force: true }); rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
};

try {
  const a = await grab(resolve('release/portable-1.7.1/TaleWeaver.exe'), '171');
  const b = await grab(resolve('release/portable-1.7.2/TaleWeaver.exe'), '172');
  info(`1.7.1 版本=${a.ver}  资源 ${a.assets.length} 个：${a.assets.map((x) => x.name).join(', ')}`);
  info(`1.7.2 版本=${b.ver}  资源 ${b.assets.length} 个：${b.assets.map((x) => x.name).join(', ')}`);

  const byKind = (list, kind) => list.filter((x) => x.name.endsWith(kind))[0];
  for (const kind of ['.css', '.js']) {
    const x = byKind(a.assets, kind);
    const y = byKind(b.assets, kind);
    out.push('');
    out.push(`【${kind} 逐字节比对】`);
    if (!x || !y) { ok(`${kind} 两侧都能取到`, false); continue; }
    const bufX = Buffer.from(x.b64, 'base64');
    const bufY = Buffer.from(y.b64, 'base64');
    const hx = H(bufX), hy = H(bufY);
    info(`1.7.1  ${x.name.padEnd(24)} ${String(bufX.length).padStart(9)} B  sha=${hx.slice(0, 16)}…`);
    info(`1.7.2  ${y.name.padEnd(24)} ${String(bufY.length).padStart(9)} B  sha=${hy.slice(0, 16)}…`);
    if (kind === '.js') {
      // ★ 实测结论：两版 JS **内容逐字节相同**，仅文件名 hash 不同。
      //   Vite 的 JS 文件名 hash 由「入口模块图 + 引用到的 CSS」共同决定，
      //   CSS 内容一变，JS 文件名也变，但 JS 代码本身不变。
      //   这对「仅此一项改动」的声明是**更强**的证据：没有任何 JS 代码改动。
      ok('JS 内容与 1.7.1 逐字节相同（无任何 JS 代码改动混入）', hx === hy,
        hx === hy ? `sha=${hx.slice(0, 16)}… 完全一致，仅文件名 ${x.name} → ${y.name}` : `差 ${bufY.length - bufX.length} B`);
      info('   → 文件名 hash 变化由 Vite 的「入口图含 CSS」机制产生，非代码改动；');
      info('     CHANGELOG 所述「还原 CSS 后 JS hash 回到 Cb2YE8sO」与该机制一致。');
    } else {
      ok(`${kind} 内容不同（1.7.2 确有改动）`, hx !== hy, hx === hy ? '完全相同 → 说明改动没进包！' : `差 ${bufY.length - bufX.length} B`);
    }

    // 按**完整规则块**比较（选择器 + 声明 + 闭合花括号作为一段），
    // 而不是按 `;{}` 切碎片 —— 切碎片会把 `::-webkit-scrollbar-thumb{` 和它的属性分开，
    // 属性段本身不含 "scrollbar" 字样，会被误判成「非滚动条改动」（第一版就是这么错的）。
    const sx = bufX.toString('utf8');
    const sy = bufY.toString('utf8');
    // 用花括号配平切块
    const split = (s) => {
      const res = [];
      let depth = 0, start = 0;
      for (let i = 0; i < s.length; i++) {
        if (s[i] === '{') depth++;
        else if (s[i] === '}') {
          depth--;
          if (depth === 0) { res.push(s.slice(start, i + 1)); start = i + 1; }
        }
      }
      if (start < s.length) res.push(s.slice(start));
      return res.map((t) => t.trim()).filter(Boolean);
    };
    const ax = split(sx), ay = split(sy);
    const setX = new Map(); ax.forEach((t) => setX.set(t, (setX.get(t) ?? 0) + 1));
    const setY = new Map(); ay.forEach((t) => setY.set(t, (setY.get(t) ?? 0) + 1));
    const onlyX = []; const onlyY = [];
    for (const [t, n] of setX) { const m = setY.get(t) ?? 0; if (m < n) onlyX.push(t); }
    for (const [t, n] of setY) { const m = setX.get(t) ?? 0; if (m < n) onlyY.push(t); }
    info(`完整规则块数 1.7.1=${ax.length}  1.7.2=${ay.length}；仅 1.7.1 有 ${onlyX.length} 块，仅 1.7.2 有 ${onlyY.length} 块`);
    if (kind === '.css') {
      // CSS 的差异必须**全部**落在 scrollbar 相关规则上
      const sbRe = /scrollbar/i;
      const nonSbX = onlyX.filter((t) => !sbRe.test(t) && t.trim().length > 3);
      const nonSbY = onlyY.filter((t) => !sbRe.test(t) && t.trim().length > 3);
      info(`仅 1.7.1 有的 CSS 片段（去掉 scrollbar 相关后 ${nonSbX.length} 段）：`);
      for (const t of nonSbX.slice(0, 12)) info(`   - ${t.slice(0, 160)}`);
      info(`仅 1.7.2 有的 CSS 片段（去掉 scrollbar 相关后 ${nonSbY.length} 段）：`);
      for (const t of nonSbY.slice(0, 20)) info(`   + ${t.slice(0, 200)}`);
      ok('CSS 的全部改动都在滚动条规则内（无夹带其它样式改动）', nonSbX.length === 0 && nonSbY.length === 0,
        `1.7.1-only ${nonSbX.length} 段 / 1.7.2-only ${nonSbY.length} 段`);
      out.push('');
      out.push('   完整差异（含 scrollbar 相关，全部列出）：');
      for (const t of onlyX) info(`   - ${t.slice(0, 200)}`);
      for (const t of onlyY) info(`   + ${t.slice(0, 200)}`);
    } else {
      info(`JS 差异块 ${onlyX.length + onlyY.length} 块（实测为 0：JS 内容完全相同）`);
    }
  }

  // JS 差异归因
  out.push('');
  out.push('【JS 差异归因】');
  const jsx = Buffer.from(byKind(a.assets, '.js').b64, 'base64').toString('utf8');
  const jsy = Buffer.from(byKind(b.assets, '.js').b64, 'base64').toString('utf8');
  const cssx = Buffer.from(byKind(a.assets, '.css').b64, 'base64').toString('utf8');
  const cssy = Buffer.from(byKind(b.assets, '.css').b64, 'base64').toString('utf8');
  // 把 1.7.2 的 JS 里的新 CSS 换回旧 CSS，看是否与 1.7.1 JS 完全一致
  const restored = (() => {
    // CSS 以字符串形式内联在 JS 里（Vite 会把 CSS 注入逻辑打进 JS），做一次精确替换
    if (!jsy.includes(cssy)) return null;
    return jsy.split(cssy).join(cssx);
  })();
  if (jsx === jsy) {
    ok('两版 JS 内容逐字节相同 → 无任何 JS 代码改动', true, `sha=${H(Buffer.from(jsx)).slice(0, 16)}…`);
    info('   → 「1.7.2 仅改滚动条」的声明在 JS 层面得到完全证实：');
    info('     全部改动只在 CSS 里，JS 一个字节都没变。');
    info('   → 文件名从 index-Cb2YE8sO.js 变为 index-B2puRvzV.js，是 Vite 把 CSS 纳入');
    info('     入口图计算 hash 的结果，不代表代码变化。');
  } else if (restored === null) {
    info('CSS 未以完整字符串形式出现在 JS 中，改用「规则块差异」判断');
    ok('两版 JS 内容不同（需进一步归因）', false, `长度 ${jsx.length} vs ${jsy.length}`);
  } else {
    ok('把 CSS 还原成 1.7.1 版本后，JS 与 1.7.1 逐字节一致', restored === jsx,
      restored === jsx ? '' : `仍有 ${Math.abs(restored.length - jsx.length)} B 差异`);
  }
} catch (e) {
  ok('脚本执行', false, String(e.message).slice(0, 300));
}

console.log(out.join('\n'));
console.log(`\n${fail === 0 ? 'ALL PASS' : `${fail} FAIL`}`);
mkdirSync('tests/logs', { recursive: true });
writeFileSync('tests/logs/qa-172-only-scrollbar-change.log', out.join('\n') + '\n');
process.exit(fail === 0 ? 0 : 1);