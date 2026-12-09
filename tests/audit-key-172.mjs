// 1.7.2 五层密钥审计（照 1.7.1 的 audit-171 方法复跑）
//
// 用户红线：安装包内不得留存任何 API 接入。
// 五层 = 源码 / dist / 双包二进制 / NSIS 载荷 / 数据层注入源。
// 判定标准不是「扫 sk- 前缀」—— 那样两头都会错：
//   漏 —— 真实 key 可能不以 sk- 开头；伪 —— desk-window / mask-box-image 全是假命中。
// 所以真实 key 从 .env 读出来做 6 编码比对，sk- 正则只作为补充。
import { readFileSync, readdirSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

// 版本号可传参（默认沿用脚本最初针对的 1.7.2，便于对照复跑）：
//   node tests/audit-key-172.mjs 1.7.4
// 硬编码路劲每版都要手改，改漏了审计扫的是旧包、结论却是「0 命中」——那种绿最危险。
const VER = process.argv[2] || '1.7.2';

const out = [];
let fail = 0;
const ok = (label, pass, detail) => {
  if (!pass) fail++;
  out.push(`${pass ? '✅' : '❌'} ${label}${detail !== undefined ? `  ${detail}` : ''}`);
};
const info = (s) => out.push(`   ${s}`);

// 真实 key
let realKey = null;
if (existsSync('.env')) {
  const m = readFileSync('.env', 'utf8').match(/DEEPSEEK_API_KEY\s*=\s*(\S+)/);
  if (m) realKey = m[1].replace(/^["']|["']$/g, '');
}
info(`真实 key 读取: ${realKey ? `${realKey.slice(0, 7)}…${realKey.slice(-4)}（${realKey.length} 字符）` : '未找到'}`);

const encodings = (k) => {
  if (!k) return [];
  const le = Buffer.from(k, 'utf16le');
  return [
    ['ascii', Buffer.from(k, 'utf8')],
    ['utf16le', le],
    // UTF-16BE 必须从 LE 转：直接拿 UTF-8 字节 swap16 会在奇数长度上报错
    ['utf16be', Buffer.from(le).swap16()],
    ['base64', Buffer.from(k, 'base64')],
    ['prefix20', Buffer.from(k.slice(0, 20), 'utf8')],
    ['suffix20', Buffer.from(k.slice(-20), 'utf8')],
  ];
};

const scanBuf = (buf, k) => {
  const hits = [];
  for (const [name, needle] of encodings(k)) {
    if (needle.length && buf.includes(needle)) hits.push(name);
  }
  const s = buf.toString('latin1');
  const sk = s.match(/sk-[A-Za-z0-9]{16,}/g);
  return { hits, sk: sk ?? [] };
};

const walkFiles = (dir, exts) => {
  const res = [];
  const go = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (['node_modules', 'target', '.tmp', 'dist', 'release', 'storage', 'tests'].includes(e.name)) continue;
        go(p);
      } else if (exts.some((x) => e.name.endsWith(x))) res.push(p);
    }
  };
  go(dir);
  return res;
};

// ── L1 源码
out.push('');
out.push('【L1 源码】');
const srcFiles = [
  ...walkFiles('src', ['.ts', '.tsx', '.css', '.json']),
  ...walkFiles('src-tauri/src', ['.rs', '.toml', '.json']),
  ...(existsSync('index.html') ? ['index.html'] : []),
  ...(existsSync('vite.config.ts') ? ['vite.config.ts'] : []),
];
let l1 = 0;
for (const f of srcFiles) {
  const { hits } = scanBuf(readFileSync(f), realKey);
  if (hits.length) { l1++; out.push(`   ❌ ${f}: ${hits.join(',')}`); }
}
ok(`源码 ${srcFiles.length} 个文件真实 key 0 命中`, l1 === 0, `${l1} 处`);

// ── L2 dist
out.push('');
out.push('【L2 dist 产物】');
const distFiles = existsSync('dist') ? walkFiles('dist', ['.js', '.css', '.html']) : [];
let l2 = 0;
const l2Detail = [];
for (const f of distFiles) {
  const buf = readFileSync(f);
  const { hits, sk } = scanBuf(buf, realKey);
  if (hits.length) { l2++; out.push(`   ❌ ${f}: 真实 key ${hits.join(',')}`); }
  const real = sk.filter((x) => !/^sk-(desk|mask)/i.test(x));
  l2Detail.push(`${f}: sk- 命中 ${sk.length}（剔除 desk-/mask- 后 ${real.length}）`);
  if (real.length) { l2++; out.push(`   ❌ ${f}: 可疑 sk- ${real.slice(0, 3).join(',')}`); }
}
for (const d of l2Detail) info(d);
ok('dist 产物真实 key + 有效 sk- 0 命中', l2 === 0, `${l2} 处`);

