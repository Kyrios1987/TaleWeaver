// 诊断：AI 助手面板空态提示的时序与重复渲染（qa-ai-fresh-160 第 A3 段红灯定性用）
// 结论用途：判断「mibi-note 不含未配置模型」是产品缺陷还是脚本时序竞态。
import { join } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, seedProject, openProject,
  clickRail, until, sleep, buildExe,
} from './qa-160-lib.mjs';

const inst = await launchApp({ exe: buildExe, tag: 'diag-mibi-note' });
let conn;
try {
  conn = await mainConn(inst);
  await readyBookshelf(conn);
  const { pid } = await seedProject(conn, '空态探针', ['正文。']);
  await conn.evaluate(`document.querySelector('.tab-home')?.click(); true`);
  await openProject(conn, '空态探针');
  if (!(await clickRail(conn, 'AI 助手'))) throw new Error('图标栏找不到 AI 助手');

  const readNotes = () => conn.evaluate(`(() => {
    const notes = [...document.querySelectorAll('.mibi-note')];
    return {
      count: notes.length,
      texts: notes.map(n => n.textContent),
      selDisabled: document.querySelector('.mibi-model')?.disabled,
      selOption: document.querySelector('.mibi-model')?.options[0]?.textContent,
    };
  })()`);

  // 打开后立刻读（模拟 qa-ai-fresh-160 当前断言时机）
  await until(() => conn.visible('.mibi-panel'), '面板未出现');
  const t0 = await readNotes();
  console.log('T+0（面板刚可见）：', JSON.stringify(t0));

  // 逐 100ms 采样 2.5s，看提示何时变成「未配置模型」以及是否出现两条重复提示
  for (let i = 1; i <= 25; i++) {
    await sleep(100);
    const r = await readNotes();
    const hasModel = r.texts.some(t => t.includes('未配置模型'));
    console.log(`T+${i * 100}ms count=${r.count} hasModel=${hasModel} texts=${JSON.stringify(r.texts)}`);
    if (hasModel && r.count >= 2) break;
  }
  await conn.shot('diag-mibi-note');
  await conn.ipc('GET', `/projects/${pid}`);
} finally {
  try { conn?.ws.close(); } catch {}
  inst.app.kill();
  await sleep(600);
}