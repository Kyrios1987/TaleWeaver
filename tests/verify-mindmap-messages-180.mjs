// 把「后端文案常量」渲染成「用户真正读到的那一行」，并做结构自检。
//
// 为什么需要这个工具：`Error::Invalid` 的 thiserror 模板是 `"输入无效：{0}"`，
// 前端 `errText` 又追加 `（invalid）`。所以用户看到的 = 前缀 + 常量 + 括号码，
// 三段拼起来才成立。只看常量判断文案好坏会漏掉「前缀 + 完整句子」打架这类问题
// （2026-12-10 踩过：`输入无效：无法解析该文件…` 语义重复，而且逼出双括号）。
//
// 关键约束：**常量从源码里读，不在这里硬编码**。硬编码等于抄一遍，改源码后这张表
// 就撒谎了 —— 而这张表存在的唯一理由就是「不许撒谎」。
//
// 用法：
//   node tests/verify-mindmap-messages-180.mjs          # 打印渲染表
//   node tests/verify-mindmap-messages-180.mjs --check  # 额外跑结构自检，不合格退出码 1
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

// ---- 1) 用真实 errText 渲染（esbuild 打包 src/errors.ts，与 errors.test.mjs 同法）----
const bundle = path.join(here, '.messages.bundle.mjs');
execFileSync(process.execPath, [
  path.join(root, 'node_modules', 'esbuild', 'bin', 'esbuild'),
  path.join(root, 'src', 'errors.ts'),
  '--bundle', '--format=esm', '--platform=node',
  `--outfile=${bundle}`,
], { stdio: 'pipe' });
const { errText } = await import(pathToFileURL(bundle).href);
fs.unlinkSync(bundle);