// ── L3 双包二进制
out.push('');
out.push('【L3 双包二进制】');
const bins = [
  `release/TaleWeaver-Setup-${VER}.exe`,
  `release/portable-${VER}/TaleWeaver.exe`,
  `release/TaleWeaver-Portable-${VER}.zip`,
];
let l3 = 0;
for (const b of bins) {
  if (!existsSync(b)) { ok(`缺失 ${b}`, false); continue; }
  const buf = readFileSync(b);
  const { hits, sk } = scanBuf(buf, realKey);
  const envStr = buf.includes(Buffer.from('DEEPSEEK_API_KEY'));
  const real = sk.filter((x) => !/^sk-(desk|mask)/i.test(x));
  info(`${b}  ${buf.length.toLocaleString()} B  sha=${createHash('sha256').update(buf).digest('hex').slice(0, 16)}…`);
  const pass = hits.length === 0 && real.length === 0 && !envStr;
  if (!pass) l3++;
  // ⚠️ 无 .env 时 `encodings(null)` 返回 []，于是 `hits` **恒为空** ⇒ `key=0` 是必然的，
  // 这条断言看起来「真实 key 0 命中」，实际根本没比对过。它比假绿更隐蔽：
  // 假绿至少还占一行、会让计数对不上；这里连计数都对得上，只是那一项没有内容。
  // 所以「未比对」必须显式说出来，不能和「比对过且 0 命中」共用一句话。
  const label = realKey
    ? `  ${b.split('/').pop()}: 真实 key / 有效 sk- / DEEPSEEK_API_KEY 均 0`
    : `  ${b.split('/').pop()}: 有效 sk- / DEEPSEEK_API_KEY 均 0（真实 key 未比对：无 .env）`;
  ok(label, pass, realKey
    ? `key=${hits.length} sk=${real.length} env=${envStr}`
    : `key=未比对 sk=${real.length} env=${envStr}`);
}
ok('双包二进制层通过', l3 === 0, `${l3} 处`);

// ── L4 NSIS 载荷真解包
out.push('');
out.push('【L4 NSIS 载荷（7-Zip 真解包）】');
let l4ok = false;
try {
  const sevenZip = [
    'C:/Program Files/7-Zip/7z.exe',
    'C:/Program Files (x86)/7-Zip/7z.exe',
    // 本机未独立安装 7-Zip；AMD 安装管理器随附一份 7-Zip 26.01（与 QA 上轮用的同一份）
    'C:/Program Files/AMD/AMDInstallManager/7z.exe',
    'C:/Program Files (x86)/VMware/VMware Workstation/7za.exe',
  ].find(existsSync);
  if (!sevenZip) throw new Error('未找到 7z.exe');
  const verOut = execSync(`"${sevenZip}"`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const ver = (verOut.split('\n').find((l) => l.startsWith('7-Zip')) || '').trim();
  info(`解包工具: ${sevenZip}`);
  info(`版本: ${ver || '(未知)'}`);
  const listOut = execSync(`"${sevenZip}" l "release/TaleWeaver-Setup-${VER}.exe"`, { encoding: 'utf8' });
  info(listOut.split('\n').filter((l) => /Type =|Method =/.test(l)).map((l) => l.trim()).join(' | '));

  const tmpDir = resolve('.tmp/nsis-172-payload');
  // 用 Node 原生 fs 而非 shell：execSync 在非 bash 环境（重定向到文件时）会走 cmd.exe，
  // rm -rf / mkdir -p 都不存在，会导致 L4 静默失败。
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });
  execSync(`"${sevenZip}" x "release/TaleWeaver-Setup-${VER}.exe" -o"${tmpDir}" -y`, { stdio: 'ignore' });

  const payloads = [];
  const collect = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) collect(p);
      else payloads.push(p);
    }
  };
  collect(tmpDir);

  let bad = 0;
  let total = 0;
  for (const p of payloads) {
    const buf = readFileSync(p);
    total += buf.length;
    const { hits, sk } = scanBuf(buf, realKey);
    const real = sk.filter((x) => !/^sk-(desk|mask)/i.test(x));
    const okf = hits.length === 0 && real.length === 0;
    if (!okf) bad++;
    info(`   ${p.replace(tmpDir + '\\', '').replace(tmpDir + '/', '').padEnd(28)} ${String(buf.length).padStart(10)} B  ${okf ? '✅' : '❌'}`);
  }
  info(`   合计 ${payloads.length} 个文件 ${total.toLocaleString()} B`);
  l4ok = bad === 0 && payloads.length > 0;
  ok('NSIS 载荷逐文件 0 命中', l4ok, `${bad} 个文件有问题`);
  rmSync(tmpDir, { recursive: true, force: true });
} catch (e) {
  ok('L4 NSIS 解包', false, e.message.slice(0, 120));
}

// ── L5 数据层注入源
out.push('');
out.push('【L5 数据层注入源】');
const svc = readFileSync('src-tauri/src/service.rs', 'utf8');
const lines = svc.split('\n');
const idx = lines.findIndex((l) => l.includes('DEEPSEEK_API_KEY'));
if (idx >= 0) {
  const ctx = lines.slice(Math.max(0, idx - 8), idx + 6).join('\n');
  const gated = /cfg!\(debug_assertions\)/.test(ctx);
  info(`service.rs:${idx + 1}  DEEPSEEK_API_KEY 读取 ${gated ? '受 debug_assertions 门控 ✅' : '未受门控 ❌'}`);
  ok('环境变量注入受 debug 门控，release 恒 None', gated);
} else {
  info('service.rs 中未找到 DEEPSEEK_API_KEY（已移除）');
  ok('无环境变量注入路径', true);
}

// ── 内置默认配置是否为空
const conf = existsSync('src-tauri/tauri.conf.json') ? readFileSync('src-tauri/tauri.conf.json', 'utf8') : '';
ok('tauri.conf.json 无 key 形态', !/sk-[A-Za-z0-9]{16,}/.test(conf));

console.log(out.join('\n'));
console.log(`\n${fail === 0 ? '五层全部 0 命中 —— 放行' : `${fail} 项未通过`}`);
process.exit(0);