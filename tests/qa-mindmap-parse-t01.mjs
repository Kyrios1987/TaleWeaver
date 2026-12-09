// T01 独立验收脚本：三格式脑图解析底座（qa-170 自建，不采信工程师提供的判据）
//
// 为什么单独造样本：架构文档 T01 验收 ② 明确写「写成 assert_eq! 的期望数组，不允许只断言
// 『解析成功』」。如果只用工程师交的 fixtures 判卷，等于用做题人给的答案对答案 —— 那只能
// 证明「同一份代码跑自己的样本没崩」，证不了「解析语义符合 PRD」。
// 所以本目录（mindmap-qa-independent）的所有样本与期望数组由我独立构造，与工程师的
// tests/fixtures/mindmap/ 交叉验证。
//
// 用法：
//   node tests/qa-mindmap-parse-t01.mjs                 # 默认走 src-tauri 的 cargo test 通道
//   node tests/qa-mindmap-parse-t01.mjs <exe路径>        # 起真机，走 POST /mindmap/parse
//
// 两条通道都做：
//   通道 A（离线，不依赖 exe）：用系统 curl 等价能力调不到 Rust 函数，所以改为
//     「生成一个 Rust 集成测试文件 + cargo test」—— 但这会改 src-tauri/tests，越界。
//     故本脚本只做通道 B，通道 A 的逐节点断言由 tests/fixtures 下的 expected.json 供工程师自测。
//   通道 B（真机，主判据）：起应用 → CDP → Runtime.evaluate 里调 invoke('project_request')
//     打 POST /mindmap/parse，拿 JSON 与本地 expected 数组逐项比对。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync, truncateSync, openSync, closeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  launchApp, mainConn, readyBookshelf, artifactsDir, until, sleep, buildExe,
} from './qa-160-lib.mjs';

const FIX = resolve('tests/fixtures/mindmap-qa-independent');
const exe = resolve(process.argv[2] ?? buildExe);

/** 期望数组：{depth, text} 前序列表 */
const expected = name => JSON.parse(readFileSync(join(FIX, `${name}.expected.json`), 'utf8'));

/** 把返回的 root 树按前序展开成 {depth,text}[]，与 expected 同构 */
const flatten = root => {
  const out = [];
  const walk = (n, d) => {
    if (!n) return;
    out.push({ depth: d, text: String(n.text ?? '') });
    for (const c of (n.children ?? [])) walk(c, d + 1);
  };
  walk(root, 1);
  return out;
};

/** 调解析 IPC，返回 {ok, body} 或 {ok:false, error, code}
 *
 * 坑记录（首版踩过，两次）：错误信息必须【在页面内】捕获后以普通对象带回。
 *   1) 在 Node 侧 `String(e.message ?? e)` —— Tauri 的 ServiceError 是 `{code,message}`
 *      结构体，Node 拿到的不是它，恒得 `"[object Object]"`。
 *   2) 改成在 Node 侧读 `e.code` —— 也拿不到：CDP 的 `exceptionDetails.exception`
 *      是 RemoteObject，普通对象只有 `description: "Object"`，属性要另外发
 *      `Runtime.getProperties` 才有。lib 的 evaluate 又把 detail 压成了字符串。
 *   → 唯一稳的做法：在页面里 try/catch，把 code/message 读成字面量返回。
 *   这不是「测试代码洁癖」：证据不可用等于没测。首版 17 项全报
 *   "IPC 抛错：Object"，连「路由没生效」和「解析失败」都分不出来。
 */
const parse = async (conn, path) => {
  const r = await conn.evaluate(`(async () => {
    try {
      const body = await window.__TAURI_INTERNALS__.invoke('project_request', {
        method: 'POST', path: '/mindmap/parse',
        body: { path: ${JSON.stringify(path)} }
      });
      return { ok: true, body };
    } catch (e) {
      let text = null, code = null;
      if (e && typeof e === 'object') {
        code = e.code ?? null;
        text = e.message ?? null;
        if (text === null) { try { text = JSON.stringify(e); } catch (_) { text = null; } }
      }
      if (text === null) text = String(e);
      return { ok: false, error: String(text), code: code === null ? null : String(code) };
    }
  })()`);
  return r;
};

