// 静态一致性核验（#22 审计用）：theme.ts 的色板预览 / 网格兜底表
// 必须与 styles.css 各 :root[data-theme=…] 块的字面值逐条相等。
//
// 为什么要有这一条：#14 铁律是「色槽逐套手调、禁算法推导」，
// 而 theme.ts 的 swatch 是**写死的副本**（选择器要展示那一套的颜色，
// 不能读当前生效主题）。副本一旦与 CSS 漂移，选择器预览就会骗人。
//
// 用法：node tests/check-theme-consistency.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { projectRoot } from './qa-160-lib.mjs';

const css = readFileSync(resolve(projectRoot, 'src/styles.css'), 'utf8');
const ts = readFileSync(resolve(projectRoot, 'src/theme.ts'), 'utf8');

/** 从 CSS 里抽每个主题块的关键槽（default 命中裸 :root） */
function cssBlocks() {
  const out = {};
  const re = /:root(?:\[data-theme="([a-z-]+)"\])?\s*\{([\s\S]*?)\n\}/g;
  let m;
  while ((m = re.exec(css))) {
    const id = m[1] ?? 'default';
    if (out[id]) continue; // 同名块只取第一处（后面的多是补充覆盖）
    const body = m[2];
    const get = (name) => {
      const r = new RegExp(`--${name}:\\s*([^;]+);`).exec(body);
      return r ? r[1].trim() : null;
    };
    out[id] = {
      paper: get('bg-editor'),
      card: get('bg-card'),
      text: get('text-primary'),
      accent: get('accent'),
      grid: get('grid-default'),
    };
  }
  return out;
}

/** 从 theme.ts 抽 THEMES 里的 swatch */
function tsSwatches() {
  const out = {};
  const re = /id:\s*"([a-z-]+)",\s*name:[\s\S]*?swatch:\s*\{([^}]+)\}/g;
  let m;
  while ((m = re.exec(ts))) {
    const o = {};
    for (const part of m[2].split(',')) {
      const [k, v] = part.split(':').map((s) => s.trim());
      if (k && v) o[k] = v.replace(/"/g, '');
    }
    out[m[1]] = o;
  }
  return out;
}

