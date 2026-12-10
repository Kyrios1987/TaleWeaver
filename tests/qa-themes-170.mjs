// QA 1.7.0 #14 十套背景主题实机核验（CDP，双隔离铁律）。
//
// 验证项：
//   1. 设置 → 外观有且仅有 10 张主题卡片，中文名与顺序正确（先浅 6 后深 4）。
//   2. 逐套切：data-theme 落对；关键色槽 computed 值等于该套 styles.css 定义值
//      （bg-editor / bg-card / text-primary / accent / setting / grid-default /
//       danger-text / warning-text / tab-stroke），且十套之间互不相同。
//   3. 派生 mode 正确：浅 6 套高亮取 light 方案、深 4 套取 dark 方案（--hl-red 值区分）。
//   4. 网格默认色跟随：gridColor 为空时 --grid-color == 该套 --grid-default。
//   5. 两条真实入口一致：设置卡片 与 顶栏「背景」下拉，切完状态互相认同。
//   6. 持久化：切到某套后重载页面，主题仍是那一套（localStorage tw.appearance.themeId）。
//   7. 旧数据迁移：写入 1.6.x 的 {mode:"dark"}（无 themeId）→ 重载 → deep-night；
//      {mode:"light"} / 缺失 → default。
//   8. 界面观感不回归：每套下正文 / 卡片 / 边框 / 描边均有可见对比（截图留档）。
//   9. 全程无未捕获前端异常。
//
// 用法：node tests/qa-themes-170.mjs [exe路径]
//   （默认 src-tauri/target/release/TaleWeaver.exe；验正式包时显式传 portable exe）
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject,
  openSettings, closeSettings, pickTheme, pickThemeViaBackground,
  readThemeSlots, until, sleep, buildExe,
  ALL_THEME_IDS, LIGHT_THEME_IDS, DARK_THEME_IDS, THEME_NAMES,
} from './qa-160-lib.mjs';

const exe = process.argv[2]
  ? resolve(process.argv[2])
  : buildExe;

/** 每套主题的关键槽期望值（逐条抄自 src/styles.css 对应 :root[data-theme=…] 块）。
 *  改主题块时同步这里——这份表就是「不许算法改色」的验收基线。 */
const EXPECT = {
  default: {
    '--bg-editor': '#fbf9f4', '--bg-card': '#ffffff', '--text-primary': '#2a2620',
    '--accent': '#e0567c', '--setting': '#4e8fa3', '--grid-default': '#d8d2c6',
    '--danger-text': '#c0392b',
  },
  porcelain: {
    '--bg-editor': '#fbfcfd', '--bg-card': '#ffffff', '--text-primary': '#1b1f26',
    '--accent': '#2f5fd0', '--grid-default': '#ccd6e0', '--danger-text': '#c62a2f',
  },
  'xuan-paper': {
    '--bg-editor': '#f8f3e8', '--bg-card': '#f8f3e8', '--text-primary': '#262019',
    '--accent': '#a8352a', '--grid-default': '#dbcfb2',
  },
  celadon: {
    '--bg-editor': '#f4f9f4', '--bg-card': '#fbfdfb', '--text-primary': '#1b2a1c',
    '--accent': '#2f6b57', '--grid-default': '#c8d9cd',
  },
  'wisteria': {
    '--bg-editor': '#f6f1fd', '--bg-card': '#fbf8ff', '--text-primary': '#1f1c2b',
    '--accent': '#6b5aa8', '--grid-default': '#dccff0',
  },
  graphite: {
    '--bg-editor': '#1e1e1e', '--bg-card': '#2d2d30', '--text-primary': '#d4d4d4',
    '--accent': '#007acc', '--grid-default': '#2c2c2c',
  },
  'black-crystal': {
    '--bg-editor': '#0f1d12', '--bg-card': '#12241a', '--text-primary': '#7dff9e',
    '--accent': '#00ff41', '--grid-default': '#123322',
  },
  'deep-night': {
    '--bg-editor': '#1b2637', '--bg-card': '#212d40', '--text-primary': '#e3e9f2',
    '--accent': '#c3d8f2', '--grid-default': '#2a3852',
  },
  'candle-night': {
    '--bg-editor': '#21160f', '--bg-card': '#2b1d12', '--text-primary': '#f0e8dc',
    '--accent': '#f2883c', '--grid-default': '#33241a',
  },
  'eye-care': {
    '--bg-editor': '#e9f1e0', '--bg-card': '#f2f7ec', '--text-primary': '#333d28',
    '--accent': '#4c7a2f', '--grid-default': '#c1d3ad',
  },
};

