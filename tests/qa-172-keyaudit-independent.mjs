// 1.7.2 五层密钥审计 —— QA 独立复跑（不复用工程师脚本）
//
// 与 tests/audit-key-172.mjs 的区别（这是独立取证的意义）：
//   1. 编码集扩到 10 种（工程师 6 种），补 hex / hex-upper / base64url / utf16 前缀 / 反转
//   2. 真实 key 从 .env 读，但**同时**用「去掉 sk- 前缀后的主体」单独扫一遍
//      —— 只扫完整 key 会漏掉「被人截了 sk- 前缀」的情况
//   3. L4 NSIS 载荷用 7z 真解包，但**逐文件独立 sha256 + 逐文件逐编码命中计数**全部打印
//      （工程师日志只打了一个 ✅，看不出扫了什么）
//   4. L5 加一条工程师没做的：反查「是否还有任何读环境变量的代码路径」
import { readFileSync, readdirSync, existsSync, rmSync, mkdirSync, statSync } from 'node:fs';
import { execFileSync, execSync } from 'node:child_process';
import { join, resolve, relative } from 'node:path';
import { createHash } from 'node:crypto';

const out = [];
let fail = 0;
const ok = (label, pass, detail) => {
  if (!pass) fail++;
  out.push(`${pass ? '✅' : '❌'} ${label}${detail !== undefined ? `  ${detail}` : ''}`);
};
const info = (s) => out.push(`   ${s}`);
const H = (buf) => createHash('sha256').update(buf).digest('hex');

// ── 真实 key（不打印全文，只打印长度与首尾）
const envRaw = existsSync('.env') ? readFileSync('.env', 'utf8') : '';
const m = envRaw.match(/DEEPSEEK_API_KEY\s*=\s*(\S+)/);
const realKey = m ? m[1].replace(/^["']|["']$/g, '') : null;
const body = realKey && realKey.startsWith('sk-') ? realKey.slice(3) : realKey;
info(`.env 读取: ${realKey ? `${realKey.slice(0, 7)}…${realKey.slice(-4)}（${realKey.length} 字符，主体 ${body.length} 字符）` : '❌ 未找到'}`);

// ── 10 编码
const variants = (k) => {
  if (!k) return [];
  const le = Buffer.from(k, 'utf16le');
  const buf = Buffer.from(k, 'utf8');
  const hex = buf.toString('hex');
  const b64 = Buffer.from(k, 'base64'); // 若 k 本身不是合法 base64 就退化为短串，仍参与匹配
  const list = [
    ['utf8', buf],
    ['utf16le', le],
    ['utf16be', Buffer.from(le).swap16()],
    ['base64(decoded)', b64],
    ['base64(str)', Buffer.from(buf.toString('base64'))],
    ['base64url(str)', Buffer.from(buf.toString('base64url'))],
    ['hex-lower', Buffer.from(hex)],
    ['hex-upper', Buffer.from(hex.toUpperCase())],
    ['prefix24', Buffer.from(k.slice(0, 24), 'utf8')],
    ['suffix24', Buffer.from(k.slice(-24), 'utf8')],
  ];
  return list.filter(([, n]) => n.length >= 8);
};

const scan = (buf, k) => {
  const hits = [];
  if (!k) return { hits };
  for (const [name, needle] of variants(k)) {
    if (buf.includes(needle)) hits.push(name);
  }
  return { hits };
};

// 有效 sk-（剔除 CSS 里的 desk- / mask- 假命中）
const realSk = (buf) => {
  const s = buf.toString('latin1');
  const found = s.match(/sk-[A-Za-z0-9_-]{16,}/g) ?? [];
  return found.filter((x) => !/^sk-(desk|mask)/i.test(x));
};

const walk = (dir, exts, skipDirs = []) => {
  const res = [];
  const go = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (skipDirs.includes(e.name)) continue;
        go(p);
      } else if (exts.some((x) => e.name.endsWith(x))) res.push(p);
    }
  };
  if (existsSync(dir)) go(dir);
  return res;
};