/** 从 theme.ts 抽 GRID_DEFAULT_COLOR 兜底表 */
function tsGrid() {
  const out = {};
  const block = /GRID_DEFAULT_COLOR[^{]*\{([\s\S]*?)\n\};/.exec(ts);
  assert.ok(block, '未找到 GRID_DEFAULT_COLOR');
  for (const line of block[1].split('\n')) {
    const m = /"?([a-z-]+)"?:\s*"(#[0-9A-Fa-f]{6})"/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** 从 theme.ts 抽 THEMES 的 id 与 mode（浅 6 / 深 4） */
function tsMeta() {
  const out = {};
  const re = /id:\s*"([a-z-]+)",\s*name:\s*"([^"]+)",\s*desc:\s*"([^"]+)",\s*mode:\s*"(light|dark)"/g;
  let m;
  while ((m = re.exec(ts))) out[m[1]] = { name: m[2], desc: m[3], mode: m[4] };
  return out;
}

/** 从 theme.ts 抽每套主题声明的纸面装饰层（deco: "fiber" 之类，缺省 = 无装饰） */
function tsDeco() {
  const out = {};
  const re = /id:\s*"([a-z-]+)",\s*name:[\s\S]*?swatch:\s*\{[^}]+\},?(\s*deco:\s*"([a-z]+)",)?/g;
  let m;
  while ((m = re.exec(ts))) out[m[1]] = m[3] ?? null;
  return out;
}

/** 从 CSS 主题块里抽装饰层变量（缺省 = 该层没图案） */
function cssDeco(id) {
  // 用字面量定位块首（避免在 RegExp 构造里转义 [] 和 {}），再截到块尾
  const head = id === 'default' ? ':root {' : `:root[data-theme="${id}"] {`;
  const start = css.indexOf(head);
  if (start < 0) return null;
  const rest = css.slice(start);
  const end = rest.indexOf('\n}');
  if (end < 0) return null;
  const body = rest.slice(0, end);
  const pick = (name) => {
    const r = new RegExp(`--${name}:\\s*([^;]+);`).exec(body);
    if (!r) return null;
    const v = r[1].trim();
    // :root 里的默认值是字面量 none（"这一层没有图案"），不能当成织了图案
    return v === 'none' ? null : v;
  };
  return {
    paper: pick('deco-paper-image'),
    column: pick('deco-column-image'),
    size: pick('deco-paper-size'),
    repeat: pick('deco-paper-repeat'),
    attach: pick('deco-paper-attach'),
  };
}

const blocks = cssBlocks();
const swatches = tsSwatches();
const grid = tsGrid();
const meta = tsMeta();

const ids = Object.keys(swatches);
assert.equal(ids.length, 10, `应有 10 套主题，实得 ${ids.length}：${ids.join(',')}`);
assert.equal(Object.keys(meta).length, 10, 'THEMES 元信息应 10 条');

const problems = [];
for (const id of ids) {
  const b = blocks[id];
  if (!b) { problems.push(`${id}：styles.css 缺少对应主题块`); continue; }
  for (const k of ['paper', 'card', 'text', 'accent']) {
    const a = (b[k] ?? '').toLowerCase();
    const e = (swatches[id][k] ?? '').toLowerCase();
    if (a !== e) problems.push(`${id}.${k}：CSS=${b[k]} / theme.ts swatch=${swatches[id][k]}`);
  }
  const cg = (b.grid ?? '').toLowerCase();
  const tg = (grid[id] ?? '').toLowerCase();
  if (cg !== tg) problems.push(`${id}.grid：CSS --grid-default=${b.grid} / GRID_DEFAULT_COLOR=${grid[id]}`);
  if (!meta[id]) problems.push(`${id}：缺 name/desc/mode 元信息`);
}

// 浅深分布：5 浅 5 深（default + 4 套浅；graphite/black-crystal/deep-night/candle-night/frost-dawn 深）
const lights = ids.filter((id) => meta[id]?.mode === 'light');
const darks = ids.filter((id) => meta[id]?.mode === 'dark');
assert.equal(lights.length, 5, `浅色应 5 套，实得 ${lights.join(',')}`);
assert.equal(darks.length, 5, `深色应 5 套，实得 ${darks.join(',')}`);
assert.deepEqual(darks, ['graphite', 'black-crystal', 'deep-night', 'candle-night', 'frost-dawn'], '深色五套 id 不符');
// 原深色块必须已删除（旧数据由 theme.ts 迁 deep-night）
assert.ok(!/^\s*:root\[data-theme="dark"\]/m.test(css), 'styles.css 仍残留 [data-theme="dark"] 块');

// ===== 1.8.0 纸面装饰层契约 =====
// theme.ts 声明了 deco，styles.css 就必须真有对应图层的变量；没声明的主题也不能偷织图案。
// 为什么必须查：这两边是分开手写的（一个是要展示的元信息，一个是真要画的渐变），
// 只对一边就等于「设置页说有帘纹，实际纸面什么也没有」——用户看不出是配置错。
const EXPECT_DECO = {
  'xuan-paper': { kind: 'fiber', layer: 'paper' },
  'celadon': { kind: 'crackle', layer: 'paper' },
  'warm-note': { kind: 'ruled', layer: 'column' },
  'graphite': { kind: 'dots', layer: 'paper' },
  'black-crystal': { kind: 'scan', layer: 'paper' },
  'candle-night': { kind: 'glow', layer: 'paper' },
  'frost-dawn': { kind: 'aurora', layer: 'paper' },
};
const decoOf = tsDeco();
for (const id of ids) {
  const declared = decoOf[id] ?? null;
  const want = EXPECT_DECO[id] ?? null;
  assert.equal(declared, want?.kind ?? null, `${id}：theme.ts 的 deco 应为 ${want?.kind ?? '（无）'}，实得 ${declared}`);
  const d = cssDeco(id);
  assert.ok(d, `${id}：styles.css 缺少主题块`);
  if (!want) {
    if (d.paper || d.column) problems.push(`${id}：没声明 deco，但 CSS 里织了图案（关掉开关也去不掉）`);
    continue;
  }
  const own = want.layer === 'paper' ? d.paper : d.column;
  const other = want.layer === 'paper' ? d.column : d.paper;
  if (!own) problems.push(`${id}：声明了 ${want.kind}，但 CSS 缺 --deco-${want.layer}-image`);
  if (own && !/rgba\(/.test(own)) problems.push(`${id}：装饰层用了不透明色，会盖过正文（必须 rgba 半透明）`);
  if (other) problems.push(`${id}：不该有第二层装饰（纸面层 / 正文栏层只能选一个）`);
}

if (problems.length) {
  console.error('主题色值漂移：\n  ' + problems.join('\n  '));
  process.exitCode = 1;
} else {
  console.log(
    `主题一致性核验通过：10 套 × 4 槽 swatch + 10 条网格兜底色，与 styles.css 逐条相等；浅 5 / 深 5；旧 dark 块已删除；` +
      `纸面装饰 7 套（宣纸帘纹 / 青瓷冰裂 / 暖笺横线 / 石墨网格点 / 终端扫描线 / 烛夜暖光 / 极夜极光带）声明与 CSS 图层一致，其余 3 套纯净`,
  );
}