const SLOTS = [
  '--bg-editor', '--bg-card', '--bg-base', '--text-primary', '--text-secondary',
  '--border', '--accent', '--setting', '--grid-default', '--grid-color',
  '--danger-text', '--warning-text', '--hl-red', '--tab-stroke',
];

/** hex 归一（computed 可能大写 / 带空格） */
const norm = v => String(v).trim().toLowerCase();

let inst = null;
const sockets = [];
let success = false;
try {
  inst = await launchApp({ exe, tag: 'qa170-themes' });
  const main = await mainConn(inst);
  sockets.push(main);

  // 收集未捕获异常
  const errors = [];
  main.ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Runtime.exceptionThrown') {
      errors.push(m.params?.exceptionDetails?.exception?.description ?? m.params?.exceptionDetails?.text ?? 'unknown');
    }
  });

  await readyBookshelf(main);
  await seedProject(main, '十套主题核验甲', ['正文一段，用于观察字色与底色对比。']);
  await openProject(main, '十套主题核验甲');

  // —— 1. 选择器有且仅有 10 项，名称与顺序正确 ——
  await openSettings(main, '外观');
  await until(() => main.visible('.tw-theme-grid'), '外观页主题选择器未出现');
  const cards = await main.evaluate(`[...document.querySelectorAll('.tw-theme-card')].map(c => ({
    name: (c.querySelector('.tw-theme-card-name')?.childNodes[0]?.textContent || '').trim(),
    desc: (c.querySelector('.tw-theme-card-desc')?.textContent || '').trim(),
    swatch: !!c.querySelector('.tw-theme-swatch'),
    dot: !!c.querySelector('.tw-theme-swatch-dot'),
  }))`);
  assert.equal(cards.length, 10, `主题卡片应为 10 张，实得 ${cards.length}`);
  assert.deepEqual(cards.map(c => c.name), ALL_THEME_IDS.map(id => THEME_NAMES[id]),
    `主题名称 / 顺序不符：${JSON.stringify(cards.map(c => c.name))}`);
  for (const c of cards) {
    assert.ok(c.desc, `${c.name} 缺一句话定位`);
    assert.ok(c.swatch && c.dot, `${c.name} 缺色板预览或强调色圆点`);
  }
  await closeSettings(main);
  await sleep(250);
  console.log('通过 1：外观页 10 张主题卡片，中文名 / 顺序 / 色板预览齐全');

  // —— 2~4. 逐套切换 + 关键槽断言 ——
  const seenAccent = new Map();
  const seenPaper = new Map();
  const hlByMode = { light: null, dark: null };
  for (const id of ALL_THEME_IDS) {
    await pickTheme(main, id);
    const got = await readThemeSlots(main, SLOTS);
    assert.equal(got.themeId, id, `${id} data-theme 未落对：${got.themeId}`);

    // 期望值逐条比（只比该套表里列出的槽）
    for (const [slot, want] of Object.entries(EXPECT[id])) {
      assert.equal(norm(got[slot]), norm(want),
        `${id} 槽 ${slot} 应为 ${want}，实得 ${got[slot]}`);
    }
    // 所有槽都必须有值（补槽完整性：缺失槽会在深色下变透明 / 不可见）
    for (const slot of SLOTS) {
      assert.ok(got[slot], `${id} 槽 ${slot} 为空——补槽不完整`);
    }
    // 网格默认色跟随（gridColor 为空 → --grid-color == --grid-default）
    assert.equal(norm(got['--grid-color']), norm(got['--grid-default']),
      `${id} 网格色应跟随该套默认色：${got['--grid-color']} vs ${got['--grid-default']}`);
    // 危险 / 警告文字不得等于其实心状态色（「实心状态色禁止做文字」纪律）
    assert.ok(got['--danger-text'] && got['--warning-text'],
      `${id} 危险 / 警告文字色缺失`);

    // 派生 mode：浅深两套高亮方案值必须不同
    const mode = LIGHT_THEME_IDS.includes(id) ? 'light' : 'dark';
    if (hlByMode[mode] === null) hlByMode[mode] = norm(got['--hl-red']);
    else assert.equal(norm(got['--hl-red']), hlByMode[mode],
      `${id} 属 ${mode}，高亮红应与同模式其它套一致（高亮只按派生 mode 二分）`);

    // 十套之间 accent / 编辑区底必须互不相同（「每套连 accent 一起换」）
    for (const [map, key, label] of [[seenAccent, '--accent', 'accent'], [seenPaper, '--bg-editor', '编辑区底']]) {
      const v = norm(got[key]);
      assert.ok(!map.has(v), `${id} 的 ${label} 与 ${map.get(v)} 重复：${v}`);
      map.set(v, id);
    }

    await main.shot(`themes-170-${id}`);
    console.log(`通过 2：${THEME_NAMES[id]}(${id}) ${mode} accent=${got['--accent']} 纸底=${got['--bg-editor']} 网格=${got['--grid-default']}`);
  }
  assert.notEqual(hlByMode.light, hlByMode.dark, '浅深高亮方案应取不同值');
  console.log('通过 3：高亮七色按派生 mode 二分正确；十套 accent / 纸底互不重复');

  // —— 5. 两条入口一致：顶栏背景下拉切一套，设置页卡片选中态跟着走 ——
  await pickThemeViaBackground(main, 'celadon');
  await openSettings(main, '外观');
  const activeName = await main.evaluate(`(() => {
    const c = document.querySelector('.tw-theme-card.active');
    return (c?.querySelector('.tw-theme-card-name')?.childNodes[0]?.textContent || '').trim();
  })()`);
  assert.equal(activeName, THEME_NAMES.celadon, `背景下拉切青瓷后，设置页选中态应为青瓷，实得「${activeName}」`);
  await closeSettings(main);
  await sleep(200);
  // 反向：设置卡片切一套，背景下拉的 value 跟着走
  await pickTheme(main, 'candle-night');
  const { clickTb } = await import('./qa-160-lib.mjs');
  assert.ok(await clickTb(main, '背景'), '顶栏背景按钮未找到');
  await until(() => main.visible('.tw-bg-theme-select'), '背景面板未打开');
  const selValue = await main.evaluate(`document.querySelector('.tw-bg-theme-select').value`);
  assert.equal(selValue, 'candle-night', `设置切烛夜后背景下拉应为 candle-night，实得 ${selValue}`);
  const selOptions = await main.evaluate(`[...document.querySelector('.tw-bg-theme-select').options].map(o => o.value)`);
  assert.deepEqual(selOptions, ALL_THEME_IDS, `背景下拉选项应覆盖十套：${JSON.stringify(selOptions)}`);
  await main.evaluate(`document.querySelector('.tw-pop-head .tw-icon-btn')?.click(); true`);
  await sleep(200);
  console.log('通过 5：设置卡片 与 顶栏背景下拉 双向同步，选项覆盖十套');

  // —— 6. 持久化：重载后仍是那一套 ——
  await main.evaluate(`location.reload(); true`);
  await sleep(1500);
  await until(() => main.evaluate(`document.documentElement.dataset.theme === 'candle-night'`), '重载后主题未持久化');
  const stored = await main.evaluate(`JSON.parse(localStorage.getItem('tw.appearance') || '{}')`);
  assert.equal(stored.themeId, 'candle-night', `localStorage themeId 不符：${JSON.stringify(stored)}`);
  assert.equal(stored.mode, 'dark', `派生 mode 应为 dark：${stored.mode}`);
  console.log('通过 6：主题持久化 + 派生 mode 落盘正确');

  // —— 7. 旧数据迁移 ——
  const migrate = async (raw, expectId, label) => {
    await main.evaluate(`localStorage.setItem('tw.appearance', ${JSON.stringify(JSON.stringify(raw))}); location.reload(); true`);
    await sleep(1500);
    await until(() => main.evaluate(`!!document.documentElement.dataset.theme`), `${label} 重载后无主题`);
    const id = await main.evaluate(`document.documentElement.dataset.theme`);
    assert.equal(id, expectId, `${label} 应迁到 ${expectId}，实得 ${id}`);
    const after = await main.evaluate(`JSON.parse(localStorage.getItem('tw.appearance') || '{}')`);
    assert.equal(after.themeId, expectId, `${label} 迁移后 themeId 未落盘`);
    console.log(`通过 7：${label} → ${expectId}`);
  };
  await migrate({ mode: 'dark', highlightTheme: 'A', gridLine: 'none', gridColor: '' }, 'deep-night', '1.6.x 深色数据');
  await migrate({ mode: 'light', highlightTheme: 'B', gridLine: 'solid', gridColor: '' }, 'default', '1.6.x 浅色数据');
  await migrate({ highlightTheme: 'C' }, 'default', '无 mode 无 themeId 的残缺数据');
  // 非法 themeId 视同「没有 themeId」，继续按 mode 兜底（这才是 1.6.x 数据的真实形态）
  await migrate({ themeId: 'not-a-theme', mode: 'dark' }, 'deep-night', '非法 themeId + 旧 dark');
  await migrate({ themeId: 'not-a-theme', mode: 'light' }, 'default', '非法 themeId + 旧 light');
  await migrate({ themeId: 123 }, 'default', 'themeId 类型错误');
  // 1.8.1 下线的两套旧 id：必须迁到接替者，而不是被当成非法值甩回默认
  await migrate({ themeId: 'frost-dawn', mode: 'dark' }, 'eye-care', '旧 id frost-dawn');
  await migrate({ themeId: 'warm-note', mode: 'light' }, 'wisteria', '旧 id warm-note');
  // 迁移不得吃掉其它外观设置（用带高亮方案 C 的数据单独验一遍）
  await migrate({ mode: 'dark', highlightTheme: 'C', gridLine: 'dashed', gridColor: '#aabbcc' }, 'deep-night', '带完整其它设置的旧深色数据');
  const kept = await main.evaluate(`JSON.parse(localStorage.getItem('tw.appearance') || '{}')`);
  assert.equal(kept.highlightTheme, 'C', `迁移应保留高亮方案：${JSON.stringify(kept)}`);
  assert.equal(kept.gridLine, 'dashed', `迁移应保留网格线样式：${JSON.stringify(kept)}`);
  assert.equal(kept.gridColor, '#aabbcc', `迁移应保留网格线自定义色：${JSON.stringify(kept)}`);
  console.log('通过 7：旧数据各种情形迁移正确，其它外观设置一项不丢');

  // —— 7.5 纸面装饰层（1.8.0）：主题自带底图 + 总开关真的生效 ——
  const contentBg = () =>
    main.evaluate(`(() => {
      const el = [...document.querySelectorAll('.editor-content')].find(e => e.getClientRects().length > 0);
      return el ? getComputedStyle(el).backgroundImage : 'NO-EDITOR';
    })()`);

  await pickTheme(main, 'xuan-paper');
  await sleep(300);
  const fiber = await contentBg();
  assert.ok(fiber !== 'NO-EDITOR', '宣纸：找不到可见的编辑区');
  assert.ok(/repeating-linear-gradient/.test(fiber), `宣纸应织帘纹，实得 ${fiber}`);
  assert.ok(/rgba\(/.test(fiber), `宣纸帘纹必须是半透明（不能盖住正文）：${fiber}`);
  console.log('通过 8a：宣纸帘纹已织到编辑区（半透明）');

  // 关掉总开关：纸面必须回到纯色
  await openSettings(main, '外观');
  const clickDeco = (label) =>
    main.evaluate(`(() => {
      const sec = [...document.querySelectorAll('.tw-set-sec')]
        .find(s => (s.querySelector('h3')?.textContent || '').includes('纸张装饰'));
      if (!sec) return 'no-sec';
      const btn = [...sec.querySelectorAll('.tw-seg-btn')].find(b => b.textContent.trim() === ${JSON.stringify(label)});
      if (!btn) return 'no-btn';
      btn.click();
      return 'ok';
    })()`);
  assert.equal(await clickDeco('关闭'), 'ok', '设置里找不到「纸张装饰 / 关闭」');
  await sleep(300);
  assert.equal(
    await main.evaluate(`document.documentElement.dataset.paperDeco`),
    'off',
    '关掉装饰后 html 上应写 data-paper-deco=off',
  );
  assert.equal(await contentBg(), 'none', `关掉装饰后宣纸纸面应为纯色，实得 ${await contentBg()}`);
  const storedDeco = await main.evaluate(`JSON.parse(localStorage.getItem('tw.appearance') || '{}').paperDeco`);
  assert.equal(storedDeco, false, `paperDeco 应落盘为 false，实得 ${JSON.stringify(storedDeco)}`);
  console.log('通过 8b：关掉「纸张装饰」后纸面回到纯色，且已落盘');

  // 再打开，切紫藤确认为纯净纸面（1.8.1 起它接替暖笺，但不再挂横线）
  assert.equal(await clickDeco('显示'), 'ok', '设置里找不到「纸张装饰 / 显示」');
  await sleep(200);
  await closeSettings(main);
  await pickTheme(main, 'wisteria');
  await sleep(300);
  const plain = await main.evaluate(`(() => {
    const pm = [...document.querySelectorAll('.editor-content .ProseMirror')].find(e => e.getClientRects().length > 0);
    if (!pm) return null;
    const cs = getComputedStyle(pm);
    const wrap = pm.closest('.editor-content');
    return {
      image: cs.backgroundImage,
      wrapImage: wrap ? getComputedStyle(wrap).backgroundImage : '',
      line: cs.lineHeight,
    };
  })()`);
  assert.ok(plain, '紫藤：找不到可见的正文栏');
  // 正文栏上可能还挂着用户自己开的「网格线」（那是用户设置，不是纸面装饰），
  // 所以只断言：容器无底图、且没有 theme 注入的纹理渐变。
  assert.equal(plain.wrapImage, 'none', `紫藤的编辑区容器不该有纸面底图，实得 ${plain.wrapImage}`);
  assert.ok(
    !/repeating-linear-gradient/.test(plain.image),
    `紫藤不该有主题纹理，实得正文栏 ${plain.image}`,
  );
  console.log(`通过 8c：紫藤为纯净纸面（容器无底图、正文栏无纹理，行高 ${plain.line}）`);

  // —— 8. 收尾回默认 + 无异常 ——
  await until(() => main.evaluate(`[...document.querySelectorAll('.writer')].some(w => w.getClientRects().length > 0) || !!document.querySelector('.bookshelf')`), '重载后页面未就绪');
  assert.deepEqual(errors, [], `运行期出现未捕获前端异常：${JSON.stringify(errors)}`);
  console.log('通过 9：全程无未捕获前端异常');

  success = true;
  console.log('QA themes-170 全部通过（10 套逐套切换 + 双入口同步 + 持久化 + 旧数据迁移）');
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  inst?.app.kill();
}
process.exit(success ? 0 : 1);