// QA 独立兼容性回归（1.2.0 取消单章目标覆盖）：
// 不复用工程师造过的数据 —— 自建临时双隔离库（TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER），
// 用 node:sqlite 把旧库 documents.goal_words 造成非 NULL（模拟 1.1.x 用户设置过单章目标），
// 再起 release 便携 exe + CDP 验证：
//   1) 底部「字数 X / Y」按全局目标显示（旧单章值被无视）；
//   2) 字数是纯显示 span，点击不弹任何弹窗；
//   3) 设置 → 写作无逐章覆盖列表 / 无「单章可覆盖」文案；
//   4) 改全局目标后底部字数与进度条即时跟随；
//   5) 旧 goal_words 值在库中原样保留（只增不改，不删数据）。
//
// 用法：node tests/qa-legacy-goal-compat.mjs [exe 路径]
// 默认 exe：release/portable-1.2.0/TaleWeaver.exe（验证发布产物本身）
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

const EXE = resolve(process.argv[2] ?? 'release/portable-1.2.0/TaleWeaver.exe');
const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa-compat-'));

async function freePort() {
  const probe = createServer();
  await new Promise((ok, no) => probe.listen(0, '127.0.0.1', ok).once('error', no));
  const port = probe.address().port;
  await new Promise(ok => probe.close(ok));
  return port;
}

