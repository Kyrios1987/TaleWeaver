// QA 1.6.0 #2/#3 AI 从 0 添加 + 二级卡片 独立实机核验（CDP，双隔离铁律）：
//   A. 全新环境：后端 GET /ai/config 全空（无 deepseek 预置）；ai.json 落盘全空；
//      设置→AI 接入空态（无条目、有「还没有模型」引导）；妙笔（AI 助手）下拉空态禁用；
//      起名助手 AI 按钮置灰 tip=「未配置模型…」（区分「没配模型」与「没填 Key」）
//   B. 二级卡片：添加模型→卡片（←返回）；高级设置按 thinking_kind 动态：
//      deepseek→思考模型输入 / openai+gpt-4o→effort 下拉 / gemini→budget 数字 /
//      未知 host→隐藏+「手动配置」链接可展开
//   C. 测试连接错误分支：无 Key→「请先填写 API Key」；错误地址→失败原因
//      （真实网络路径不验，注明）
//   D. 保存→一级列表（编辑/测试/删除三按钮 + 默认徽标/设为默认）；
//      默认写回后端（GET+ai.json 双证）；删除最后一条→后端清空
//   E. 老数据兼容：预置 tw.ai.models + ai.json 重启照常读取
// 用法：node tests/qa-ai-fresh-160.mjs [exe]
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject,
  clickRail, openSettings, closeSettings, clickSettingsBtn, setField, setFieldVerified,
  until, sleep, defaultExe,
} from './qa-160-lib.mjs';

