// QA 诊断（一次性）：场景 b 反写失败取证 —— hook invoke 记录 save_work /
// load_work / load_revision 的参数、结果与耗时，确认「恢复落盘后被在途
// 防抖保存反写」还是「恢复 saveWork 本身失败（Stale）」。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const temporary = mkdtempSync(join(tmpdir(), 'taleweaver-qa-race-'));
const probe = createServer();
await new Promise((res, rej) => probe.listen(0, '127.0.0.1', res).once('error', rej));
const port = probe.address().port;
await new Promise(res => probe.close(res));
const app = spawn(resolve(process.argv[2] ?? 'src-tauri/target/release/taleweaver.exe'), [], {
  windowsHide: true,
  env: { ...process.env, TALEWEAVER_DATA_DIR: join(temporary, 'projects'),
    WEBVIEW2_USER_DATA_FOLDER: join(temporary, 'profile'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}` },
});

async function until(read, message, timeout = 20000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const value = await read(); if (value) return value; } catch (e) { last = e; }
    await sleep(100);
  }
  throw new Error(`${message}${last ? `: ${last.message}` : ''}`);
}

let socket;
let success = false;
try {
  const target = await until(async () => {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await r.json()).find(i => i.type === 'page' && i.webSocketDebuggerUrl);
  }, '连不上窗口', 25000);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { socket.addEventListener('open', res, { once: true }); socket.addEventListener('error', rej, { once: true }); });
  let seq = 0; const pending = new Map();
  socket.onmessage = ev => {
    const p = JSON.parse(ev.data);
    if (!p.id || !pending.has(p.id)) return;
    const { resolve: r, reject } = pending.get(p.id); pending.delete(p.id);
    if (p.error) reject(new Error(p.error.message)); else r(p.result);
  };
  const send = (m, params = {}) => new Promise((r, rej) => { const id = ++seq; pending.set(id, { resolve: r, reject: rej }); socket.send(JSON.stringify({ id, method: m, params })); });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const raw = JSON.stringify;
  const el = s => `document.querySelector(${raw(s)})`;
  const text = s => evaluate(`${el(s)}?.textContent ?? ''`);
  const visible = s => evaluate(`Boolean(${el(s)}?.getClientRects().length)`);
  const waitVisible = s => until(() => visible(s), `未显示 ${s}`);
  const waitGone = s => until(async () => !(await visible(s)), `未隐藏 ${s}`);
  const buttonText = async (c, l) => assert.equal(await evaluate(`(() => { const b = [...document.querySelectorAll(${raw(`${c} button`)})].find(x => x.textContent.trim() === ${raw(l)} && x.getClientRects().length); if (!b) return false; b.click(); return true; })()`), true, `找不到 ${l}`);
  const reactFill = (s, v) => evaluate(`(() => { const i = ${el(s)}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${raw(v)}); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const modalButton = (h, l) => evaluate(`(() => { const m = [...document.querySelectorAll('.modal-mask .modal')].find(x => x.querySelector('h2')?.textContent.trim() === ${raw(h)}); const b = m && [...m.querySelectorAll('button')].find(x => x.textContent.trim() === ${raw(l)}); if (!b) return false; b.click(); return true; })()`);
  const type = async v => { if (!(await evaluate(`document.execCommand('insertText', false, ${raw(v)})`))) await send('Input.insertText', { text: v }); };
  const focusEnd = () => evaluate(`(() => { const b = document.querySelector('.editor-content .ProseMirror'); b.focus();
    const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT); let t = null; while (w.nextNode()) t = w.currentNode;
    const r = document.createRange(); if (t) { r.setStart(t, t.length); r.collapse(true); } else { r.selectNodeContents(b); r.collapse(false); }
    getSelection().removeAllRanges(); getSelection().addRange(r); })()`);
  const editorText = () => text('.editor-content .ProseMirror');
  const waitEditorText = e => until(async () => (await editorText()).includes(e), `缺 ${e}`);
  const docRow = l => evaluate(`(() => { const r = [...document.querySelectorAll('.tree-doc')].find(x => x.querySelector('.tree-doc-name')?.textContent === ${raw(l)}); if (!r) return false; r.click(); return true; })()`);
  const waitChapter = n => until(async () => (await text('.tree-doc.active .tree-doc-name')) === n && await visible('.editor-content .ProseMirror'), `未切到 ${n}`);
  const waitSaved = () => until(() => evaluate("Boolean(document.querySelector('.tab-item.active .tab-dot.saved'))"), '未落盘');
  const commitVersion = async name => {
    await evaluate(`[...document.querySelectorAll('button.tb')].find(b => b.title.startsWith('定稿')).click()`);
    await waitVisible('.modal-mask');
    await reactFill('.modal-mask .modal label input', name);
    assert.equal(await modalButton('定稿', '定稿'), true);
    await waitGone('.modal-mask');
  };

  await send('Runtime.enable');
  await send('Page.bringToFront');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  // 全量 invoke 日志（带时间戳、耗时、save_work 的 generation 与正文文本摘要）
  const WV_HOOK_RESULT = await evaluate(`(() => {
    try {
    window.__log = [];
    window.__consoleErrors = [];
    const oe = console.error.bind(console);
    console.error = (...a) => { window.__consoleErrors.push(a.map(String).join(' ').slice(0, 500)); oe(...a); };
    // internals 会被运行时整体替换，直包必丢。改拦 chrome.webview.postMessage
    // （实例自有属性，Tauri IPC 的必经之路），发送帧 + message 回调帧配对。
    const wv = window.chrome?.webview;
    window.__wvHookTried = Boolean(wv);
    if (wv && !wv.__qaWrapped) {
      const origPost = wv.postMessage.bind(wv);
      window.__reqById = new Map();
      const textsOf = v => { const out = []; const walk = x => { if (!x || typeof x !== 'object') return; if (typeof x.text === 'string') out.push(x.text); for (const y of Object.values(x)) walk(y); }; walk(v); return out.join('|').slice(0, 120); };
      window.__frames = [];
      wv.postMessage = function (payload) {
        try {
          const s = typeof payload === 'string' ? payload : (payload?.toString?.() ?? '');
          window.__frames.push({ t: Math.round(performance.now()), kind: typeof payload, head: s.slice(0, 160) });
          const msg = JSON.parse(s);
          const cmd = msg?.cmd ?? msg?.payload?.cmd;
          if (cmd === 'project_request') {
            const args = msg.args ?? msg.payload?.args ?? {};
            const body = args.body ?? {};
            const rec = { t: Math.round(performance.now()), method: args.method,
              path: String(args.path ?? '').replace(/\\/projects\\/[0-9a-f-]+/, '').slice(0, 80),
              gen: body.generation ?? null };
            if (args.method === 'PUT' && /\\/work$/.test(String(args.path ?? ''))) {
              rec.text = textsOf(body.document);
            }
            window.__reqById.set(String(msg.id ?? msg.callback), rec);
            window.__log.push(rec);
          }
        } catch (e) { /* 非 JSON 帧忽略 */ }
        return origPost(payload);
      };
      wv.addEventListener('message', ev => {
        try {
          const d = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
          const rec = window.__reqById.get(String(d?.id ?? d?.callback ?? ''));
          if (rec) {
            rec.ms = Math.round(performance.now() - rec.t);
            const p = d?.payload ?? d;
            rec.ok = !(p && p.error !== undefined && p.error !== null);
            if (p?.error) rec.error = JSON.stringify(p.error).slice(0, 200);
            if (rec.text !== undefined) rec.newGen = p?.value?.generation ?? p?.generation ?? null;
          }
        } catch (e) { /* 忽略 */ }
      });
      // Tauri 2 在 Windows 走 fetch 自定义协议 ipc://localhost（非 postMessage）
      if (!window.__fetchWrapped) {
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : input?.url ?? '';
          if (String(url).startsWith('ipc:') || String(url).includes('ipc.localhost')) {
            try {
              let headers = {};
              const h = init?.headers;
              if (h) { if (typeof h.forEach === 'function' && !Array.isArray(h)) { try { h.forEach((v, k) => { headers[k.toLowerCase()] = v; }); } catch { headers = { ...h }; } } else { headers = { ...h }; } }
              const cmd = headers['tauri-command'] ?? null;
              let bodyStr = null;
              const b = init?.body;
              if (typeof b === 'string') bodyStr = b;
              else if (b instanceof ArrayBuffer) bodyStr = new TextDecoder().decode(b);
              else if (ArrayBuffer.isView(b)) bodyStr = new TextDecoder().decode(b);
              const args = bodyStr ? JSON.parse(bodyStr) : {};
              const body = args.body ?? {};
              const rec = { t: Math.round(performance.now()), cmd, method: args.method,
                path: String(args.path ?? '').replace(/\\/projects\\/[0-9a-f-]+/, '').slice(0, 80),
                gen: body.generation ?? null };
              if (args.method === 'PUT' && /\\/work$/.test(String(args.path ?? ''))) {
                rec.text = textsOf(body.document);
              }
              window.__log.push(rec);
              const resp = await origFetch(input, init);
              rec.ms = Math.round(performance.now() - rec.t);
              rec.status = resp.status;
              try {
                const clone = resp.clone();
                const txt = await clone.text();
                rec.ok = resp.ok;
                if (rec.text !== undefined) { try { rec.newGen = JSON.parse(txt)?.generation; } catch {} }
                if (!resp.ok) rec.error = txt.slice(0, 200);
              } catch {}
              return resp;
            } catch (e) { window.__log.push({ fetchErr: String(e).slice(0, 120) }); }
          }
          return origFetch(input, init);
        };
        window.__fetchWrapped = true;
      }
      wv.__qaWrapped = true;
      return 'wrapped';
    }
    return wv ? 'already' : 'no-wv';
    } catch (outer) { return 'OUTER-ERR: ' + String(outer).slice(0, 200); }
  })()`);
  console.log('WV_HOOK_RESULT:', WV_HOOK_RESULT);
  // 关键发现：__TAURI_INTERNALS__ 晚于 bundle 注入（早期 evaluate 时还不存在）。
  // 轮询等它出现后立刻包 invoke（bundle 的 me() 每次动态读 window 属性，包得上）。
  const INVOKE_HOOK = `(() => {
    if (!window.__log) window.__log = [];
    const it = window.__TAURI_INTERNALS__;
    if (!it || !it.invoke) return false;
    if (it.__qaWrapped) return true;
    const orig = it.invoke.bind(it);
    it.invoke = async (cmd, args, options) => {
      console.log('[QA-HOOK] invoke', cmd, args?.method ?? '', String(args?.path ?? '').slice(-40));
      const rec = { cmd, t: Math.round(performance.now()),
        method: args?.method ?? null,
        path: String(args?.path ?? '').replace(/\\/projects\\/[0-9a-f-]+/, '').slice(0, 80),
        gen: args?.body?.generation ?? null };
      const isSave = args?.method === 'PUT' && /\\/work$/.test(String(args?.path ?? ''));
      if (isSave) {
        const texts = []; const walk = v => { if (!v || typeof v !== 'object') return; if (typeof v.text === 'string') texts.push(v.text); for (const x of Object.values(v)) walk(x); };
        walk(args?.body?.document ?? args?.body);
        rec.text = texts.join('|').slice(0, 120);
      }
      if (!window.__log) window.__log = [];
      window.__log.push(rec);
      try { const r = await orig(cmd, args, options); rec.ok = true; rec.ms = Math.round(performance.now() - rec.t);
        if (isSave) rec.newGen = r?.generation;
        return r;
      } catch (e) { rec.ok = false; rec.ms = Math.round(performance.now() - rec.t); rec.error = String(e).slice(0, 200); throw e; }
    };
    it.__qaWrapped = true;
    return true;
  })()`;
  await until(() => evaluate(INVOKE_HOOK), 'invoke hook 未挂上（internals 未出现）', 20000);
  // internals 对象会被整体替换（实测 wrapped 标记丢失）。用 defineProperty
  // 在 window 层拦截 __TAURI_INTERNALS__ 的 setter：每次被赋新对象立即重包。
  await evaluate(`(() => {
    let current = window.__TAURI_INTERNALS__;
    const wrap = it => {
      if (!it || !it.invoke || it.__qaWrapped) return it;
      const orig = it.invoke.bind(it);
      it.invoke = async (cmd, args, options) => {
        const rec = { cmd, t: Math.round(performance.now()),
          method: args?.method ?? null,
          path: String(args?.path ?? '').replace(/\\/projects\\/[0-9a-f-]+/, '').slice(0, 80),
          gen: args?.body?.generation ?? null };
        const isSave = args?.method === 'PUT' && /\\/work$/.test(String(args?.path ?? ''));
        if (isSave) {
          const texts = []; const walk = v => { if (!v || typeof v !== 'object') return; if (typeof v.text === 'string') texts.push(v.text); for (const x of Object.values(v)) walk(x); };
          walk(args?.body?.document ?? args?.body);
          rec.text = texts.join('|').slice(0, 120);
        }
        if (!window.__log) window.__log = [];
        window.__log.push(rec);
        try { const r = await orig(cmd, args, options); rec.ok = true; rec.ms = Math.round(performance.now() - rec.t);
          if (isSave) rec.newGen = r?.generation;
          return r;
        } catch (e) { rec.ok = false; rec.ms = Math.round(performance.now() - rec.t); rec.error = String(e).slice(0, 200); throw e; }
      };
      it.__qaWrapped = true;
      return it;
    };
    current = wrap(current);
    // window 属性不可重定义（WebView2 注入为非可配置）。internals 对象本身
    // 可写：高频轮询发现 invoke 被换回原函数就立即重包（间隔 5ms，足够密）。
    if (!window.__qaGuard) {
      window.__qaGuard = setInterval(() => {
        const it = window.__TAURI_INTERNALS__;
        if (it && it.invoke && !it.__qaWrapped) wrap(it);
      }, 5);
    }
    return true;
  })()`);
  console.log('hook 已挂:', JSON.stringify(await evaluate(`({
    invokeHead: String(window.__TAURI_INTERNALS__.invoke).slice(0, 60),
  })`)));
  // hook 代码作为字符串每次注入时重新执行（切章/重渲染可能重置 window 属性）
  // __TAURI_INTERNALS__ 会被运行时重置（实测直调也拦不到），改用原型级
  // postMessage 拦截：invoke 底层经 window.chrome.webview.postMessage 发 IPC，
  // 原型方法不会被实例属性替换绕开。发送捕获请求（含 generation 与正文摘要），
  // message 事件监听捕获回调（含新 generation / 错误）。
  const HOOK = `(() => {
    if (!window.__log) window.__log = [];
    if (!window.__consoleErrors) window.__consoleErrors = [];
    const wv = window.chrome?.webview;
    if (!wv) return false;
    // postMessage 可能是实例自有属性（Tauri init 注入），自有或原型都处理
    const own = Object.prototype.hasOwnProperty.call(wv, 'postMessage');
    const holder = own ? wv : Object.getPrototypeOf(wv);
    if (!holder || !holder.postMessage || holder.__qaWrapped) return Boolean(holder && holder.__qaWrapped);
    const proto = holder;
    const origPost = proto.postMessage;
    window.__reqById = new Map();
    proto.postMessage = function (payload) {
      try {
        const msg = typeof payload === 'string' ? JSON.parse(payload) : payload;
        const p = msg?.payload ?? msg;
        if (p && p.cmd === 'project_request') {
          const args = p.args ?? p;
          const body = args.body ?? {};
          const rec = { t: Math.round(performance.now()), method: args.method,
            path: String(args.path ?? '').replace(/\\/projects\\/[0-9a-f-]+/, '').slice(0, 80),
            gen: body.generation ?? null };
          if (args.method === 'PUT' && /\\/work$/.test(String(args.path ?? ''))) {
            const texts = []; const walk = v => { if (!v || typeof v !== 'object') return; if (typeof v.text === 'string') texts.push(v.text); for (const x of Object.values(v)) walk(x); };
            walk(body.document ?? body);
            rec.text = texts.join('|').slice(0, 120);
            rec.op = String(body.operationId ?? body.operation ?? '').slice(0, 8);
          }
          window.__reqById.set(String(p.id ?? msg.id), rec);
          window.__log.push(rec);
        }
      } catch (e) { /* 非 JSON 帧忽略 */ }
      return origPost.apply(this, arguments);
    };
    window.chrome.webview.addEventListener('message', ev => {
      try {
        const d = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
        const id = String(d?.id ?? '');
        const rec = window.__reqById.get(id);
        if (rec) {
          rec.ms = Math.round(performance.now() - rec.t);
          const payload = d.payload ?? d;
          rec.ok = !(payload && payload.error);
          if (payload && payload.error) rec.error = JSON.stringify(payload.error).slice(0, 200);
          if (rec.text !== undefined) rec.newGen = payload?.value?.generation ?? payload?.generation ?? null;
        }
      } catch (e) { /* 忽略 */ }
    });
    proto.__qaWrapped = true; return true;
  })()`;
  const ensureHook = async () => {
    await until(() => evaluate(INVOKE_HOOK), 'invoke hook 未挂上');
  };
  // 运行时发现：chrome.webview 宿主对象会被 WebView2 周期性重建（自有属性
  // 全丢，__TAURI_INTERNALS__.invoke 非可写所以包不上）。5ms 轮询发现
  // postMessage 回到 native 就立即重包 fetch + postMessage。
  await evaluate(`(() => {
    if (window.__wvGuard) return true;
    const textsOf = v => { const out = []; const walk = x => { if (!x || typeof x !== 'object') return; if (typeof x.text === 'string') out.push(x.text); for (const y of Object.values(x)) walk(y); }; walk(v); return out.join('|').slice(0, 120); };
    const wrapFetch = () => {
      if (window.__fetchWrapped) return;
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input?.url ?? '';
        if (String(url).startsWith('ipc:') || String(url).includes('ipc.localhost')) {
          const rec = { t: Math.round(performance.now()), url: String(url).slice(0, 40) };
          try {
            let headers = {};
            const h = init?.headers;
            if (h) { if (typeof h.forEach === 'function' && !Array.isArray(h)) { try { h.forEach((v, k) => { headers[k.toLowerCase()] = v; }); } catch { headers = { ...h }; } } else { headers = { ...h }; } }
            rec.cmd = headers['tauri-command'] ?? null;
            let bodyStr = null;
            const b = init?.body;
            if (typeof b === 'string') bodyStr = b;
            else if (b instanceof ArrayBuffer) bodyStr = new TextDecoder().decode(b);
            else if (ArrayBuffer.isView(b)) bodyStr = new TextDecoder().decode(b);
            const args = bodyStr ? JSON.parse(bodyStr) : {};
            rec.method = args.method; rec.path = String(args.path ?? '').replace(/\\/projects\\/[0-9a-f-]+/, '').slice(0, 80);
            const body = args.body ?? {};
            rec.gen = body.generation ?? null;
            if (args.method === 'PUT' && /\\/work$/.test(String(args.path ?? ''))) rec.text = textsOf(body.document);
          } catch (e) { rec.parseErr = String(e).slice(0, 80); }
          if (!window.__log) window.__log = [];
          window.__log.push(rec);
          const resp = await origFetch(input, init);
          rec.ms = Math.round(performance.now() - rec.t);
          rec.status = resp.status; rec.ok = resp.ok;
          try { const txt = await resp.clone().text();
            if (rec.text !== undefined) { try { rec.newGen = JSON.parse(txt)?.generation; } catch {} }
            if (!resp.ok) rec.error = txt.slice(0, 200);
          } catch {}
          return resp;
        }
        return origFetch(input, init);
      };
      window.__fetchWrapped = true;
    };
    const wrapWv = () => {
      const wv = window.chrome?.webview;
      if (!wv) return;
      if (String(wv.postMessage).includes('[native code]')) {
        const origPost = wv.postMessage.bind(wv);
        if (!window.__frames) window.__frames = [];
        wv.postMessage = function (payload) {
          try { const s = typeof payload === 'string' ? payload : String(payload);
            window.__frames.push({ t: Math.round(performance.now()), head: s.slice(0, 100) });
          } catch {}
          return origPost(payload);
        };
      }
    };
    window.__wvGuard = setInterval(() => { try { wrapFetch(); wrapWv(); } catch {} }, 5);
    wrapFetch(); wrapWv();
    return true;
  })()`);

  await waitVisible('.onboarding');
  await buttonText('.onboarding-actions', '开始创作');
  await waitVisible('.bookshelf');
  await buttonText('.shelf-header-ops', '＋ 新建作品');
  await waitVisible('.modal-mask');
  await reactFill('.modal-form label:first-child input', '竞态诊断');
  assert.equal(await modalButton('新建作品', '创建'), true);
  await waitChapter('第一章');
  await focusEnd(); await type('夜航定稿正文');
  await waitEditorText('夜航定稿正文');
  await waitSaved();
  await commitVersion('夜航初版');
  await waitSaved();
  await buttonText('.tree-actions', '新建章');
  await waitChapter('第二章');
  assert.equal(await docRow('第一章'), true);
  await waitChapter('第一章');
  await waitEditorText('夜航定稿正文');
  await ensureHook();
  console.log('wv hook:', JSON.stringify(await evaluate(`({
    wvWrapped: Boolean(window.chrome?.webview?.__qaWrapped),
    tried: window.__wvHookTried ?? null,
    postSrc: String(window.chrome?.webview?.postMessage).slice(0, 60),
    logLen: window.__log?.length ?? null,
    reqMapSize: window.__reqById?.size ?? null,
  })`)));
  await evaluate('window.__log.length = 0');
  console.log('注入后状态:', JSON.stringify(await evaluate(`({
    hooked: Boolean(window.__TAURI_INTERNALS__?.__qaWrapped),
    logIsArray: Array.isArray(window.__log),
    invokeSrcHead: String(window.__TAURI_INTERNALS__?.invoke).slice(0, 80),
  })`)));
  // 真实鼠标事件把光标放到末段（面板/树点击后 DOM 设选区可能不被 PM 采纳）
  await evaluate(`(() => { const body = document.querySelector('.editor-content .ProseMirror');
    const last = body.lastElementChild ?? body; const rect = last.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, clientX: rect.right - 2, clientY: rect.bottom - 4 };
    last.dispatchEvent(new MouseEvent('mousedown', o));
    last.dispatchEvent(new MouseEvent('mouseup', o));
    last.dispatchEvent(new MouseEvent('click', o)); })()`);
  await focusEnd(); await type('临时改稿字样');
  await until(async () => (await editorText()).endsWith('临时改稿字样'), '改稿未追加到段尾', 3000);
  // 打开版本面板（慢速，>400ms，允许防抖自动保存先落盘 —— 模拟真实用户）
  await evaluate(`[...document.querySelectorAll('.rail-btn')].find(b => b.title === '版本').click()`);
  await waitVisible('.rev-item');
  // 页内高频采样：恢复确认前后编辑器文本 / 绿点 / 字数 / toast（50ms 间隔）
  await evaluate(`(() => {
    window.__samples = [];
    window.__sampler = setInterval(() => {
      window.__samples.push({ t: Math.round(performance.now()),
        text: document.querySelector('.editor-content .ProseMirror')?.textContent ?? null,
        saved: Boolean(document.querySelector('.tab-item.active .tab-dot.saved')),
        wc: document.querySelector('.word-count')?.textContent ?? null,
        toast: [...document.querySelectorAll('.toast')].map(x => x.textContent).join(';') || null });
    }, 50);
    return true;
  })()`);
  await evaluate(`[...document.querySelectorAll('.rev-item')].find(i => i.textContent.includes('夜航初版')).click()`);
  await waitVisible('.revision-view');
  await buttonText('.revision-view', '恢复这一版为当前稿');
  await waitVisible('.rev-confirm');
  await buttonText('.rev-confirm-ops', '确认恢复');
  await until(async () => { const b = await editorText(); return b === '夜航定稿正文'; }, '恢复后编辑器未即时刷新', 8000);
  console.log('编辑器即时刷新 OK');
  console.log('toast:', JSON.stringify(await evaluate(`[...document.querySelectorAll('.toast')].map(t => t.textContent)`)));
  console.log('字数:', await text('.word-count'), '绿点:', await evaluate(`Boolean(document.querySelector('.tab-item.active .tab-dot.saved'))`));
  // 直接调一次 invoke 验证 hook 是否真的拦截得到
  console.log('直调验证:', JSON.stringify(await evaluate(`(async () => {
    const before = window.__log.length;
    const it = window.__TAURI_INTERNALS__;
    const wrapped = Boolean(it.__qaWrapped);
    const src = String(it.invoke).slice(0, 60);
    const r = await it.invoke('project_request', { method: 'GET', path: '/projects', body: null });
    return { before, after: window.__log.length, got: Array.isArray(r), wrapped, src };
  })()`)));
  console.log('恢复后即时状态:', JSON.stringify(await evaluate(`({
    hooked: Boolean(window.__TAURI_INTERNALS__?.__hooked),
    logLen: window.__log?.length ?? null,
    log: (window.__log ?? []).slice(-12),
  })`)));
  await sleep(1500);
  const editorAfter = await editorText();
  console.log('1.5s 后编辑器内容:', JSON.stringify(editorAfter));
  const samples = await evaluate(`(() => { clearInterval(window.__sampler);
    // 只打印状态变化点，压缩输出
    const out = []; let prev = null;
    for (const s of window.__samples ?? []) {
      const key = s.text + '|' + s.saved + '|' + s.wc + '|' + s.toast;
      if (key !== prev) { out.push(s); prev = key; }
    }
    return out; })()`);
  console.log('状态变化采样:');
  for (const s of samples) console.log(' ', JSON.stringify(s));
  const log = await evaluate('window.__log ?? null');
  const errs = await evaluate('window.__consoleErrors ?? null');
  console.log('hook 状态:', JSON.stringify(await evaluate(`({ hooked: Boolean(window.__TAURI_INTERNALS__?.__hooked), logLen: window.__log?.length ?? null })`)));
  console.log('invoke 时间线:');
  for (const r of log) console.log(' ', JSON.stringify(r));
  const frames = await evaluate('(window.__frames ?? []).slice(0, 30)');
  console.log('postMessage 帧（前 30）:');
  for (const f of frames) console.log(' ', JSON.stringify(f));
  console.log('console.error:', JSON.stringify(errs));
  await send('Page.reload');
  await waitVisible('.editor-content .ProseMirror');
  await waitChapter('第一章');
  await waitEditorText('夜航定稿正文');
  console.log('重载后第一章（本章即第一章）内容:', JSON.stringify(await editorText()));
  // —— 1.2.2 修复断言（慢速路径：本段打字后经多次 CDP 往返，>400ms，防抖先落盘改稿）——
  // 修复前：restore 拿旧 generation 被 Stale 拒绝（「恢复失败，请重试」）。
  // 修复后：restoreRevision 先 clearTimeout 作废在途防抖；已到期的改稿保存
  // 属于正常自动保存（不算反写），restore 必须成功且是最后一次 PUT work。
  assert.equal(await editorText(), '夜航定稿正文', '慢速路径：重载读库应为恢复版，无改稿回流');
  const puts = (log ?? []).filter(r => r.method === 'PUT' && /\/work$/.test(String(r.path ?? '')));
  assert.ok(puts.length >= 1, '慢速路径：没有捕获到任何 PUT work（hook 失效？）');
  const lastPut = puts[puts.length - 1];
  assert.equal(lastPut.ok, true, `慢速路径：最后一次 PUT work 失败（疑似 Stale）：${JSON.stringify(lastPut)}`);
  assert.ok(String(lastPut.text ?? '').includes('夜航定稿正文') && !String(lastPut.text ?? '').includes('临时改稿'),
    `慢速路径：最后一次 PUT work 不是恢复版内容：${JSON.stringify(lastPut)}`);
  const stale = (log ?? []).filter(r => r.ok === false && /stale|过期|旧/i.test(String(r.error ?? '')));
  assert.equal(stale.length, 0, `慢速路径：出现 Stale 拒绝：${JSON.stringify(stale)}`);
  console.log('通过：慢速路径 restore 成功无 Stale，最后一次落盘=恢复版（1.2.2 竞态修复）');
  success = true;
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
  await sleep(500);
  try { rmSync(temporary, { recursive: true, force: true }); } catch {}
}
