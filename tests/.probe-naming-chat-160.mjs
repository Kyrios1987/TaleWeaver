// 取证探针：起名助手 AI 生成为何 hook invoke 抓不到 /ai/chat（qa-ui-misc #7b 失败复查）。
// 同时挂 __TAURI_INTERNALS__.invoke 与 __TAURI__.core.invoke 两层 hook，打印所有调用与按钮/错误状态。
import { resolve } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject,
  clickRail, openSettings, closeSettings, clickSettingsBtn, setField, setInput, until, sleep, defaultExe,
} from './qa-160-lib.mjs';

const exe = resolve(process.argv[2] ?? defaultExe);
const inst = await launchApp({ exe, tag: 'probe-chat' });
let conn;
try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  await seedProject(conn, '探针聊天160', ['正文一段。']);
  await conn.evaluate(`document.querySelector('.tab-home')?.click(); true`);
  await openProject(conn, '探针聊天160');
  // 配模型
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

  await clickRail(conn, '起名助手');
  await until(() => conn.visible('.panel-list.naming'), '起名面板未打开');
  // AI 模式按钮可用性由 useAiState 异步加载，等 enabled 再点（否则点击无效）
  await until(() => conn.evaluate(`(() => {
    const b = [...document.querySelectorAll('.panel-list.naming .mode-btn')].find(x => x.textContent.includes('AI'));
    return b && !b.disabled;
  })()`), 'AI 模式按钮一直置灰', 15000);
  const tipBefore = await conn.evaluate(`[...document.querySelectorAll('.panel-list.naming .mode-btn')].find(x => x.textContent.includes('AI'))?.title`);
  console.log('AI 模式按钮已可点，title=', tipBefore);
  await conn.evaluate(`[...document.querySelectorAll('.panel-list.naming .mode-btn')].find(x => x.textContent.includes('AI')).click()`);
  await until(() => conn.visible('.panel-list.naming .naming-spec'), '风格输入未出现');

  // fetch hook：Tauri v2 走 custom protocol fetch（ipc://localhost），不经过可替换的 invoke 属性。
  // 拦 /ai/chat 请求：记录 body、返回假响应；其余请求放行。
  const hooked = await conn.evaluate(`(() => {
    window.__qaChatBodies = [];
    window.__qaFetchUrls = [];
    const origFetch = window.fetch.bind(window);
    window.fetch = async function (input, init) {
      const url = typeof input === 'string' ? input : input.url;
      window.__qaFetchUrls.push(String(url).slice(0, 60));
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
        const resp = { content: '霜刃\\n雪吟\\n寒枝', usage: {} };
        // Tauri IPC 协议：必须带 Tauri-Response: ok 头，否则走 error 回调
        return new Response(JSON.stringify(resp), { status: 200, headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' } });
      }
      return origFetch(input, init);
    };
    return { fetchHooked: true };
  })()`);
  console.log('hook 安装：', JSON.stringify(hooked));

  await setInput(conn, '.panel-list.naming .naming-spec textarea', '古风仙侠，带霜雪意象，2-3 字');
  await sleep(200);
  const btnState = await conn.evaluate(`(() => {
    const b = [...document.querySelectorAll('.panel-list.naming button')].find(x => x.textContent.includes('AI 生成') || x.textContent.includes('生成中'));
    return { text: b?.textContent, disabled: b?.disabled, title: b?.title };
  })()`);
  console.log('生成按钮状态：', JSON.stringify(btnState));
  const clicked = await conn.evaluate(`(() => {
    const b = [...document.querySelectorAll('.panel-list.naming button')].find(x => x.textContent.includes('AI 生成'));
    if (!b) return false; b.click(); return true;
  })()`);
  console.log('点击结果：', clicked);
  await sleep(2500);
  const after = await conn.evaluate(`(() => ({
    fetchUrls: window.__qaFetchUrls.slice(-8),
    chats: window.__qaChatBodies,
    error: document.querySelector('.panel-list.naming .form-error')?.textContent ?? '',
    chips: document.querySelectorAll('.panel-list.naming .name-chip').length,
    btn: [...document.querySelectorAll('.panel-list.naming button')].find(x => x.textContent.includes('AI 生成') || x.textContent.includes('生成中'))?.textContent,
  }))()`);
  console.log('点击后：', JSON.stringify(after, null, 2));
  await conn.shot('probe-naming-chat-160');
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
}