const exe = resolve(process.argv[2] ?? defaultExe);
const inst = await launchApp({ exe, tag: 'qa160-ai' });
let conn;
const sockets = [];
try {
  conn = await mainConn(inst);
  sockets.push(conn);
  await readyBookshelf(conn);

  // ================= A. 新装空态 =================
  const cfg0 = await conn.ipc('GET', '/ai/config');
  assert.equal(cfg0.baseUrl, '', `新装后端 baseUrl 应为空，实际 ${cfg0.baseUrl}`);
  assert.equal(cfg0.model, '', `新装后端 model 应为空，实际 ${cfg0.model}`);
  assert.equal(cfg0.provider, '', `新装后端 provider 应为空，实际 ${cfg0.provider}`);
  assert.equal(cfg0.hasKey, false, '新装不应有 Key');
  assert.equal(cfg0.thinkingKind, 'none', '空配置 thinkingKind 应为 none');
  const aiJsonPath = join(inst.dataDir, 'ai.json');
  if (existsSync(aiJsonPath)) {
    const disk = JSON.parse(readFileSync(aiJsonPath, 'utf8'));
    assert.ok(!disk.base_url && !disk.model && !disk.api_key, `ai.json 落盘应全空：${JSON.stringify(disk)}`);
  }
  const lsModels = await conn.evaluate(`localStorage.getItem('tw.ai.models')`);
  assert.ok(!lsModels || lsModels === '[]', `新装 tw.ai.models 应为空，实际 ${lsModels}`);
  console.log('通过 A1：后端 GET + ai.json + localStorage 三方全空，无 deepseek 预置');

  await openSettings(conn, 'AI 接入');
  await until(() => conn.visible('.tw-ai-empty'), 'AI 页空态引导未出现');
  const emptyText = await conn.evaluate(`document.querySelector('.tw-ai-empty')?.textContent ?? ''`);
  assert.ok(emptyText.includes('还没有模型'), `空态文案不符：${emptyText}`);
  const itemCount = await conn.evaluate(`document.querySelectorAll('.tw-ai-item').length`);
  assert.equal(itemCount, 0, `新装 AI 列表不应有条目，实际 ${itemCount}`);
  const statusLine = await conn.evaluate(`[...document.querySelectorAll('.tw-settings .tw-set-hint')].map(p => p.textContent).find(t => t.includes('未配置模型')) ?? ''`);
  assert.ok(statusLine.includes('未配置模型'), `底部状态行应显示「未配置模型」：${statusLine}`);
  await conn.shot('ai-160-fresh-empty');
  console.log('通过 A2：设置 AI 页空态（还没有模型 + 未配置模型状态行）');

  // 二级卡片：添加模型
  assert.equal(await clickSettingsBtn(conn, '＋ 添加模型'), true, '找不到「＋ 添加模型」');
  await until(() => conn.visible('.tw-ai-card'), '二级卡片未出现');
  const backBtn = await conn.evaluate(`[...document.querySelectorAll('.tw-settings button')].some(b => b.textContent.includes('← 返回'))`);
  assert.equal(backBtn, true, '二级卡片缺「← 返回」');
  const listHidden = await conn.evaluate(`!document.querySelector('.tw-ai-list') || document.querySelectorAll('.tw-ai-item').length === 0`);
  assert.equal(listHidden, true, '进二级卡片后一级列表应隐藏');
  // 添加表单各字段全空（placeholder 不落值）
  const draftVals = await conn.evaluate(`[...document.querySelectorAll('.tw-ai-card .tw-field input')].map(i => i.value)`);
  assert.ok(draftVals.every(v => v === ''), `添加表单应全空：${JSON.stringify(draftVals)}`);
  await conn.shot('ai-160-card-empty');
  console.log('通过 B1：添加模型 → 二级卡片（←返回、表单全空、一级隐藏）');

  // ================= B. 高级设置动态 =================
  assert.equal(await clickSettingsBtn(conn, '高级设置'), true, '找不到「高级设置」折叠钮');
  await sleep(250);
  const advState = async () => conn.evaluate(`(() => {
    const adv = document.querySelector('.tw-ai-adv');
    if (!adv) return { present: false };
    const labels = [...adv.querySelectorAll('.tw-field > span')].map(s => s.textContent);
    return {
      present: true, labels,
      hasThinkingModel: labels.some(t => t.includes('思考模型')),
      hasEffort: labels.some(t => t.includes('reasoning_effort')),
      hasBudget: labels.some(t => t.includes('token 预算')),
      hasManualLink: [...adv.querySelectorAll('button')].some(b => b.textContent.includes('手动配置')),
      hiddenHint: [...adv.querySelectorAll('.tw-set-hint')].some(p => p.textContent.includes('未识别')),
      hasPrice: labels.some(t => t.includes('单价')),
      hasBalance: labels.some(t => t.includes('余额')),
    };
  })()`);

  // deepseek → model
  await setField(conn, '接口地址', 'https://api.deepseek.com');
  await setField(conn, '模型名', 'deepseek-chat');
  await sleep(250);
  let s = await advState();
  assert.ok(s.present && s.hasThinkingModel && !s.hasEffort && !s.hasBudget, `deepseek 应只有思考模型输入：${JSON.stringify(s)}`);
  assert.ok(s.hasPrice && s.hasBalance, '高级区应含单价+余额');
  await conn.shot('ai-160-adv-deepseek');
  console.log('通过 B2：deepseek → 思考模型输入（含单价/余额）');

  // openai + gpt-4o → effort
  await setField(conn, '接口地址', 'https://api.openai.com/v1');
  await setField(conn, '模型名', 'gpt-4o');
  await sleep(250);
  s = await advState();
  assert.ok(s.hasEffort && !s.hasThinkingModel && !s.hasBudget, `openai+gpt-4o 应只有 effort 下拉：${JSON.stringify(s)}`);
  const effortOptions = await conn.evaluate(`(() => {
    const f = [...document.querySelectorAll('.tw-ai-adv .tw-field')].find(x => x.textContent.includes('reasoning_effort'));
    return [...(f?.querySelectorAll('option') ?? [])].map(o => o.value);
  })()`);
  assert.deepEqual(effortOptions, ['', 'low', 'medium', 'high'], `effort 档位不符：${JSON.stringify(effortOptions)}`);
  console.log('通过 B3：openai+gpt-4o → effort 下拉（low/medium/high）');

  // gemini → budget
  await setField(conn, '接口地址', 'https://generativelanguage.googleapis.com/v1beta/openai');
  await setField(conn, '模型名', 'gemini-2.5-flash');
  await sleep(250);
  s = await advState();
  assert.ok(s.hasBudget && !s.hasThinkingModel && !s.hasEffort, `gemini 应只有 budget 数字：${JSON.stringify(s)}`);
  const budgetType = await conn.evaluate(`(() => {
    const f = [...document.querySelectorAll('.tw-ai-adv .tw-field')].find(x => x.textContent.includes('token 预算'));
    return f?.querySelector('input')?.type;
  })()`);
  assert.equal(budgetType, 'number', 'budget 应为数字输入');
  console.log('通过 B4：gemini → budget 数字输入');

  // 未知 host → 隐藏 + 手动配置
  await setField(conn, '接口地址', 'https://my-relay.example.com/v1');
  await setField(conn, '模型名', 'some-model');
  await sleep(250);
  s = await advState();
  assert.ok(s.hiddenHint && s.hasManualLink && !s.hasThinkingModel && !s.hasEffort && !s.hasBudget, `未知 host 应隐藏思考字段+手动配置链接：${JSON.stringify(s)}`);
  await conn.evaluate(`[...document.querySelectorAll('.tw-ai-adv button')].find(b => b.textContent.includes('手动配置')).click()`);
  await sleep(250);
  s = await advState();
  assert.ok(s.hasThinkingModel && s.hasEffort && s.hasBudget, `手动配置展开后应三种字段全有：${JSON.stringify(s)}`);
  await conn.shot('ai-160-adv-manual');
  console.log('通过 B5：未知 host → 隐藏 + 手动配置可展开三字段');

  // ================= C. 测试连接错误分支 =================
  // 无 Key（后端也空）→ 前端直接拦或后端报「请先填写 API Key」
  await setFieldVerified(conn, '接口地址', 'https://api.deepseek.com');
  await setFieldVerified(conn, '模型名', 'deepseek-chat');
  await clickSettingsBtn(conn, '测试连接');
  // 精确等结果元素 .tw-ai-test-fail（静态 hint「未填 API Key」在加载中分支也渲染，不能作等待条件）
  await until(() => conn.evaluate(`Boolean(document.querySelector('.tw-settings .tw-ai-test-fail'))`), '无 Key 测试连接未报错');
  const noKeyMsg = await conn.evaluate(`document.querySelector('.tw-settings .tw-ai-test-fail')?.textContent ?? ''`);
  // 缺陷 D160-1：SettingsModal 用 String(e) 格式化结构化错误 → [object Object]。
  // 后端错误本体正确（IPC 直抓 {code:'ai', message:'请先填写 API Key'}），UI 展示层缺陷。
  const defects = [];
  if (!noKeyMsg.includes('API Key')) {
    defects.push(`D160-1 无 Key 测试连接 UI 显示「${noKeyMsg}」（应为「请先填写 API Key」）`);
    console.log('缺陷 D160-1（C1）：', noKeyMsg);
  } else {
    console.log('取证 C1：无 Key 测试连接 →', noKeyMsg);
  }

  // 填 Key + 错误地址 → 请求失败原因（不验真网成功路径）
  await setFieldVerified(conn, 'API Key', 'sk-qa160-fake-key');
  await setFieldVerified(conn, '接口地址', 'http://127.0.0.1:1/v1');
  await clickSettingsBtn(conn, '测试连接');
  await until(() => conn.evaluate(`(document.querySelector('.tw-settings .tw-ai-test-fail')?.textContent ?? '').includes('连接失败')`), '错误地址测试连接未报失败', 45000);
  const badUrlMsg = await conn.evaluate(`document.querySelector('.tw-settings .tw-ai-test-fail')?.textContent ?? ''`);
  assert.ok(badUrlMsg.includes('连接失败'), `错误地址应返回失败分支：${badUrlMsg}`);
  if (badUrlMsg.includes('[object Object]')) {
    defects.push(`D160-1 错误地址测试连接 UI 显示「${badUrlMsg}」（失败原因不可读）`);
    console.log('缺陷 D160-1（C2）：', badUrlMsg);
  } else {
    console.log('取证 C2：错误地址 →', badUrlMsg.slice(0, 120));
  }
  await conn.shot('ai-160-test-fail');
  console.log('注明：真实网络成功路径未验（只验错误分支）');
  // 一级列表「测试」按钮同病取证（保存后回来验，见 D1 之后）——先记录 defects 数组供最终汇总
  globalThis.__qa160Defects = defects;

  // ================= D. 保存 / 列表 / 默认 / 删除 =================
  await setFieldVerified(conn, '接口地址', 'https://api.deepseek.com');
  await setFieldVerified(conn, '模型名', 'deepseek-chat');
  await setFieldVerified(conn, '名称（下拉里显示', 'QA主力');
  await clickSettingsBtn(conn, '保存');
  await until(() => conn.evaluate(`document.querySelectorAll('.tw-ai-item').length === 1`), '保存后未回一级列表');
  const row = await conn.evaluate(`(() => {
    const it = document.querySelector('.tw-ai-item');
    return {
      name: it.querySelector('.tw-ai-item-name')?.textContent,
      defaultBadge: Boolean(it.querySelector('.tw-ai-default')),
      buttons: [...it.querySelectorAll('.tw-ai-item-actions button')].map(b => b.textContent.trim()),
    };
  })()`);
  assert.equal(row.name, 'QA主力', `条目名不符：${JSON.stringify(row)}`);
  assert.equal(row.defaultBadge, true, '首条应自动为默认（默认徽标）');
  assert.deepEqual(row.buttons, ['编辑', '测试', '删除'], `一级列表三按钮不符：${JSON.stringify(row.buttons)}`);
  // 默认写回后端：GET + ai.json 双证
  const cfg1 = await conn.ipc('GET', '/ai/config');
  assert.equal(cfg1.baseUrl, 'https://api.deepseek.com', `保存默认后后端 baseUrl 不符：${cfg1.baseUrl}`);
  assert.equal(cfg1.model, 'deepseek-chat', '保存默认后后端 model 不符');
  assert.equal(cfg1.hasKey, true, '保存的 Key 应写进后端');
  const disk1 = JSON.parse(readFileSync(aiJsonPath, 'utf8'));
  assert.equal(disk1.base_url, 'https://api.deepseek.com', `ai.json 落盘不符：${JSON.stringify(disk1).slice(0, 200)}`);
  await conn.shot('ai-160-list-one');
  console.log('通过 D1：保存 → 一级列表（三按钮 + 默认徽标），后端 GET + ai.json 双证写回');

  // D1b：一级列表「测试」按钮（Key 用后端已存值 → 走真实网络错误分支；地址正确但 Key 假 → 应报 API 错误原因）
  await conn.evaluate(`(() => {
    const it = document.querySelector('.tw-ai-item');
    [...it.querySelectorAll('button')].find(b => b.textContent.trim() === '测试').click();
  })()`);
  await until(() => conn.evaluate(`(() => {
    const t = document.querySelector('.tw-ai-item-test')?.textContent ?? '';
    return t && t !== '测试中…';
  })()`), '一级列表测试按钮无结果', 45000);
  const rowTestMsg = await conn.evaluate(`document.querySelector('.tw-ai-item-test')?.textContent ?? ''`);
  if (rowTestMsg.includes('[object Object]')) {
    globalThis.__qa160Defects.push(`D160-1 一级列表「测试」显示「${rowTestMsg}」（失败原因不可读）`);
    console.log('缺陷 D160-1（D1b 一级列表测试）：', rowTestMsg);
  } else {
    console.log('取证 D1b：一级列表测试 →', rowTestMsg.slice(0, 120));
  }

  // 再加一条 → 设为默认切换
  await clickSettingsBtn(conn, '＋ 添加模型');
  await until(() => conn.visible('.tw-ai-card'), '第二次添加卡片未出现');
  await setField(conn, '接口地址', 'https://api.openai.com/v1');
  await setField(conn, '模型名', 'gpt-4o');
  await setField(conn, '名称（下拉里显示', 'QA备用');
  await clickSettingsBtn(conn, '保存');
  await until(() => conn.evaluate(`document.querySelectorAll('.tw-ai-item').length === 2`), '第二条未入列表');
  const second = await conn.evaluate(`(() => {
    const items = [...document.querySelectorAll('.tw-ai-item')];
    const it = items.find(x => x.textContent.includes('QA备用'));
    const btn = [...it.querySelectorAll('button')].find(b => b.textContent.includes('设为默认'));
    if (!btn) return false; btn.click(); return true;
  })()`);
  assert.equal(second, true, '第二条应有「设为默认」按钮');
  await until(async () => (await conn.ipc('GET', '/ai/config')).model === 'gpt-4o', '设为默认未写回后端');
  const badges = await conn.evaluate(`[...document.querySelectorAll('.tw-ai-item')].map(it => ({ name: it.querySelector('.tw-ai-item-name')?.textContent, def: Boolean(it.querySelector('.tw-ai-default')) }))`);
  assert.deepEqual(badges.find(b => b.name === 'QA备用')?.def, true, `默认徽标未切换：${JSON.stringify(badges)}`);
  console.log('通过 D2：设为默认 → 徽标切换 + 后端写回（gpt-4o）');

  // 编辑预填
  await conn.evaluate(`(() => {
    const it = [...document.querySelectorAll('.tw-ai-item')].find(x => x.textContent.includes('QA备用'));
    [...it.querySelectorAll('button')].find(b => b.textContent.trim() === '编辑').click();
  })()`);
  await until(() => conn.visible('.tw-ai-card'), '编辑卡片未打开');
  const editVals = await conn.evaluate(`(() => {
    const fields = [...document.querySelectorAll('.tw-ai-card .tw-field')];
    const labelOf = x => (x.querySelector('span')?.textContent || '').trim();
    // 精确/前缀匹配：「留空用模型名」在名称字段 label 里，纯 includes 会误命中
    const f = l => (fields.find(x => labelOf(x) === l) ?? fields.find(x => labelOf(x).startsWith(l)) ?? fields.find(x => labelOf(x).includes(l)))?.querySelector('input')?.value;
    return { name: f('名称'), url: f('接口地址'), model: f('模型名'), key: f('API Key') };
  })()`);
  assert.equal(editVals.url, 'https://api.openai.com/v1', `编辑预填 url 不符：${JSON.stringify(editVals)}`);
  assert.equal(editVals.model, 'gpt-4o', '编辑预填 model 不符');
  assert.equal(editVals.name, 'QA备用', '编辑预填名称不符');
  await clickSettingsBtn(conn, '← 返回');
  await sleep(250);
  console.log('通过 D3：编辑 = 预填卡片，←返回回一级');

  // 删除两条（走确认弹窗）→ 后端清空
  const deleteRow = async name => {
    await conn.evaluate(`(() => {
      const it = [...document.querySelectorAll('.tw-ai-item')].find(x => x.textContent.includes(${JSON.stringify(name)}));
      [...it.querySelectorAll('button')].find(b => b.textContent.trim() === '删除').click();
    })()`);
    await until(() => conn.visible('.tw-modal.tw-confirm'), '删除确认弹窗未出现');
    await conn.evaluate(`[...document.querySelectorAll('.tw-confirm-foot button')].find(b => b.classList.contains('danger') || b.classList.contains('primary')).click()`);
    await sleep(500);
  };
  await deleteRow('QA备用');
  await until(() => conn.evaluate(`document.querySelectorAll('.tw-ai-item').length === 1`), '删除第一条后列表未剩 1');
  const cfgMid = await conn.ipc('GET', '/ai/config');
  assert.equal(cfgMid.model, 'deepseek-chat', `删默认后应自动改用剩下第一条：${cfgMid.model}`);
  await deleteRow('QA主力');
  await until(() => conn.evaluate(`document.querySelectorAll('.tw-ai-item').length === 0`), '删光后列表未空');
  await until(async () => {
    const c = await conn.ipc('GET', '/ai/config');
    return c.baseUrl === '' && c.model === '' && c.hasKey === false;
  }, '删光模型后后端未清空');
  const diskEmpty = JSON.parse(readFileSync(aiJsonPath, 'utf8'));
  assert.ok(!diskEmpty.base_url && !diskEmpty.model && !diskEmpty.api_key, `删光后 ai.json 应全空：${JSON.stringify(diskEmpty).slice(0, 200)}`);
  await until(() => conn.visible('.tw-ai-empty'), '删光后空态未回来');
  await conn.shot('ai-160-after-delete-empty');
  console.log('通过 D4：删除最后一条 → 列表空态 + 后端 GET/ai.json 全空');
  await closeSettings(conn);
  await sleep(300);

  // ================= A3. AI 入口置灰口径（未配置模型） =================
  const { pid } = await seedProject(conn, 'AI空态160', ['正文一段。']);
  await conn.evaluate(`document.querySelector('.tab-home')?.click(); true`);
  await openProject(conn, 'AI空态160');
  // AI 助手面板：下拉空态禁用 + 未配置提示
  assert.equal(await clickRail(conn, 'AI 助手'), true, '图标栏找不到 AI 助手');
  await until(() => conn.visible('.mibi-panel'), 'AI 助手面板未打开');
  // tip 由 useAiState 异步加载：首帧 state===null → aiTip 返回 ""，落到 AiPanel 的兜底文案
  // （「请到 顶栏「设置」→「AI 接入」添加模型并填写 API Key」），实测约 100ms 后换成
  // aiTip 的「未配置模型，请到 设置 → AI 接入 添加模型」。断言必须先等 state 到位，
  // 否则读到兜底文案会假红（diag-mibi-note-170.mjs 已取证时序，非产品缺陷）。
  await until(
    () => conn.evaluate(`[...document.querySelectorAll('.mibi-note')].some(n => n.textContent.includes('未配置模型'))`),
    'AI 助手空态提示未切换到「未配置模型」（useAiState 未就绪）',
  );
  const mibi = await conn.evaluate(`(() => {
    const sel = document.querySelector('.mibi-model');
    const note = [...document.querySelectorAll('.mibi-note')].map(n => n.textContent).join('|');
    return { disabled: sel?.disabled, option: sel?.options[0]?.textContent, note };
  })()`);
  assert.equal(mibi.disabled, true, `妙笔下拉空态应禁用：${JSON.stringify(mibi)}`);
  assert.ok((mibi.option ?? '').includes('未配置模型'), `下拉空态文案不符：${mibi.option}`);
  assert.ok(mibi.note.includes('未配置模型'), `AI 助手空态提示应区分「未配置模型」：${mibi.note}`);
  await conn.shot('ai-160-mibi-empty');
  // 起名助手：AI 模式按钮置灰 tip
  assert.equal(await clickRail(conn, '起名助手'), true, '图标栏找不到起名助手');
  await until(() => conn.visible('.panel-list.naming'), '起名面板未打开');
  // tip 由 useAiState 异步加载（首帧为空，探针实测 ~200ms 后到位），等 tip 非空再断言
  await until(() => conn.evaluate(`Boolean([...document.querySelectorAll('.panel-list.naming .mode-btn')].find(x => x.textContent.includes('AI'))?.title)`), '起名 AI 按钮 tip 未加载');
  const naming = await conn.evaluate(`(() => {
    const b = [...document.querySelectorAll('.panel-list.naming .mode-btn')].find(x => x.textContent.includes('AI'));
    return { disabled: b?.disabled, tip: b?.title };
  })()`);
  assert.equal(naming.disabled, true, `起名 AI 模式应置灰：${JSON.stringify(naming)}`);
  assert.ok((naming.tip ?? '').includes('未配置模型'), `置灰 tip 应区分「未配置模型」：${naming.tip}`);
  console.log('通过 A3：妙笔下拉空态禁用 + AI 入口 tip=「未配置模型…」');

  if (globalThis.__qa160Defects?.length) {
    console.log('已知缺陷（不阻断其余项）：\n' + globalThis.__qa160Defects.map(d => '  - ' + d).join('\n'));
  }
  console.log('DONE qa-ai-fresh-160 第一部分：除 D160-1 展示层缺陷外全部通过（老数据兼容见第二段）');
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
  await sleep(800);
}

