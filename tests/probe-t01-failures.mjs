// T01 三条失败项的定性探针：把「产品缺陷」与「我的断言/样本错」分开
import { resolve, join } from 'node:path';
import { launchApp, mainConn, readyBookshelf } from './qa-160-lib.mjs';

const FIX = resolve('tests/fixtures/mindmap-qa-independent');
const exe = resolve(process.argv[2] ?? 'src-tauri/target/release/TaleWeaver.exe');

const call = async (conn, file) => conn.evaluate(`(async () => {
  try {
    const body = await window.__TAURI_INTERNALS__.invoke('project_request', {
      method: 'POST', path: '/mindmap/parse',
      body: { path: ${JSON.stringify(join(FIX, file))} }
    });
    return { ok: true, body };
  } catch (e) {
    return { ok: false, code: e && e.code, message: e && e.message };
  }
})()`);

const inst = await launchApp({ exe, tag: 't01-probe3' });
try {
  const conn = await mainConn(inst);
  await readyBookshelf(conn);

  console.log('=== ⑤ 空树：三种「空」的形态 ===');
  for (const f of ['qa-emptytree.xmind', 'qa-emptysheet.xmind', 'qa-noroot.xmind']) {
    const r = await call(conn, f);
    console.log(`\n  ${f}`);
    console.log('   ', r.ok
      ? `ok=true  root.text=${JSON.stringify(r.body.root.text)} nodes=${r.body.stats.nodes} children=${r.body.root.children.length}`
      : `ok=false code=${r.code} message=${r.message}`);
  }

  console.log('\n=== ⑧ 路径不存在：不同形态的路径 ===');
  for (const p of ['no-such-file.mm', 'no-such-file.xmind', 'no-such-dir/no-such-file.mm']) {
    const r = await call(conn, p);
    console.log(`  ${p.padEnd(28)} -> ${r.ok ? 'ok=true（意外）' : `code=${r.code} message=${r.message}`}`);
  }

  console.log('\n=== ①-4 OPML：text 与 title 的优先级 ===');
  const r = await call(conn, 'qa-mubu.opml');
  if (r.ok) {
    const walk = (n, d, out) => { out.push(`${'  '.repeat(d)}[${d}] "${n.text}"`); (n.children || []).forEach(c => walk(c, d + 1, out)); return out; };
    console.log(walk(r.body.root, 1, []).join('\n'));
    console.log(`\n  stats = ${JSON.stringify(r.body.stats)}`);
  } else {
    console.log(`  code=${r.code} message=${r.message}`);
  }
} finally {
  try { inst.app.kill(); } catch (_) {}
  await new Promise(r => setTimeout(r, 500));
}