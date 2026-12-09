// errText 边界探针：找「声称的属性在实际输入下不成立」的形态
// 目的不是验证功能，是找 false-green —— 每条结论都要能说出「什么条件下它会给假绿」
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const bundle = path.join(here, '.err.bundle.mjs');
execFileSync(process.execPath, [
  path.join(root, 'node_modules', 'esbuild', 'bin', 'esbuild'),
  path.join(root, 'src', 'errors.ts'),
  '--bundle', '--format=esm', '--platform=node', `--outfile=${bundle}`,
], { stdio: 'pipe' });
const { errText } = await import(pathToFileURL(bundle).href);
fs.unlinkSync(bundle);

// mindmapError 从源码抽（与 verify-mindmap-error-180.mjs 同法）
const src = fs.readFileSync(path.join(root, 'src', 'views', 'MindMapWindow.tsx'), 'utf8');
const m = src.match(/function mindmapError\(e: unknown\): string \{[\s\S]*?\n\}/);
const body = m[0].replace(/\(e: unknown\): string/, '(e)');
const mindmapError = new Function('errText', `${body}; return mindmapError;`)(errText);

const rows = [];
function probe(name, fn) {
  let out;
  try { out = JSON.stringify(fn()); } catch (e) { out = `THREW ${e.message}`; }
  rows.push([name, out]);
}

// A. 环状对象：JSON.stringify 会 throw，走 catch → String(e)
const circ = { message: '' }; circ.self = circ;
probe('环状对象 + message 空串', () => errText(circ));
const circ2 = { message: 'x' }; circ2.self = circ2;
probe('环状对象 + message 非空', () => errText(circ2));

// B. BigInt：JSON.stringify 直接 throw
probe('对象含 BigInt + message 空串', () => errText({ message: '', n: 1n }));

// C. 空 message 全是空白的
probe('message 全空白', () => errText({ code: 'invalid', message: '   ' }));

// D. 无 code 且 message 为空串 → JSON
probe('无 code + message 空串', () => errText({ message: '' }));

// E. Object.create(null)
probe('无原型空对象', () => errText(Object.create(null)));
probe('无原型 + message', () => {
  const o = Object.create(null); o.message = '磁盘写满'; o.code = 'storage'; return errText(o);
});

// F. 非字符串 message（数字 / 对象）
probe('message 是数字', () => errText({ code: 'invalid', message: 123 }));
probe('message 是对象', () => errText({ code: 'invalid', message: { a: 1 } }));

// G. 数字 / 布尔 / symbol 顶层
probe('顶层数字 0', () => errText(0));
probe('顶层 false', () => errText(false));
probe('顶层 Symbol', () => errText(Symbol('s')));

// ---- mindmapError 边界 ----
probe('[mm] 环状对象', () => mindmapError(circ));
probe('[mm] message 只有前缀「输入无效：」', () => mindmapError({ code: 'invalid', message: '输入无效：' }));
probe('[mm] message 只有「（invalid）」', () => mindmapError({ message: '（invalid）' }));
probe('[mm] 无 code + 正文以（invalid）结尾', () => mindmapError({ message: 'x（invalid）' }));
probe('[mm] code=not_found + 正文以（invalid）结尾', () => mindmapError({ code: 'not_found', message: 'x（invalid）' }));
probe('[mm] message 全空白', () => mindmapError({ code: 'invalid', message: '  ' }));

const w = Math.max(...rows.map(([n]) => [...n].length));
for (const [n, v] of rows) console.log(`${n.padEnd(w, ' ')}  →  ${v}`);