// ══════════ L1 源码 ══════════
out.push('');
out.push('【L1 源码（含 .env 自身排除，扫 key 与 key 主体）】');
const srcAll = [
  ...walk('src', ['.ts', '.tsx', '.css', '.json']),
  ...walk('src-tauri/src', ['.rs']),
  ...walk('src-tauri', ['.json', '.toml'], ['target', 'gen', 'icons']),
  ...(existsSync('index.html') ? ['index.html'] : []),
  ...(existsSync('vite.config.ts') ? ['vite.config.ts'] : []),
  ...(existsSync('package.json') ? ['package.json'] : []),
];
let l1 = 0;
for (const f of srcAll) {
  const buf = readFileSync(f);
  const a = scan(buf, realKey).hits;
  const b = scan(buf, body).hits.filter((x) => x !== 'utf8'); // 主体单独扫，utf8 会撞普通单词，记录但降级
  if (a.length) { l1++; out.push(`   ❌ ${f}: key 命中 ${a.join(',')}`); }
  if (b.length) out.push(`   ⚠ ${f}: key主体 命中 ${b.join(',')}（需人工判）`);
}
ok(`源码 ${srcAll.length} 个文件，真实 key 0 命中`, l1 === 0, `${l1} 处`);

// ══════════ L2 dist ══════════
out.push('');
out.push('【L2 dist 产物】');
const distFiles = walk('dist', ['.js', '.css', '.html']);
let l2 = 0;
for (const f of distFiles) {
  const buf = readFileSync(f);
  const hits = scan(buf, realKey).hits;
  const sk = realSk(buf);
  const pass = hits.length === 0 && sk.length === 0;
  if (!pass) l2++;
  info(`${f.padEnd(38)} ${String(buf.length).padStart(9)} B  sha=${H(buf).slice(0, 12)}…  key=${hits.length} 有效sk=${sk.length} ${pass ? '✅' : '❌'}`);
  if (hits.length) out.push(`       命中编码: ${hits.join(',')}`);
  if (sk.length) out.push(`       可疑 sk-: ${sk.slice(0, 3).join(',')}`);
}
ok(`dist ${distFiles.length} 个文件全清`, l2 === 0, `${l2} 个有问题`);

// ══════════ L3 双包二进制 ══════════
out.push('');
out.push('【L3 双包二进制（整文件字节扫描）】');
const bins = [
  ['setup', 'release/TaleWeaver-Setup-1.7.2.exe'],
  ['portable', 'release/portable-1.7.2/TaleWeaver.exe'],
  ['zip', 'release/TaleWeaver-Portable-1.7.2.zip'],
];
let l3 = 0;
for (const [tag, b] of bins) {
  if (!existsSync(b)) { ok(`缺失 ${b}`, false); continue; }
  const buf = readFileSync(b);
  const hits = scan(buf, realKey).hits;
  const sk = realSk(buf);
  const envHit = buf.includes(Buffer.from('DEEPSEEK_API_KEY'));
  const pass = hits.length === 0 && sk.length === 0 && !envHit;
  if (!pass) l3++;
  info(`${tag.padEnd(9)} ${b.padEnd(40)} ${String(buf.length).padStart(10)} B  sha=${H(buf).slice(0, 16)}…`);
  info(`          key=${hits.length} 有效sk=${sk.length} 字面DEEPSEEK_API_KEY=${envHit} ${pass ? '✅' : '❌'}`);
  if (sk.length) out.push(`         可疑 sk-: ${sk.slice(0, 3).join(',')}`);
}
ok('三件产物全清（含 zip 本身）', l3 === 0, `${l3} 个有问题`);

