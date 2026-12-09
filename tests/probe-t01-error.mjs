// T01 调试探针：拿 POST /mindmap/parse 的真实错误（不改产品代码、不改验收脚本口径，
// 只为了把 "IPC 抛错：Object" 变成可判读的原因）
import { resolve, join } from 'node:path';
import { launchApp, mainConn, readyBookshelf } from './qa-160-lib.mjs';

const FIX = resolve('tests/fixtures/mindmap-qa-independent');
const exe = resolve(process.argv[2] ?? 'src-tauri/target/release/TaleWeaver.exe');

const inst = await launchApp({ exe, tag: 't01-debug' });
try {
  const conn = await mainConn(inst);
  await readyBookshelf(conn);

  const probe = async (file) => {
    const p = join(FIX, file);
    const raw = await conn.evaluate(`(async () => {
      try {
        const r = await window.__TAURI_INTERNALS__.invoke('project_request', {
          method: 'POST', path: '/mindmap/parse', body: { path: ${JSON.stringify(p)} }
        });
        return { ok: true, json: JSON.stringify(r).slice(0, 400) };
      } catch (e) {
        // 把错误对象的所有可枚举属性 + 原型链 + JSON 化 全端出来
        const out = { ok: false };
        out.typeof = typeof e;
        out.ctor = e && e.constructor && e.constructor.name;
        out.json = (() => { try { return JSON.stringify(e); } catch (_) { return '<JSON 失败>'; } })();
        out.keys = e && typeof e === 'object' ? Object.keys(e) : [];
        out.ownNames = e && typeof e === 'object' ? Object.getOwnPropertyNames(e) : [];
        out.string = String(e);
        out.msg = e && e.message;
        out.code = e && e.code;
        out.data = e && e.data;
        try { out.entries = e && typeof e === 'object' ? Object.fromEntries(Object.entries(e)) : null; } catch (_) {}
        return out;
      }
    })()`);
    return raw;
  };

  console.log('=== 目标 exe ===');
  console.log(exe);
  console.log('\n=== 正例 qa-new.xmind ===');
  console.log(JSON.stringify(await probe('qa-new.xmind'), null, 2));
  console.log('\n=== 空文件 qa-empty.mm ===');
  console.log(JSON.stringify(await probe('qa-empty.mm'), null, 2));
} finally {
  try { inst.app.kill(); } catch (_) {}
}