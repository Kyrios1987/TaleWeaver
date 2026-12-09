// 取证探针：起名助手 AI 按钮置灰 tip 是否为异步加载竞态（qa-ai-fresh A3 断言失败复查）。
// 全新空配置实例 → 开作品 → 开起名面板 → 每 200ms 采样 tip，共 5s，打印时间线。
import { resolve } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject, clickRail, until, sleep, defaultExe,
} from './qa-160-lib.mjs';

const exe = resolve(process.argv[2] ?? defaultExe);
const inst = await launchApp({ exe, tag: 'probe-naming' });
let conn;
try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  await seedProject(conn, '探针160', ['正文一段。']);
  await conn.evaluate(`document.querySelector('.tab-home')?.click(); true`);
  await openProject(conn, '探针160');
  await clickRail(conn, '起名助手');
  await until(() => conn.visible('.panel-list.naming'), '起名面板未打开');
  for (let i = 0; i < 25; i++) {
    const s = await conn.evaluate(`(() => {
      const b = [...document.querySelectorAll('.panel-list.naming .mode-btn')].find(x => x.textContent.includes('AI'));
      return { disabled: b?.disabled, tip: b?.title };
    })()`);
    console.log(`t=${i * 200}ms`, JSON.stringify(s));
    if (s.tip) break;
    await sleep(200);
  }
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
}