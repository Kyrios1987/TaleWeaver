import { launchApp, mainConn, readyBookshelf, seedProject, openProject, clickRail, openSettings, closeSettings, clickSettingsBtn, setFieldVerified, until, sleep } from './qa-160-lib.mjs';
const inst = await launchApp({ tag: 'qa160-statedbg' });
let conn;
try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  // 模拟主脚本流程：先加模型再删光
  await openSettings(conn, 'AI 接入');
  await clickSettingsBtn(conn, '＋ 添加模型');
  await until(() => conn.visible('.tw-ai-card'), '卡片未开');
  await setFieldVerified(conn, '接口地址', 'https://api.deepseek.com');
  await setFieldVerified(conn, '模型名', 'deepseek-chat');
  await setFieldVerified(conn, 'API Key', 'sk-x');
  await clickSettingsBtn(conn, '保存');
  await until(() => conn.evaluate(`document.querySelectorAll('.tw-ai-item').length === 1`), '未保存');
  await conn.evaluate(`[...document.querySelectorAll('.tw-ai-item button')].find(b => b.textContent.trim() === '删除').click()`);
  await until(() => conn.visible('.tw-modal.tw-confirm'), '确认未出');
  await conn.evaluate(`[...document.querySelectorAll('.tw-confirm-foot button')].find(b => b.classList.contains('danger') || b.classList.contains('primary')).click()`);
  await sleep(800);
  const cfg = await conn.ipc('GET', '/ai/config');
  console.log('删光后 GET /ai/config:', JSON.stringify({ baseUrl: cfg.baseUrl, model: cfg.model, hasKey: cfg.hasKey }));
  await closeSettings(conn);
  const { pid } = await seedProject(conn, '状态dbg', ['x']);
  await conn.evaluate(`document.querySelector('.tab-home')?.click(); true`);
  await openProject(conn, '状态dbg');
  await clickRail(conn, 'AI 助手');
  await until(() => conn.visible('.mibi-panel'), '面板未开');
  await sleep(2000);
  const st = await conn.evaluate(`(() => {
    const note = [...document.querySelectorAll('.mibi-note')].map(n => n.textContent).join('|');
    const sel = document.querySelector('.mibi-model');
    return { note, disabled: sel?.disabled, option: sel?.options[0]?.textContent };
  })()`);
  console.log('mibi 状态:', JSON.stringify(st));
  const plugins = await conn.ipc('GET', '/plugins/state');
  console.log('plugins:', JSON.stringify(plugins));
} finally { try { conn?.ws.close(); } catch {}; inst.app.kill(); }
