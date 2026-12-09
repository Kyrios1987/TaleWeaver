// 审计 B1 发现项定责：`.mode-btn.active` 用 --accent 作前景压在 --accent-soft 上，
// default 主题实测对比度 3.07（WCAG AA 正文需 4.5 / 大字号需 3.0）。
//
// 单看 1.7.0 只能说明「现在不好」，无法判断是 1.7.0 引入的回归还是历史遗留。
// 按 lead 2026-12-09 的方法：**同一元素在 1.6.0 正式包与 1.7.0 构建上各测一次**。
//   1.6.0 = release/portable-1.6.0/TaleWeaver.exe（只有 light/dark 两套）
//   1.7.0 = src-tauri/target/release/TaleWeaver.exe（十套）
//
// 判据：
//   · 1.6.0 也 ≈3.07 → 历史遗留（1.6.0 的 --accent/--bg-active 就是这对值），本次不阻断
//   · 1.6.0 明显更好 → 1.7.0 回归，须派修
//
// 用法：node tests/diag-mode-btn-contrast-170.mjs
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject, clickRail,
  artifactsDir, sleep, buildExe, defaultExe, until,
} from './qa-160-lib.mjs';

const lum = rgb => {
  const a = rgb.map(v => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
  return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
};
const ratio = (f, b) => {
  const L1 = lum(f), L2 = lum(b);
  return Math.round(((Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05)) * 100) / 100;
};
const parse = s => {
  const m = /rgba?\(([^)]+)\)/.exec(s || '');
  if (!m) return null;
  const p = m[1].split(',').map(v => parseFloat(v.trim()));
  return p.length >= 3 ? p.slice(0, 3) : null;
};

/** 在指定 exe 上打开起名助手，读 .mode-btn.active 的前景/背景并算对比度 */
const probe = async (exe, label, forceDark = false) => {
  const inst = await launchApp({ exe, tag: `modebtn-${label}` });
  let conn;
  const out = { exe, label, found: false };
  try {
    conn = await mainConn(inst);
    await readyBookshelf(conn);
    await seedProject(conn, `对比度${label}`, ['正文一段。']);
    if (forceDark) {
      // 1.6.0 只有 light/dark 两套，靠 localStorage 的 mode 字段切换（1.7.0 已迁 themeId）
      await conn.evaluate(`(() => {
        const KEY = 'tw.appearance';
        let raw = {};
        try { raw = JSON.parse(localStorage.getItem(KEY) ?? '{}'); } catch {}
        raw.mode = 'dark';
        localStorage.setItem(KEY, JSON.stringify(raw));
        return true;
      })()`);
      await conn.send('Page.reload');
      await until(() => conn.evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.onboarding, .bookshelf'))`), '重载后未就绪');
    }
    await openProject(conn, `对比度${label}`);
    await sleep(500);
    const opened = await clickRail(conn, '起名助手');
    if (!opened) {
      // 1.6.0 可能没有起名助手入口，退到 AI 助手（同样有 .mode-btn？需实测）
      out.note = '图标栏无「起名助手」';
      const alt = await clickRail(conn, 'AI 助手');
      out.note += `；AI 助手入口=${alt}`;
    }
    await sleep(600);
    const got = await conn.evaluate(`(() => {
      const btns = [...document.querySelectorAll('.mode-btn')].filter(b => b.getClientRects().length);
      if (!btns.length) return { count: 0 };
      const act = btns.find(b => b.classList.contains('active')) ?? btns[0];
      const cs = getComputedStyle(act);
      // 背景可能是半透明，向上叠加到不透明底
      const stack = [];
      let el = act;
      while (el) {
        const bg = getComputedStyle(el).backgroundColor;
        if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') stack.push(bg);
        el = el.parentElement;
      }
      const flat = (list) => {
        let acc = null;
        for (let i = list.length - 1; i >= 0; i--) {
          const p = list[i];
          const m = /rgba?\\(([^)]+)\\)/.exec(p);
          if (!m) continue;
          const v = m[1].split(',').map(x => parseFloat(x.trim()));
          const a = v.length > 3 ? v[3] : 1;
          if (!acc) acc = [v[0], v[1], v[2]];
          else acc = acc.map((c, k) => Math.round(v[k] * a + c * (1 - a)));
        }
        return acc;
      };
      return {
        count: btns.length,
        labels: btns.map(b => (b.textContent || '').trim()),
        activeLabel: (act.textContent || '').trim(),
        color: cs.color,
        bgRaw: cs.backgroundColor,
        stack,
        bgFlat: flat(stack),
        accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
        accentText: getComputedStyle(document.documentElement).getPropertyValue('--accent-text').trim(),
        theme: document.documentElement.dataset.theme ?? '(none)',
      };
    })()`);
    if (!got.count) { out.found = false; out.raw = got; }
    else {
      out.found = true;
      out.raw = got;
      const fg = parse(got.color);
      const bg = got.bgFlat;
      out.contrast = fg && bg ? ratio(fg, bg) : null;
      out.contrastIfAccentText = (() => {
        const at = /^#[0-9a-f]{6}$/i.test(got.accentText) ? got.accentText : null;
        if (!at || !bg) return null;
        const n = parseInt(at.slice(1), 16);
        return ratio([(n >> 16) & 255, (n >> 8) & 255, n & 255], bg);
      })();
    }
    return out;
  } catch (e) {
    out.error = e.message;
    return out;
  } finally {
    try { conn?.ws.close(); } catch {}
    inst.app.kill();
    await sleep(600);
  }
};

const results = [];
results.push(await probe(defaultExe, '1.6.0-light'));
results.push(await probe(defaultExe, '1.6.0-dark', true));
results.push(await probe(buildExe, '1.7.0-default'));

console.log('\n===== .mode-btn.active 对比度双版本对照 =====');
for (const r of results) {
  console.log(`\n[${r.label}] ${r.raw?.theme ?? ''}`);
  if (r.error) { console.log('  错误:', r.error); continue; }
  if (!r.found) { console.log('  未找到 .mode-btn：', JSON.stringify(r.raw)); continue; }
  console.log('  按钮:', JSON.stringify(r.raw.labels), '选中:', r.raw.activeLabel);
  console.log('  color =', r.raw.color, ' bg =', r.raw.bgRaw, ' 扁平后 =', JSON.stringify(r.raw.bgFlat));
  console.log('  --accent =', r.raw.accent, ' --accent-text =', r.raw.accentText);
  console.log('  对比度 =', r.contrast, r.contrast !== null && r.contrast < 4.5 ? '(低于 AA 4.5)' : '');
  console.log('  若改用 --accent-text =', r.contrastIfAccentText);
}

writeFileSync(join(artifactsDir, 'diag-mode-btn-contrast-170.json'), JSON.stringify(results, null, 2));
console.log('\n已写 tests/artifacts/diag-mode-btn-contrast-170.json');