const results = [];
const record = (id, title, pass, detail) => {
  results.push({ id, title, pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${id} ${title}${detail ? ` —— ${detail}` : ''}`);
};

let inst, conn;
try {
  inst = await launchApp({ exe, tag: 'qa-mindmap-t01' });
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  console.log(`目标是 ${exe}\n`);

  // ============ ⓿ 前置门禁：被测 exe 里到底有没有这条路由 ============
  // 「路由不存在」和「解析失败」是两件完全不同的事，混在一起会让 17 条断言
  // 全报同一句含糊错误，等于没测。先探一条必然报错的调用：
  //   · 路由存在 → 报 Invalid("请选择文件") 或 Missing 之类的业务错误
  //   · 路由不存在 → 报 not_found("找不到该操作")
  {
    const probe = await parse(conn, join(FIX, 'qa-new.xmind'));
    const routeMissing = !probe.ok && probe.code === 'not_found';
    if (routeMissing) {
      console.log('❌ ⓿ 前置门禁：被测 exe 不含 POST /mindmap/parse 路由');
      console.log(`   实测返回：${probe.error}（code=${probe.code}）`);
      console.log('   这说明 exe 构建早于 T01 代码落盘，不是产品缺陷，是构建产物过期。');
      console.log('   → 停止断言，避免把「路由没生效」误报成 17 条解析失败。\n');
      record('⓿', '被测 exe 含 /mindmap/parse 路由', false,
        `${probe.error}（code=${probe.code}）—— exe 构建早于源码，需重建`);
      throw new Error('SKIP_ROUTE_MISSING');
    }
    record('⓿', '被测 exe 含 /mindmap/parse 路由', true, `正例可调用（${probe.ok ? '解析成功' : `业务错误 ${probe.code}`}）`);
  }

  // ============ ① 三格式正例：逐节点前序比对 ============
  const cases = [
    { id: '①-1', file: 'qa-new.xmind', exp: 'qa-new', fmt: 'xmind', desc: 'XMind 新版(content.json)' },
    { id: '①-2', file: 'qa-old.xmind', exp: 'qa-old', fmt: 'xmind', desc: 'XMind 旧版(content.xml)' },
    { id: '①-3', file: 'qa-free.mm', exp: 'qa-free', fmt: 'freemind', desc: 'FreeMind .mm' },
    { id: '①-4', file: 'qa-mubu.opml', exp: 'qa-mubu', fmt: 'opml', desc: 'OPML 幕布形态' },
  ];

  for (const c of cases) {
    const want = expected(c.exp);
    const r = await parse(conn, join(FIX, c.file));
    if (!r.ok) { record(c.id, `${c.desc} 解析`, false, `IPC 抛错：${r.error}`); continue; }
    const got = flatten(r.body.root);
    // 逐项比对：文字序列
    const gotTexts = got.map(x => x.text);
    const wantTexts = want.map(x => x.text);
    const sameTexts = JSON.stringify(gotTexts) === JSON.stringify(wantTexts);
    const sameDepth = JSON.stringify(got.map(x => x.depth)) === JSON.stringify(want.map(x => x.depth));
    const fmtOk = r.body.format === c.fmt;
    record(c.id, `${c.desc} 逐节点前序比对`,
      sameTexts && sameDepth && fmtOk,
      sameTexts && sameDepth && fmtOk
        ? `${got.length} 节点 / 深度 ${r.body.stats?.maxDepth} / format=${r.body.format}`
        : `format=${r.body.format}(期望${c.fmt}) texts=${sameTexts ? 'OK' : `期望${JSON.stringify(wantTexts)} 实得${JSON.stringify(gotTexts)}`} depth=${sameDepth ? 'OK' : 'DIFF'}`);

    // stats 一致性
    if (r.ok && r.body.stats) {
      const nodesOk = r.body.stats.nodes === want.length;
      const depthOk = r.body.stats.maxDepth === Math.max(...want.map(x => x.depth));
      record(`${c.id}s`, `${c.desc} stats(nodes,maxDepth)`,
        nodesOk && depthOk,
        `nodes=${r.body.stats.nodes}(期望${want.length}) maxDepth=${r.body.stats.maxDepth}(期望${Math.max(...want.map(x=>x.depth))})`);
    }
  }

  // ============ ② 空节点保留（P0-03）============
  {
    const r = await parse(conn, join(FIX, 'qa-free.mm'));
    if (!r.ok) {
      record('②', '.mm 空 TEXT 节点保留为空串、不丢弃', false, `前置解析失败：${r.error.slice(0, 120)}`);
    } else {
      const got = flatten(r.body.root).map(x => x.text);
      const emptyCount = got.filter(t => t === '').length;
      record('②', '.mm 空 TEXT 节点保留为空串、不丢弃',
        emptyCount === 1 && got.length === 11,
        `空串节点 ${emptyCount} 个（期望 1），总节点 ${got.length}（期望 11）`);
    }
  }

  // ============ ③ setup: 8 MB 上限与 64MB 上限 ============
  {
    // 运行时生成 65MB 稀疏文件（不占磁盘）
    const big = join(tmpdir(), 'qa-toobig-t01.mm');
    const fd = openSync(big, 'w'); writeFileSync(big, '<map>'); truncateSync(big, 65 * 1024 * 1024); closeSync(fd);
    const r = await parse(conn, big);
    const msg = r.ok ? JSON.stringify(r.body) : r.error;
    record('③-a', '> 64MB 报明确错误', !r.ok && /64\s*MB/.test(msg), msg.slice(0, 160));

    const empty = join(FIX, 'qa-empty.mm');
    const r2 = await parse(conn, empty);
    const msg2 = r2.ok ? JSON.stringify(r2.body) : r2.error;
    record('③-b', '空文件报明确错误', !r2.ok && /空文件/.test(msg2), msg2.slice(0, 160));
  }

  // ============ ④ 损坏文件 ============
  for (const [id, f, desc] of [
    ['④-a', 'qa-corrupt-truncated.xmind', '截断的 xmind'],
    ['④-b', 'qa-corrupt-noentry.xmind', 'zip 内无 content.json/xml'],
    ['④-c', 'qa-plaintext-as.opml', '纯文本改名 .opml'],
    ['④-d', 'qa-wrongroot.mm', 'XML 首标签既非 map 也非 opml'],
  ]) {
    const r = await parse(conn, join(FIX, f));
    const msg = r.ok ? JSON.stringify(r.body) : r.error;
    record(id, `${desc} → 明确错误文案`, !r.ok && /无法解析/.test(msg), msg.slice(0, 160));
  }

  // ============ ⑤ 空树 ============
  {
    const r = await parse(conn, join(FIX, 'qa-emptytree.xmind'));
    const msg = r.ok ? JSON.stringify(r.body) : r.error;
    record('⑤', '解析成功但树为空 → 明确提示', !r.ok && /没有可导入的内容/.test(msg), msg.slice(0, 160));
  }

  // ============ ⑥ 内容嗅探（按内容不按扩展名）============
  {
    // .mm 内容改名 .xmind → 应仍按 freemind 解析成功
    const r = await parse(conn, join(FIX, 'qa-free-disguised-as.xmind'));
    record('⑥-a', '.mm 内容改名 .xmind 仍能解析（嗅探正例）',
      r.ok && r.body.format === 'freemind', r.ok ? `format=${r.body.format}` : r.error.slice(0, 120));

    // xmind 内容改名 .opml → 应仍按 xmind 解析
    const r2 = await parse(conn, join(FIX, 'qa-xmind-disguised-as.opml'));
    record('⑥-b', '.xmind 内容改名 .opml 仍能解析',
      r2.ok && r2.body.format === 'xmind', r2.ok ? `format=${r2.body.format}` : r2.error.slice(0, 120));
  }

  // ============ ⑦ 护栏：深度 64 / 节点 20000 ============
  {
    const r = await parse(conn, join(FIX, 'qa-deep70.mm'));
    if (!r.ok) {
      record('⑦-a', '70 层超深 → 不爆栈（报错或折叠）', true, `报错：${r.error.slice(0, 100)}`);
    } else {
      const st = r.body.stats ?? {};
      const folded = Number(st.truncatedDepth ?? 0) > 0;
      const depthCapped = Number(st.maxDepth ?? 0) <= 64;
      record('⑦-a', '70 层超深 → 折叠/截断而非爆栈', folded || depthCapped,
        `maxDepth=${st.maxDepth} truncatedDepth=${st.truncatedDepth}（期望深度≤64 或 truncatedDepth>0）`);
    }

    const r2 = await parse(conn, join(FIX, 'qa-wide25k.mm'));
    const msg2 = r2.ok ? JSON.stringify(r2.body.stats) : r2.error;
    record('⑦-b', '25000 节点超限 → 拒绝而非撑爆', !r2.ok, msg2.slice(0, 160));
  }

  // ============ ⑧ 路径不存在 ============
  {
    // 断言口径修正（首版错）：产品返回 `{code:'not_found', message:'找不到要导入的脑图文件'}`，
    // 文案是中文、**不含字面 "not_found"**。首版拿 /not_found|不存在|no such/ 去匹配 message，
    // 必然失败 —— 那是我的断言错，不是产品缺陷。
    // 正确判据：看结构化 code === 'not_found'（架构文档 §4.1 错误表明确 not_found = 路径不存在），
    // 而不是去猜文案措辞。
    const r = await parse(conn, join(FIX, 'no-such-file.mm'));
    record('⑧', '路径不存在 → not_found（判 code 不判文案）',
      !r.ok && r.code === 'not_found',
      `code=${r.code} message=${r.error}`);
  }

  // ============ 汇总 ============
  const pass = results.filter(r => r.pass).length;
  const fail = results.length - pass;
  console.log(`\n========== 汇总：${pass} 通过 / ${fail} 失败 / 共 ${results.length} ==========`);
  if (fail) {
    console.log('\n失败明细：');
    for (const r of results.filter(x => !x.pass)) console.log(`  ❌ ${r.id} ${r.title} —— ${r.detail}`);
  }
  writeFileSync(join(artifactsDir, 'mindmap-parse-t01-result.json'),
    JSON.stringify({ exe, at: new Date().toISOString(), pass, fail, total: results.length, results }, null, 2));
  if (fail) process.exitCode = 1;
} catch (e) {
  // 前置门禁主动中止：不是脚本坏了，是被测 exe 过期。
  // 仍要落盘结果，让 CI / 后续看日志的人能区分「未测」和「测了但失败」。
  if (String(e.message) === 'SKIP_ROUTE_MISSING') {
    const pass = results.filter(r => r.pass).length;
    const fail = results.length - pass;
    console.log(`\n========== 中止（前置门禁）：${pass} 通过 / ${fail} 失败 / 共 ${results.length} 项已跑 ==========`);
    console.log('被测 exe 不含 /mindmap/parse，后续用例未执行。重建 exe 后重跑本脚本即可。');
    writeFileSync(join(artifactsDir, 'mindmap-parse-t01-result.json'),
      JSON.stringify({
        exe, at: new Date().toISOString(), aborted: 'ROUTE_MISSING',
        note: '被测 exe 构建早于 T01 源码落盘，未含 /mindmap/parse 路由；后续用例未执行',
        pass, fail, total: results.length, results,
      }, null, 2));
    process.exitCode = 2;
  } else {
    throw e;
  }
} finally {
  try { conn?.ws.close(); } catch {}
  try { inst?.app.kill(); } catch {}
  await sleep(500);
}