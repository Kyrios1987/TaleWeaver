// QA 1.6.0 #1/#7/#10/#11 独立实机核验（CDP，双隔离铁律）：
//   #1  引导页小说卡片副标题 =「长篇 / 短篇」（不再是「卷 → 章」）
//   #7  起名助手：配置模型后 AI 模式有「风格 / 规格」textarea；本地模式不显示；
//       prompt 拼装：hook invoke 抓 aiChat 请求体验证「风格与规格要求」段（不发真网）
//   #10 色值收编：浅深两主题切换后 toast / diff 对比行 / 大纲层级色仍正常渲染；
//       --muted/--text-dim 别名有值；var(--warn) 错引用已清零（源码 grep 佐证在报告）
//   #11 system prompt 无「妙笔」（AiPanel 源码佐证 + bundle 全文仅 FAQ 别名一处）
// 用法：node tests/qa-ui-misc-160.mjs [exe]
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject,
  clickTb, clickRail, openSettings, closeSettings, clickSettingsBtn, setField, setInput,
  until, sleep, defaultExe,
} from './qa-160-lib.mjs';

const exe = resolve(process.argv[2] ?? defaultExe);
const inst = await launchApp({ exe, tag: 'qa160-misc' });
let conn;
try {
  conn = await mainConn(inst);
  // ================= #1 引导页（不跳过） =================
  await until(() => conn.evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.onboarding'))`), '引导页未出现');
  const obCards = await conn.evaluate(`[...document.querySelectorAll('.ob-option')].map(b => ({ main: b.querySelector('span:not(.ob-emoji)')?.textContent, sub: b.querySelector('small')?.textContent }))`);
  const novel = obCards.find(c => c.main === '小说');
  assert.ok(novel, `引导页无小说卡片：${JSON.stringify(obCards)}`);
  assert.equal(novel.sub, '长篇 / 短篇', `小说卡片副标题不符：${novel.sub}`);
  assert.ok(!JSON.stringify(obCards).includes('卷 → 章'), '引导页不应再有「卷 → 章」');
  await conn.shot('misc-160-onboarding');
  console.log('通过 #1：小说卡片副标题 =「长篇 / 短篇」');
  await readyBookshelf(conn);

  // ================= 造作品 + 两版正文（diff 用） =================
  const { pid, doc } = await seedProject(conn, '杂项160', ['第一版第一行。', '将被删掉的一行。', '共同行不动。']);
  // 定稿一版（IPC）→ 再改工作稿 → 版本面板对比出 diff 行
  const w1 = await conn.ipc('GET', `/projects/${pid}/documents/${doc}`);
  await conn.ipc('POST', `/projects/${pid}/documents/${doc}/revisions`, { generation: w1.generation, operationId: randomUUID(), label: '底版160' });
  await conn.ipc('PUT', `/projects/${pid}/documents/${doc}/work`, {
    generation: w1.generation, operationId: randomUUID(),
    document: { schema_version: 1, document_id: doc, nodes: [
      { id: 'p0', type: 'paragraph', content: [{ text: '第二版第一行改动。' }] },
      { id: 'p1', type: 'paragraph', content: [{ text: '共同行不动。' }] },
      // 旧第二行「共同行不动。」在新稿中被删 → 左=旧 时落 dc-del（红）
      { id: 'p2', type: 'paragraph', content: [{ text: '新增的一行。' }] },
      { id: 'p3', type: 'paragraph', content: [{ text: '再补一行保证有纯新增。' }] },
    ] },
  });
  // 大纲层级树（文本模式 os-level 色）
  await conn.ipc('PUT', `/projects/${pid}/planning`, {
    generation: 0,
    content: {
      characterCategories: [], characters: [], settingCategories: [], settings: [],
      outline: {
        total: '<p>总纲</p>', chapters: {},
        trees: { total: [
          { id: 'n1', text: '一级节点', children: [
            { id: 'n2', text: '二级节点', children: [
              { id: 'n3', text: '三级节点', children: [], marks: [] },
            ], marks: [] },
          ], marks: [] },
        ] },
      },
    },
  });
  await conn.evaluate(`document.querySelector('.tab-home')?.click(); true`);
  await openProject(conn, '杂项160');

  // ================= #7 起名助手 =================
  // 先配一个模型（本地后端写入，不发真网）让 AI 模式可点
  await openSettings(conn, 'AI 接入');
  await clickSettingsBtn(conn, '＋ 添加模型');
  await until(() => conn.visible('.tw-ai-card'), 'AI 卡片未打开');
  await setField(conn, '接口地址', 'https://api.deepseek.com');
  await setField(conn, '模型名', 'deepseek-chat');
  await setField(conn, 'API Key', 'sk-qa160-misc');
  await setField(conn, '名称（下拉里显示', '杂项模型');
  await clickSettingsBtn(conn, '保存');
  await until(() => conn.evaluate(`document.querySelectorAll('.tw-ai-item').length === 1`), '模型未保存');
  await closeSettings(conn);
  await sleep(400);

  assert.equal(await clickRail(conn, '起名助手'), true, '图标栏找不到起名助手');
  await until(() => conn.visible('.panel-list.naming'), '起名面板未打开');
  // 本地模式：无风格输入
  const localSpec = await conn.evaluate(`document.querySelectorAll('.panel-list.naming .naming-spec').length`);
  assert.equal(localSpec, 0, '本地模式不应显示风格/规格输入');
  // 切 AI 模式（按钮可用性由 useAiState 异步加载，先等 enabled 再点）
  await until(() => conn.evaluate(`(() => {
    const b = [...document.querySelectorAll('.panel-list.naming .mode-btn')].find(x => x.textContent.includes('AI'));
    return b && !b.disabled;
  })()`), '配置模型后 AI 模式一直置灰', 15000);
  const aiModeOk = await conn.evaluate(`(() => {
    const b = [...document.querySelectorAll('.panel-list.naming .mode-btn')].find(x => x.textContent.includes('AI'));
    if (!b || b.disabled) return false; b.click(); return true;
  })()`);
  assert.equal(aiModeOk, true, '配置模型后 AI 模式应可点');
  await until(() => conn.visible('.panel-list.naming .naming-spec'), 'AI 模式未出现风格/规格输入');
  const specInfo = await conn.evaluate(`(() => {
    const l = document.querySelector('.panel-list.naming .naming-spec');
    const ta = l?.querySelector('textarea');
    return { label: l?.textContent ?? '', tag: ta?.tagName, placeholder: ta?.placeholder, rows: ta?.rows };
  })()`);
  assert.equal(specInfo.tag, 'TEXTAREA', `风格/规格应为多行 textarea：${JSON.stringify(specInfo)}`);
  assert.ok(specInfo.label.includes('风格 / 规格'), `标签文案不符：${specInfo.label}`);
  assert.ok(specInfo.placeholder.includes('古风仙侠'), `placeholder 示例不符：${specInfo.placeholder}`);
  await conn.shot('misc-160-naming-ai-spec');
  // 切回本地 → 输入消失
  await conn.evaluate(`[...document.querySelectorAll('.panel-list.naming .mode-btn')].find(x => x.textContent.trim() === '本地').click()`);
  await sleep(250);
  assert.equal(await conn.evaluate(`document.querySelectorAll('.panel-list.naming .naming-spec').length`), 0, '切回本地后风格输入应消失');
  console.log('通过 #7a：AI 模式有风格/规格 textarea，本地模式不显示');

  // prompt 拼装：hook fetch 抓 aiChat（project_request /ai/chat），返回假响应不发真网。
  // 注意：Tauri v2 IPC 走 fetch(http://ipc.localhost/…)，__TAURI_INTERNALS__.invoke 属性可被
  // 运行时重定义（defineProperty），替换赋值不生效——必须在 fetch 层拦；
  // 假响应必须带 Tauri-Response: ok 头，否则 IPC 走 error 回调。
  await conn.evaluate(`(() => {
    window.__qaChatBodies = [];
    const origFetch = window.fetch.bind(window);
    window.fetch = async function (input, init) {
      let bodyText = null;
      try {
        if (init?.body) bodyText = typeof init.body === 'string' ? init.body : await new Response(init.body).text();
        else if (typeof input !== 'string' && input.body) bodyText = await input.clone().text();
      } catch {}
      if (bodyText && bodyText.includes('/ai/chat')) {
        try {
          const parsed = JSON.parse(bodyText);
          window.__qaChatBodies.push(parsed.body ?? parsed);
        } catch { window.__qaChatBodies.push(bodyText); }
        return new Response(JSON.stringify({ content: '霜刃\\n雪吟\\n寒枝', usage: {} }), {
          status: 200, headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' },
        });
      }
      return origFetch(input, init);
    };
    return true;
  })()`);
  await conn.evaluate(`[...document.querySelectorAll('.panel-list.naming .mode-btn')].find(x => x.textContent.includes('AI')).click()`);
  await sleep(250);
  await setInput(conn, '.panel-list.naming .naming-spec textarea', '古风仙侠，带霜雪意象，2-3 字');
  await conn.evaluate(`[...document.querySelectorAll('.panel-list.naming button')].find(b => b.textContent.includes('AI 生成')).click()`);
  await until(() => conn.evaluate(`window.__qaChatBodies.length >= 1`), '未捕获 aiChat 请求');
  const chatBody = await conn.evaluate(`window.__qaChatBodies[0]`);
  const userMsg = chatBody.messages.find(m => m.role === 'user')?.content ?? '';
  const sysMsg = chatBody.messages.find(m => m.role === 'system')?.content ?? '';
  assert.ok(userMsg.includes('风格与规格要求：古风仙侠，带霜雪意象，2-3 字'), `user prompt 应拼入风格段：${userMsg}`);
  assert.ok(userMsg.includes('每个名字一行'), '基础 prompt 应保留');
  assert.ok(!sysMsg.includes('妙笔'), `system prompt 不应含妙笔：${sysMsg}`);
  // 结果 chips 渲染（假响应）
  await until(() => conn.evaluate(`document.querySelectorAll('.panel-list.naming .name-chip').length === 3`), '起名结果未渲染');
  // 空描述 → 不追加风格段
  await setInput(conn, '.panel-list.naming .naming-spec textarea', '');
  await conn.evaluate(`[...document.querySelectorAll('.panel-list.naming button')].find(b => b.textContent.includes('AI 生成')).click()`);
  await until(() => conn.evaluate(`window.__qaChatBodies.length >= 2`), '未捕获第二次 aiChat');
  const userMsg2 = await conn.evaluate(`window.__qaChatBodies[1].messages.find(m => m.role === 'user').content`);
  assert.ok(!userMsg2.includes('风格与规格要求'), `空描述不应追加风格段：${userMsg2}`);
  // 还原 invoke
  await conn.evaluate(`(() => { /* hook 保留到进程结束，无副作用（只拦 /ai/chat） */ return true; })()`);
  console.log('通过 #7b：prompt 拼装（有值追加「风格与规格要求」段 / 空则原样），system 无妙笔');

  // ================= #10 色值收编：两主题渲染 =================
  const colorProbe = () => conn.evaluate(`(() => {
    const root = getComputedStyle(document.documentElement);
    const v = n => root.getPropertyValue(n).trim();
    return {
      theme: document.documentElement.dataset.theme ?? 'default',
      muted: v('--muted'), textDim: v('--text-dim'), textMuted: v('--text-muted'),
      warning: v('--warning'), onWarning: v('--on-warning'),
      diffDel: v('--diff-del-bg'), diffAdd: v('--diff-add-bg'),
      lv1: v('--outline-level-1'), lv2: v('--outline-level-2'), lv3: v('--outline-level-3'),
      accent: v('--accent'),
    };
  })()`);
  const assertVars = (p, what) => {
    for (const k of ['muted', 'textDim', 'textMuted', 'warning', 'onWarning', 'diffDel', 'diffAdd', 'lv1', 'lv2', 'lv3', 'accent']) {
      assert.ok(p[k], `${what} 变量 --${k} 应有值：${JSON.stringify(p)}`);
    }
    assert.equal(p.muted, p.textMuted, `${what} --muted 应为 --text-muted 别名（同值）`);
  };
  let probe = await colorProbe();
  assertVars(probe, '浅色');

  // toast：Ctrl+S 触发「草稿已保存 / 没有需要保存的改动」
  const toastProbe = async what => {
    await conn.evaluate(`document.querySelector('.editor-content .ProseMirror')?.focus(); true`);
    await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 's', code: 'KeyS', windowsVirtualKeyCode: 83, modifiers: 2 });
    await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 's', code: 'KeyS', windowsVirtualKeyCode: 83, modifiers: 2 });
    const t = await until(() => conn.evaluate(`(() => {
      const el = [...document.querySelectorAll('.toast')].find(x => x.getClientRects().length > 0);
      if (!el) return null;
      const s = getComputedStyle(el);
      return { text: el.textContent, bg: s.backgroundColor, color: s.color };
    })()`), `${what} toast 未出现`);
    assert.notEqual(t.bg, 'rgba(0, 0, 0, 0)', `${what} toast 背景不应透明：${JSON.stringify(t)}`);
    assert.notEqual(t.color, 'rgba(0, 0, 0, 0)', `${what} toast 字色不应透明`);
    return t;
  };
  const toastLight = await toastProbe('浅色');
  await conn.shot('misc-160-toast-light');
  await sleep(2200);

  // diff：版本面板 → 对比版本
  assert.equal(await clickRail(conn, '版本'), true, '图标栏找不到版本');
  await until(() => conn.evaluate(`[...document.querySelectorAll('button')].some(b => b.textContent.includes('对比版本') && !b.disabled && b.getClientRects().length > 0)`), '对比版本按钮不可用');
  await conn.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('对比版本') && !b.disabled).click()`);
  await until(() => conn.evaluate(`document.querySelectorAll('.dc-row').length > 0`), 'diff 行未渲染');
  // 对比默认 左=当前工作稿(新) / 右=最新定稿(旧)——纯新增行会落在左列（dc-del 红）。
  // 交换两侧：左=旧定稿、右=当前工作稿 → 纯新增落右列（dc-add 绿），红绿两类行都齐。
  const swapped = await conn.evaluate(`(() => {
    const left = document.querySelector('select[title="左侧版本"]');
    const right = document.querySelector('select[title="右侧版本"]');
    if (!left || !right) return { ok: false, why: 'select 不存在' };
    const setVal = (el, v) => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, v);
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const revOpt = [...left.options].find(o => o.value !== 'current');
    if (!revOpt) return { ok: false, why: '左侧无版本选项' };
    // 必须分两次宏任务：同一任务里连发两个 change，React 批处理后 effect 只跑一次，
    // 中途 leftId===rightId==='current' 会走「两版一致」空态。先左后右各自触发重算。
    setVal(left, revOpt.value);   // 左 = 旧定稿（右仍是旧定稿 → 短暂一致态）
    setTimeout(() => setVal(right, 'current'), 300); // 右 = 当前工作稿
    return { ok: true, left: revOpt.value, right: 'current(延迟300ms)' };
  })()`);
  assert.equal(swapped.ok, true, `对比两侧交换失败：${JSON.stringify(swapped)}`);
  // 等重算完成且行里同时有 dc-del / dc-add（cmpBusy 会短暂清空行，不能只等 length>0）
  try {
    await until(() => conn.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.dc-row')];
      return rows.length > 0 && rows.some(r => r.classList.contains('dc-del')) && rows.some(r => r.classList.contains('dc-add'));
    })()`), '交换后 diff 行未同时含红绿两类', 15000);
  } catch (e) {
    const dbg = await conn.evaluate(`(() => ({
      left: document.querySelector('select[title="左侧版本"]')?.value,
      right: document.querySelector('select[title="右侧版本"]')?.value,
      note: document.querySelector('.rev-cmp-note')?.textContent ?? '',
      empty: document.querySelector('.rev-compare .empty-mini')?.textContent ?? '',
      stat: document.querySelector('.rev-cmp-stat')?.textContent ?? '',
      rows: [...document.querySelectorAll('.dc-row')].map(r => ({ cls: r.className, text: r.textContent.slice(0, 20) })),
    }))()`);
    console.log('DEBUG 对比状态：', JSON.stringify(dbg, null, 2));
    throw e;
  }
  const diffProbe = () => conn.evaluate(`(() => {
    const rows = [...document.querySelectorAll('.dc-row')];
    const pick = cls => {
      const el = rows.find(r => r.classList.contains(cls));
      if (!el) return null;
      const s = getComputedStyle(el);
      return { bg: s.backgroundColor, cls };
    };
    return { total: rows.length, del: pick('dc-del'), add: pick('dc-add'), change: pick('dc-change'),
      insMark: (() => { const m = document.querySelector('.diff-ch-insert'); return m ? getComputedStyle(m).backgroundColor : null; })(),
      delMark: (() => { const m = document.querySelector('.diff-ch-delete'); return m ? getComputedStyle(m).backgroundColor : null; })() };
  })()`);
  let diff = await diffProbe();
  assert.ok(diff.del && diff.del.bg !== 'rgba(0, 0, 0, 0)', `浅色 dc-del 应有底色：${JSON.stringify(diff)}`);
  assert.ok(diff.add && diff.add.bg !== 'rgba(0, 0, 0, 0)', `浅色 dc-add 应有底色：${JSON.stringify(diff)}`);
  await conn.shot('misc-160-diff-light');
  console.log('通过 #10a：浅色 toast/diff 正常渲染', JSON.stringify({ toast: toastLight.bg, del: diff.del.bg, add: diff.add.bg }));

  // 大纲层级色：大纲面板独立窗（OutlineStudio 文本模式）
  assert.equal(await clickRail(conn, '大纲'), true, '图标栏找不到大纲');
  await until(() => conn.evaluate(`[...document.querySelectorAll('.tw-list-control button')].some(b => b.title === '在独立窗口中打开此面板')`), '大纲目录控制行未出现');
  await conn.evaluate(`[...document.querySelectorAll('.tw-list-control button')].find(b => b.title === '在独立窗口中打开此面板').click()`);
  const { windowConn } = await import('./qa-160-lib.mjs');
  const owin = await windowConn(inst, 'view=panel', '大纲独立窗未打开');
  await until(() => owin.visible('.desk-window'), '大纲独立窗根未渲染');
  // 选总纲（有层级树）→ 文本模式
  await owin.evaluate(`[...document.querySelectorAll('.tw-tree .tw-group-row, .tw-tree .tw-row-title')].find(e => e.textContent.includes('总纲'))?.click(); true`);
  await sleep(400);
  await owin.evaluate(`[...document.querySelectorAll('.os-mode button')].find(b => b.textContent.includes('文本模式')).click()`);
  await until(() => owin.evaluate(`document.querySelectorAll('.os-level').length >= 3`), '大纲层级行未渲染');
  const levelProbe = () => owin.evaluate(`[...document.querySelectorAll('.os-level')].slice(0, 3).map(e => ({ text: e.textContent, color: getComputedStyle(e).color }))`);
  let levels = await levelProbe();
  const expectLevels = ['rgb(78, 143, 163)', 'rgb(217, 139, 74)', 'rgb(124, 156, 69)'];
  levels.forEach((l, i) => assert.equal(l.color, expectLevels[i], `浅色 ${i + 1} 级色不符：${JSON.stringify(l)}`));
  await owin.shot('misc-160-outline-light');
  console.log('通过 #10b：浅色大纲层级色 1/2/3 级正常', JSON.stringify(levels));

  // —— 切深色（1.7.0 #14：十套主题选择器，深色取样用「溟夜」= 旧 dark 的迁移目标）——
  await conn.send('Page.bringToFront');
  await openSettings(conn, '外观');
  await until(() => conn.visible('.tw-theme-grid'), '外观页主题选择器未出现');
  await conn.evaluate(`[...document.querySelectorAll('.tw-theme-card')].find(c => (c.querySelector('.tw-theme-card-name')?.childNodes[0]?.textContent || '').trim() === '溟夜').click()`);
  await sleep(500);
  await closeSettings(conn);
  await sleep(400);
  probe = await colorProbe();
  assert.equal(probe.theme, 'deep-night', '未切到溟夜');
  assertVars(probe, '深色');
  assert.notEqual(probe.warning, (await (async () => '#d08a1e')()), '深色 warning 应与浅色不同值');
  const toastDark = await toastProbe('深色');
  assert.notEqual(toastDark.bg, toastLight.bg, `深浅 toast 底色应随主题变化：${JSON.stringify({ toastLight, toastDark })}`);
  await conn.shot('misc-160-toast-dark');
  await sleep(2200);
  // 切主题 / toast 快捷键可能让版本面板被收起——diff 行不在时重新打开对比（保留左右选择）
  const diffVisible = await conn.evaluate(`document.querySelectorAll('.dc-row').length > 0`);
  if (!diffVisible) {
    await clickRail(conn, '版本');
    await until(() => conn.evaluate(`[...document.querySelectorAll('button')].some(b => b.textContent.includes('对比版本') && !b.disabled && b.getClientRects().length > 0)`), '深色段对比版本按钮不可用');
    await conn.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('对比版本') && !b.disabled).click()`);
    await until(() => conn.evaluate(`document.querySelectorAll('.dc-row').length > 0`), '深色段 diff 行未渲染');
    // openCompare 重置 左=current(新)/右=旧定稿 → 再交换一次（分两步避开 React 批处理）
    await conn.evaluate(`(() => {
      const left = document.querySelector('select[title="左侧版本"]');
      const setVal = (el, v) => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, v);
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const revOpt = [...left.options].find(o => o.value !== 'current');
      setVal(left, revOpt.value);
      setTimeout(() => setVal(document.querySelector('select[title="右侧版本"]'), 'current'), 300);
      return true;
    })()`);
    await until(() => conn.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.dc-row')];
      return rows.length > 0 && rows.some(r => r.classList.contains('dc-del')) && rows.some(r => r.classList.contains('dc-add'));
    })()`), '深色段交换后 diff 行未同时含红绿两类', 15000);
  }
  diff = await diffProbe();
  assert.ok(diff.del && diff.del.bg !== 'rgba(0, 0, 0, 0)', `深色 dc-del 应有底色：${JSON.stringify(diff)}`);
  assert.ok(diff.add && diff.add.bg !== 'rgba(0, 0, 0, 0)', `深色 dc-add 应有底色`);
  await conn.shot('misc-160-diff-dark');
  // 大纲独立窗（另 webview）：1.7.0 #14 起层级色随主题整套换（深色系提亮版），
  // 不再是「两主题同值」——独立窗只在启动时读一次外观，这里显式让它按新主题重读。
  await owin.send('Page.bringToFront');
  await owin.evaluate(`document.documentElement.dataset.theme = 'deep-night'`);
  await sleep(250);
  const expectLevelsDark = ['rgb(143, 196, 221)', 'rgb(224, 184, 120)', 'rgb(169, 204, 134)'];
  levels = await levelProbe();
  levels.forEach((l, i) => assert.equal(l.color, expectLevelsDark[i], `溟夜下 ${i + 1} 级色应为该套提亮值：${JSON.stringify(l)}`));
  const owinBg = await owin.evaluate(`getComputedStyle(document.querySelector('.desk-window')).backgroundColor`);
  await owin.shot('misc-160-outline-dark');
  console.log('通过 #10c：溟夜 toast/diff/大纲层级色正常渲染（toast 底色与层级色均随主题整套换）');

  console.log('DONE qa-ui-misc-160：全部通过');
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
}