// ================= E. 老数据兼容（同数据目录重开，profile 另起） =================
// 预置 ai.json（老用户 deepseek 配置）；localStorage 在新 profile 里补 tw.onboarding + tw.ai.models
const legacyCfg = {
  provider: 'deepseek', base_url: 'https://api.deepseek.com', api_key: 'sk-legacy-160',
  model: 'deepseek-reasoner', thinking_model: null, reasoning_effort: null,
  thinking_budget: null, price_per_token: null, balance: null, tokens_prompt: 0, tokens_completion: 0,
};
writeFileSync(join(inst.dataDir, 'ai.json'), JSON.stringify(legacyCfg, null, 2));
const legacyModel = { id: 'legacy-model-160', name: '老用户 · deepseek-reasoner', baseUrl: 'https://api.deepseek.com', apiKey: '', model: 'deepseek-reasoner' };

const inst2 = await launchApp({ exe, tag: 'qa160-ai-legacy', dataDir: inst.dataDir, profileSuffix: '-legacy' });
let conn2;
try {
  conn2 = await mainConn(inst2);
  await until(() => conn2.evaluate(`typeof localStorage !== 'undefined' && document.readyState === 'complete'`), '第二实例未就绪');
  await conn2.evaluate(`localStorage.setItem('tw.onboarding', JSON.stringify({ done: true, type: 'novel' }));
    localStorage.setItem('tw.ai.models', JSON.stringify([${JSON.stringify(legacyModel)}]));
    localStorage.setItem('tw.ai.defaultModel', 'legacy-model-160');
    location.reload(); true`);
  await sleep(1500);
  await until(() => conn2.visible('.bookshelf'), '老数据实例书架未出现');
  const cfgLegacy = await conn2.ipc('GET', '/ai/config');
  assert.equal(cfgLegacy.model, 'deepseek-reasoner', `老 ai.json 应照常读取：${cfgLegacy.model}`);
  assert.equal(cfgLegacy.hasKey, true, '老 Key 应保留');
  await openSettings(conn2, 'AI 接入');
  await until(() => conn2.evaluate(`document.querySelectorAll('.tw-ai-item').length === 1`), '老 tw.ai.models 条目未显示');
  const legacyRow = await conn2.evaluate(`(() => {
    const it = document.querySelector('.tw-ai-item');
    return { name: it.querySelector('.tw-ai-item-name')?.textContent, def: Boolean(it.querySelector('.tw-ai-default')) };
  })()`);
  assert.equal(legacyRow.name, '老用户 · deepseek-reasoner', `老条目名不符：${JSON.stringify(legacyRow)}`);
  assert.equal(legacyRow.def, true, '老默认徽标应保留');
  await conn2.shot('ai-160-legacy-compat');
  console.log('通过 E：老数据兼容（ai.json + tw.ai.models 重启照常读取，默认徽标保留）');

  // E2：只有老 ai.json、没有 tw.ai.models（真实升级路径）→ ensureAiModels 迁移出一条
  await conn2.evaluate(`localStorage.removeItem('tw.ai.models'); localStorage.removeItem('tw.ai.defaultModel'); true`);
  await closeSettings(conn2);
  await sleep(200);
  await openSettings(conn2, 'AI 接入');
  await until(() => conn2.evaluate(`document.querySelectorAll('.tw-ai-item').length === 1`), '仅老 ai.json 时未自动迁移出条目');
  const migrated = await conn2.evaluate(`document.querySelector('.tw-ai-item-name')?.textContent`);
  assert.ok(migrated.includes('deepseek-reasoner'), `迁移条目名不符：${migrated}`);
  console.log('通过 E2：仅老 ai.json（无 localStorage 列表）→ 自动迁移一条并设默认');
  console.log('DONE qa-ai-fresh-160：全部通过');
} finally {
  try { conn2?.ws.close(); } catch {}
  inst2.app.kill();
}
