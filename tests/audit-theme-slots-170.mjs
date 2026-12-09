// 审计 A1：十套主题块槽位齐全性 + 旧变量/硬编码残留扫描（1.7.0 #22 审计用）
// 判据：每套 :root[data-theme=…] 与 default(:root) 的槽名集合必须一致（default 是全量基座）。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { projectRoot } from './qa-160-lib.mjs';

const css = readFileSync(resolve(projectRoot, 'src/styles.css'), 'utf8');
const lines = css.split('\n');

/** 抽每个主题块的槽名 → 值 */
function blocks() {
  const out = [];
  const re = /^(:root(?:\[data-theme="([a-z-]+)"\])?)\s*\{$/gm;
  let m;
  while ((m = re.exec(css))) {
    const id = m[2] ?? 'default';
    const startLine = css.slice(0, m.index).split('\n').length;
    // 找配对的 }
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
      i++;
    }
    const body = css.slice(m.index + m[0].length, i - 1);
    const slots = {};
    for (const sm of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) slots[sm[1]] = sm[2].trim();
    out.push({ id, startLine, slots, body });
  }
  return out;
}

const bs = blocks();
const base = bs.find(b => b.id === 'default');
const baseNames = Object.keys(base.slots);
console.log(`default(:root) 槽位数：${baseNames.length}（第 ${base.startLine} 行起）`);
console.log(`主题块数：${bs.length} → ${bs.map(b => b.id).join(', ')}`);

let problems = 0;
for (const b of bs) {
  if (b.id === 'default') continue;
  const names = Object.keys(b.slots);
  const missing = baseNames.filter(n => !(n in b.slots));
  const extra = names.filter(n => !baseNames.includes(n));
  const empty = names.filter(n => b.slots[n] === '');
  if (missing.length || extra.length || empty.length) {
    problems++;
    console.log(`\n[${b.id}] 行 ${b.startLine} 槽位 ${names.length}`);
    if (missing.length) console.log(`  缺 ${missing.length}：${missing.join(', ')}`);
    if (extra.length) console.log(`  多 ${extra.length}：${extra.join(', ')}`);
    if (empty.length) console.log(`  空值 ${empty.length}：${empty.join(', ')}`);
  } else {
    console.log(`[${b.id}] 行 ${b.startLine} 槽位 ${names.length} —— 齐全`);
  }
}

// 旧变量名残留（不在任何主题块里定义，但仍被 var() 引用）
console.log('\n=== var() 引用但无定义的变量 ===');
const defined = new Set(baseNames);
for (const b of bs) for (const n of Object.keys(b.slots)) defined.add(n);
// 补：非 :root 块里也可能定义（如 .dark 局部变量），全量扫一遍
for (const m2 of css.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)) defined.add(m2[1]);
const used = new Set();
for (const m3 of css.matchAll(/var\((--[a-z0-9-]+)/g)) used.add(m3[1]);
const undef = [...used].filter(n => !defined.has(n)).sort();
console.log(undef.length ? undef.join('\n') : '（无）');

// 硬编码 hex 在组件/样式里的分布（排除主题块行段）
console.log('\n=== 主题块之外的硬编码 hex 数量 ===');
const themeRanges = bs.map(b => ({ s: b.startLine, e: b.startLine + b.body.split('\n').length }));
const hexHits = [];
lines.forEach((l, idx) => {
  const ln = idx + 1;
  if (themeRanges.some(r => ln >= r.s && ln <= r.e)) return;
  for (const h of l.matchAll(/#[0-9A-Fa-f]{3,8}\b/g)) hexHits.push({ ln, hex: h[0], text: l.trim().slice(0, 90) });
});
const byHex = {};
for (const h of hexHits) byHex[h.hex] = (byHex[h.hex] ?? 0) + 1;
console.log(`共 ${hexHits.length} 处，${Object.keys(byHex).length} 种色值`);
const top = Object.entries(byHex).sort((a, b) => b[1] - a[1]).slice(0, 25);
for (const [hex, n] of top) {
  const sample = hexHits.filter(h => h.hex === hex).slice(0, 2).map(h => `:${h.ln}`).join(' ');
  console.log(`  ${hex} ×${n}  ${sample}`);
}

if (problems) process.exitCode = 1;