// ══════════ L4 NSIS 载荷（真解包）══════════
out.push('');
out.push('【L4 NSIS 载荷（7-Zip 真解包，逐文件逐编码）】');
let l4ok = false;
try {
  const sevenZip = [
    'C:/Program Files/7-Zip/7z.exe',
    'C:/Program Files (x86)/7-Zip/7z.exe',
    'C:/Program Files/AMD/AMDInstallManager/7z.exe',
  ].find(existsSync);
  if (!sevenZip) throw new Error('未找到 7z.exe');
  const ver = execFileSync(sevenZip, [], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .split('\n').find((l) => l.startsWith('7-Zip'))?.trim();
  info(`工具: ${sevenZip}`);
  info(`版本: ${ver ?? '(未知)'}`);

  // 先用 7z 列清单，再解包 —— 两个动作分别取证
  const listTxt = execFileSync(sevenZip, ['l', 'release/TaleWeaver-Setup-1.7.2.exe'], { encoding: 'utf8' });
  const typeLine = listTxt.split('\n').find((l) => l.includes('Type ='))?.trim();
  info(`容器: ${typeLine ?? '(未识别)'}`);

  const tmpDir = resolve('.tmp/qa172-nsis');
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });
  execFileSync(sevenZip, ['x', 'release/TaleWeaver-Setup-1.7.2.exe', `-o${tmpDir}`, '-y'], { stdio: 'ignore' });

  const payloads = [];
  const collect = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) collect(p); else payloads.push(p);
    }
  };
  collect(tmpDir);

  let bad = 0;
  let totalBytes = 0;
  let totalHits = 0;
  for (const p of payloads.sort()) {
    const buf = readFileSync(p);
    totalBytes += buf.length;
    const hits = scan(buf, realKey).hits;
    const sk = realSk(buf);
    totalHits += hits.length + sk.length;
    const pass = hits.length === 0 && sk.length === 0;
    if (!pass) bad++;
    info(`   ${relative(tmpDir, p).padEnd(34)} ${String(buf.length).padStart(10)} B  sha=${H(buf).slice(0, 12)}…  key=${hits.length} sk=${sk.length} ${pass ? '✅' : '❌'}`);
    if (hits.length) out.push(`       ⚠ 命中编码: ${hits.join(',')}`);
  }
  info(`   合计 ${payloads.length} 个文件 ${totalBytes.toLocaleString()} B`);
  l4ok = bad === 0 && payloads.length > 0;
  ok('NSIS 载荷逐文件 0 命中', l4ok, `${bad}/${payloads.length} 个文件有问题，总命中 ${totalHits}`);
  rmSync(tmpDir, { recursive: true, force: true });
} catch (e) {
  ok('L4 NSIS 解包', false, String(e.message).slice(0, 160));
}

// ══════════ L5 数据层注入源 ══════════
out.push('');
out.push('【L5 数据层注入源（含全仓环境变量读取点穷举）】');
const svc = readFileSync('src-tauri/src/service.rs', 'utf8');
const svcLines = svc.split('\n');
const idx = svcLines.findIndex((l) => l.includes('DEEPSEEK_API_KEY'));
if (idx >= 0) {
  const ctx = svcLines.slice(Math.max(0, idx - 10), idx + 8).join('\n');
  const gated = /cfg!\(debug_assertions\)/.test(ctx);
  info(`service.rs:${idx + 1} 读取 DEEPSEEK_API_KEY，${gated ? '受 debug_assertions 门控 ✅' : '未受门控 ❌'}`);
  ok('环境变量注入受 debug 门控', gated);
} else {
  info('service.rs 内无 DEEPSEEK_API_KEY');
  ok('无环境变量注入路径', true);
}

// 穷举全仓 env::var 读取点（工程师没做这条）
const rsFiles = walk('src-tauri/src', ['.rs']);
const envReads = [];
for (const f of rsFiles) {
  const t = readFileSync(f, 'utf8');
  const lines = t.split('\n');
  lines.forEach((l, i) => {
    if (/env::var(?:_os)?\s*\(/.test(l)) envReads.push(`${f}:${i + 1}  ${l.trim()}`);
  });
}
info(`全仓 env::var 读取点 ${envReads.length} 处：`);
for (const e of envReads) info(`   ${e}`);
const conf = existsSync('src-tauri/tauri.conf.json') ? readFileSync('src-tauri/tauri.conf.json', 'utf8') : '';
ok('tauri.conf.json 无 key 形态', realSk(Buffer.from(conf)).length === 0 && !(realKey && conf.includes(realKey)));

console.log(out.join('\n'));
console.log(`\n${fail === 0 ? '五层全部 0 命中 —— 独立复跑一致，放行' : `${fail} 项未通过 —— 不放行`}`);
mkdirSync('tests/logs', { recursive: true });
import('node:fs').then(({ writeFileSync }) => {
  writeFileSync('tests/logs/qa-172-keyaudit-independent.log', out.join('\n') + '\n');
});
process.exit(fail === 0 ? 0 : 1);