// ---- 2) 从 store.rs 读 thiserror 模板，不硬编码 ----
const storeSrc = fs.readFileSync(path.join(root, 'src-tauri', 'src', 'store.rs'), 'utf8');
// 捕获整条模板（含 {0} 占位符本身）。只捕获占位符前面的部分的话，
// 下面的 replace('{0}', …) 会找不到目标，渲染出一行空文案 —— 首版就这么错了一次。
const invalidTemplate = storeSrc.match(/#\[error\("([^"]*\{0\}[^"]*)"\)\]\s*\n\s*Invalid\(/)[1];
const missingTemplate = storeSrc.match(/#\[error\("([^"]*\{0\}[^"]*)"\)\]\s*\n\s*Missing\(/)[1];
// 错误码映射也从 service.rs 读，保持一致
const serviceSrc = fs.readFileSync(path.join(root, 'src-tauri', 'src', 'service.rs'), 'utf8');
const codeOf = (variant) => serviceSrc.match(new RegExp(`Error::${variant}\\(_\\) => "([^"]+)"`))[1];

// ---- 3) 从 mindmap.rs 读五条常量（含注释里的用途，供人看懂这条在哪儿冒出来） ----
const mindmapSrc = fs.readFileSync(path.join(root, 'src-tauri', 'src', 'mindmap.rs'), 'utf8');
const consts = [...mindmapSrc.matchAll(/^const (\w+): &str = "((?:[^"\\]|\\.)*)";$/gm)]
  .map(([, name, text]) => ({ name, text }));

const render = (text, template, code) => errText({ code, message: template.replace('{0}', text) });

// 项目里已有的另一种渲染方式：剥掉外壳，只留业务文案。
// 先例在 `Writer.tsx` 的定稿分支（50 版上限那句，PRD 02 §8 与 06 §5.3 逐字规定），
// 注释写着「规格要求逐字显示」—— 说明「前缀与逐字文案打架」这件事项目里早就遇到过，
// 当时的解法就是剥壳，不是改文案。这里照抄同一条正则，用来对比两种渲染的读感。
const stripShell = (shown) => shown.replace(/^输入无效：/, '').replace(/（invalid）$/, '');

const rows = consts.map(({ name, text }) => {
  const code = codeOf('Invalid');
  return { name, raw: text, shown: render(text, invalidTemplate, code), code };
});

// 同一条链路上还会冒出来、但不走这五条的两个错误（漏了它们这张表就不完整）
const extras = [
  { name: 'service::file_path', raw: '请选择文件', shown: render('请选择文件', invalidTemplate, codeOf('Invalid')) },
  { name: 'parse_file（文件不存在）', raw: '要导入的脑图文件', shown: render('要导入的脑图文件', missingTemplate, codeOf('Missing')) },
];

// T03 `apply_structure` 的报错（架构 §11.4 已定稿，尚未落盘）。
// 列在这里是因为它们**和脑图这条撞的是同一堵墙**：全是 `Error::Invalid`，
// 落盘后用户会看到「输入无效：玩法无效（invalid）」这种话。
// 在落盘前定掉，比落盘后改便宜 —— 这是 lead 的原话。
const t03 = [
  { name: 'apply_structure / 缺 rebuild.text', raw: '请先选择正文如何处理' },
  { name: 'apply_structure / mode 非法', raw: '玩法无效' },
  { name: 'check_title / 超 100 字', raw: '名称最多 100 个字符' },
  { name: 'check_title / 空标题', raw: '请输入名称' },
  { name: 'service 路由 / body 解析失败', raw: '结构写入内容无效' },
].map((row) => ({ ...row, shown: render(row.raw, invalidTemplate, codeOf('Invalid')) }));

// ---- 4) 打印 ----
const pad = (text, width) => text + ' '.repeat(Math.max(0, width - [...text].reduce((n, c) => n + (c.codePointAt(0) > 0x2e80 ? 2 : 1), 0)));

console.log(`thiserror 模板：Invalid = ${JSON.stringify(invalidTemplate)}　Missing = ${JSON.stringify(missingTemplate)}`);
console.log(`用户看到 = 模板替换后的 message + errText 追加的 「（code）」\n`);

console.log('| 常量 | 后缀文案（模板前的原文） | 用户实际读到的那一行 | 字数 |');
console.log('|---|---|---|---|');
for (const row of [...rows, ...extras]) {
  const len = [...row.shown].length;
  console.log(`| \`${row.name}\` | ${row.raw} | **${row.shown}** | ${len} |`);
}

console.log('\nT03 `apply_structure`（§11.4 定稿，落盘后就是这个样子）：\n');
console.log('| 位置 | 后缀文案 | 用户实际读到的那一行 |');
console.log('|---|---|---|');
for (const row of t03) {
  console.log(`| \`${row.name}\` | ${row.raw} | **${row.shown}** |`);
}

// PRD 逐字规定的那两条，在三种渲染方式下分别长什么样。
// 这是决策依据：无论选哪种，PRD 的逐字要求都不能破。
console.log('\nPRD 有逐字规定的两条，三种渲染方式对比：\n');
console.log('| 方式 | `INVALID`（PRD 7.1.1 逐字） | `最多保留 50 个历史版本…`（PRD 02 §8 逐字） |');
console.log('|---|---|---|');
const fifty = '最多保留 50 个历史版本，请先删除已不再需要的历史版本。';
const fiftyShown = render(fifty, invalidTemplate, codeOf('Invalid'));
const invalidRow = rows.find((row) => row.name === 'INVALID');
console.log(`| 现状（errText） | ${invalidRow.shown} | ${fiftyShown} |`);
console.log(`| 剥壳（照 Writer.tsx 先例） | **${stripShell(invalidRow.shown)}** | **${stripShell(fiftyShown)}** |`);
console.log(`| 后缀原文（无壳） | **${invalidRow.raw}** | **${fifty}** |`);

// ---- 5) 结构自检：这条规则不依赖具体措辞，改文案也不会失效 ----
// 规则：前缀已经把「无效」说完了，后缀再出现「无效 / 无法」就是语义重复。
// 反面参照：`这个文件是空文件`、`脑图文件超过 64 MB 上限` 都是完整句，但读得通，
// 因为它们说的是「什么情况」，没重复「无效」这个判断本身。
const problems = [];
for (const row of [...rows, ...t03]) {
  if (/无效|无法/.test(row.raw)) {
    problems.push(`${row.name}：后缀重复了「无效/无法」→ ${row.shown}`);
  }
  // 双括号：常量自带（）时，errText 追加的错误码会形成「（…）（invalid）」
  if (/（[^）]*）/.test(row.raw)) {
    problems.push(`${row.name}：常量自带全角括号，拼接后会出现双括号 → ${row.shown}`);
  }
}

if (process.argv.includes('--check')) {
  if (problems.length) {
    console.log('\n**结构自检未通过：**');
    for (const line of problems) console.log(`- ${line}`);
    process.exit(1);
  }
  console.log('\n结构自检通过：无「无效/无法」重复、无双括号。');
} else if (problems.length) {
  console.log('\n（提示：结构自检发现问题，加 --check 可让 CI 拦住）');
  for (const line of problems) console.log(`- ${line}`);
}