// 启动一次隔离实例，返回 { evaluate, send, stop }
async function launch() {
  const port = await freePort();
  const app = spawn(EXE, [], {
    windowsHide: true,
    env: { ...process.env,
      TALEWEAVER_DATA_DIR: join(temporary, 'projects'),
      WEBVIEW2_USER_DATA_FOLDER: join(temporary, 'profile'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}` },
  });
  let launchError;
  app.on('error', error => { launchError = error; });
  const until = async (read, message, timeout = 20000) => {
    const end = Date.now() + timeout;
    let last;
    while (Date.now() < end) {
      try { const value = await read(); if (value) return value; } catch (error) { last = error; }
      await sleep(120);
    }
    throw new Error(`${message}${last ? `: ${last.message}` : ''}`);
  };
  const target = await until(async () => {
    if (launchError) throw launchError;
    if (app.exitCode !== null) throw new Error(`应用退出 ${app.exitCode}`);
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return list.find(item => item.type === 'page' && item.webSocketDebuggerUrl);
  }, '无法连接隔离窗口', 30000);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, no) => {
    socket.addEventListener('open', ok, { once: true });
    socket.addEventListener('error', no, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  const errors = [];
  socket.onmessage = event => {
    const packet = JSON.parse(event.data);
    if (packet.method === 'Runtime.exceptionThrown') errors.push(packet.params.exceptionDetails);
    if (!packet.id || !pending.has(packet.id)) return;
    const { resolve: ok, reject: no } = pending.get(packet.id);
    pending.delete(packet.id);
    if (packet.error) no(new Error(packet.error.message)); else ok(packet.result);
  };
  const send = (method, params = {}) => new Promise((ok, no) => {
    const id = ++seq;
    pending.set(id, { resolve: ok, reject: no });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  await send('Runtime.enable');
  await send('Page.bringToFront');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  return {
    evaluate, send, until, errors,
    stop: async () => {
      socket.close();
      if (app.exitCode === null) app.kill();
      await sleep(700);
    },
  };
}

// —— 通用 UI 小工具（与 desktop-smoke 同款只读观测手法）——
const raw = JSON.stringify;
const el = selector => `document.querySelector(${raw(selector)})`;
const helpers = session => {
  const { evaluate, until } = session;
  const text = selector => evaluate(`${el(selector)}?.textContent ?? ''`);
  const visible = selector => evaluate(`Boolean(${el(selector)}?.getClientRects().length)`);
  return {
    text, visible,
    waitVisible: selector => until(() => visible(selector), `界面未显示 ${selector}`),
    waitText: async (selector, expected) => {
      try { await until(async () => (await text(selector)).includes(expected), `缺少 ${expected} 于 ${selector}`); }
      catch (error) { throw new Error(`${error.message}，实际「${await text(selector)}」`); }
    },
    buttonText: async (container, label) => {
      const clicked = await evaluate(`(() => {
        const button = [...document.querySelectorAll(${raw(`${container} button`)})]
          .find(item => item.textContent.trim() === ${raw(label)} && item.getClientRects().length);
        if (!button) return false; button.click(); return true;
      })()`);
      assert.equal(clicked, true, `找不到按钮 ${label}`);
    },
    reactFill: (selector, value) => evaluate(`(() => {
      const input = ${el(selector)};
      const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, ${raw(value)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return input.value;
    })()`),
    modalButton: (heading, label) => evaluate(`(() => {
      const modal = [...document.querySelectorAll('.modal-mask .modal')]
        .find(item => item.querySelector('h2')?.textContent.trim() === ${raw(heading)});
      const button = modal && [...modal.querySelectorAll('button')].find(item => item.textContent.trim() === ${raw(label)});
      if (!button) return false; button.click(); return true;
    })()`),
  };
};

let success = false;
try {
  // —— 阶段 A：全新隔离库建作品 + 写正文（模拟用户日常数据）——
  {
    const session = await launch();
    const ui = helpers(session);
    try {
      await ui.waitVisible('.onboarding');
      await ui.buttonText('.onboarding-actions', '开始创作');
      await ui.waitVisible('.bookshelf');
      await ui.buttonText('.shelf-header-ops', '＋ 新建作品');
      await ui.reactFill('.modal-form label:first-child input', '旧库兼容验收');
      assert.equal(await ui.modalButton('新建作品', '创建'), true);
      await ui.waitVisible('.editor-content .ProseMirror');
      await session.evaluate(`(() => { const body = document.querySelector('.editor-content .ProseMirror');
        body.focus(); const range = document.createRange();
        range.selectNodeContents(body); range.collapse(false);
        getSelection().removeAllRanges(); getSelection().addRange(range); })()`);
      const inserted = await session.evaluate(`document.execCommand('insertText', false, '旧库兼容正文')`);
      if (!inserted) await session.send('Input.insertText', { text: '旧库兼容正文' });
      await ui.waitText('.word-count', '字数 6 /');
      await session.until(() => session.evaluate("Boolean(document.querySelector('.tab-item.active .tab-dot.saved'))"), '草稿未落盘');
      console.log('阶段 A 通过：隔离库建作品、正文 6 字落盘');
    } finally { await session.stop(); }
  }

  // —— 阶段 B：node:sqlite 造旧数据 —— 单章目标 100（非 NULL，且 ≠ 全局 4000）
  const projectsRoot = join(temporary, 'projects');
  const projectId = readdirSync(projectsRoot).find(name => !name.startsWith('.') && name !== 'config');
  assert.ok(projectId, '找不到作品目录');
  const dbPath = join(projectsRoot, projectId, 'database', 'project.db');
  {
    const db = new DatabaseSync(dbPath);
    const before = db.prepare('SELECT id, goal_words FROM documents').all();
    assert.ok(before.length >= 1, '库里没有章节');
    db.prepare('UPDATE documents SET goal_words = 100').run();
    const after = db.prepare('SELECT goal_words FROM documents').all();
    assert.ok(after.every(row => row.goal_words === 100), 'goal_words 造数失败');
    db.close();
    console.log(`阶段 B 通过：已把 ${after.length} 章的 goal_words 造为 100（模拟 1.1.x 旧数据）`);
  }

  // —— 阶段 C：重启 release exe，验证旧值被无视、一切按全局算 ——
  {
    const session = await launch();
    const ui = helpers(session);
    try {
      // 同 profile 二次启动：tw.tabs / tw.activeTab 会原样恢复上次打开的作品标签
      // （App.tsx 现行设计），直接进写作窗；若恢复失败落到书架则从书架打开。
      await session.until(async () =>
        await ui.visible('.editor-content .ProseMirror') || await ui.visible('.bookshelf'), '既无写作窗也无书架');
      if (await ui.visible('.bookshelf')) {
        await session.evaluate(`[...document.querySelectorAll('.shelf-card')]
          .find(item => item.textContent.includes('旧库兼容验收')).click()`);
      }
      await ui.waitVisible('.editor-content .ProseMirror');
      await ui.waitText('.tab-item.active .tab-title', '旧库兼容验收');
      // 1) 字数分母 = 全局 4000，而非旧单章 100
      await ui.waitText('.word-count', '字数 6 / 4000');
      assert.equal(await session.evaluate(`${el('.word-count')}?.tagName`), 'SPAN', '字数应为纯显示 span');
      // 2) 点击字数不弹任何弹窗
      await session.evaluate(`${el('.word-count')}.click()`);
      await sleep(300);
      assert.equal(await ui.visible('.modal-mask'), false, '点击字数不应弹出弹窗');
      // 3) 进度按全局：6/4000 = 0.15%，low 档
      assert.equal(await session.evaluate("document.querySelector('.status-bar .progress')?.classList.contains('low')"), true);
      const pct = await session.evaluate("parseFloat(document.querySelector('.progress-fill').style.width)");
      assert.ok(Math.abs(pct - 0.15) < 0.05, `进度应按全局 4000 算（实际 ${pct}%）`);
      // 4) 设置 → 写作：无逐章列表、无「单章可覆盖」，全局输入仍是 4000
      await session.evaluate(`[...document.querySelectorAll('button.tb')].find(button => button.title === '设置').click()`);
      await ui.waitVisible('.tw-settings');
      await session.evaluate(`[...document.querySelectorAll('.tw-settings-tab')].find(button => button.textContent.trim() === '写作').click()`);
      assert.equal(await session.evaluate("Boolean(document.querySelector('.tw-goal-list'))"), false, '不应有逐章列表');
      assert.equal(await session.evaluate("document.querySelector('.tw-settings-content')?.textContent.includes('单章可覆盖')"), false);
      const goalValue = await session.evaluate(`(() => {
        const row = [...document.querySelectorAll('.tw-settings-content .tw-row')]
          .find(item => item.querySelector('.tw-row-label')?.textContent === '目标字数');
        if (!row) return null;
        row.querySelector('input').classList.add('tw-qa-goal');
        return row.querySelector('input').value;
      })()`);
      assert.equal(goalValue, '4000', '全局目标输入应为默认 4000（不受旧单章值影响）');
      // 5) 改全局 200：字数与进度即时跟随（6/200 = 3%）
      await ui.reactFill('.tw-qa-goal', '200');
      await ui.waitText('.word-count', '字数 6 / 200');
      await session.until(async () => Math.abs(await session.evaluate("parseFloat(document.querySelector('.progress-fill').style.width)") - 3) < 0.3, '进度未跟随新全局 200');
      await session.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
      assert.equal(session.errors.length, 0, JSON.stringify(session.errors));
      console.log('阶段 C 通过：旧单章值被无视（6/4000）、点击无弹窗、设置无逐章列表、改全局即时跟随（6/200）');
    } finally { await session.stop(); }
  }

  // —— 阶段 D：旧 goal_words 值原样保留（只增不改、不删数据）——
  {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT goal_words FROM documents').all();
    assert.ok(rows.every(row => row.goal_words === 100), `旧值应原样保留，实际 ${JSON.stringify(rows)}`);
    db.close();
    console.log('阶段 D 通过：库中 goal_words 仍为 100，未被删改（回退旧版仍可读）');
  }
  success = true;
  console.log('QA 独立兼容性回归：全部通过');
} finally {
  const isolated = relative(resolve(tmpdir()), resolve(temporary));
  if (success && /^taleweaver-qa-compat-[^\\/]+$/.test(isolated)) {
    try { rmSync(temporary, { recursive: true, force: true }); console.log('临时隔离目录已清理'); }
    catch { console.error(`临时目录清理失败（WebView 可能仍占用）：${temporary}`); }
  } else console.error(`保留隔离测试目录用于检查：${temporary}`);
}
