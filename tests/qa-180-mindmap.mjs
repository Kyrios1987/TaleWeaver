// QA 1.8.0：脑图导入 + 转成作品结构。
//
// 这组验收刻意分成两类判据，因为两类 bug 的暴露方式完全不同：
//
//   A/B 组（后端 + 导入）：能靠 IPC 与「导入后读 planning」直接证伪。
//   C/D 组（转换）：必须走真实 UI —— 因为「预览显示的卷章数」与「执行后左栏实际数」
//                   是否一致，只有把两边都读出来对比才算数（P0-10 ③）。
//
// 用法：node tests/qa-180-mindmap.mjs [exe路径]
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import {
  launchApp, mainConn, readyApp, seedProject, until, sleep, buildExe, artifactsDir,
} from './qa-160-lib.mjs';

const exe = process.argv[2] ? resolve(process.argv[2]) : buildExe;

let pass = 0;
let fail = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    failures.push(`${name}: ${e.message}`);
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

/** 后端解析 IPC —— 直接验契约，不依赖任何 UI */
const parse = (conn, path) => conn.ipc('POST', '/mindmap/parse', { path });

/**
 * 把 `{ code, message }` 结构化错误转成用户可见文案。
 * 与 `src/errors.ts` 的 `errText` 同一套口径（这里不 import ts，复制三行）。
 */
function msgOf(e) {
  if (e == null) return "";
  if (typeof e === 'string') return e;
  if (typeof e === 'object') {
    if (typeof e.message === 'string' && e.message) {
      return e.code ? `${e.message}（${e.code}）` : e.message;
    }
    try {
      return JSON.stringify(e);
    } catch {
      return String(e);
    }
  }
  return String(e);
}

/**
 * 调后端 IPC，然后把 reject 转成**用户可见文案**。
 *
 * ⚠️ 不能用 `conn.ipc()` / `conn.evaluate()` 来验失败路径的文案：
 * 那两者在 CDP 层看到 `exceptionDetails` 就 `throw new Error(detail)`，而 detail 取自
 * `exception.description` —— 结构化对象（`{code,message}`）的 description 就是字符串
 * `"Object"`，真正的 message 在 `exception.preview.properties` 里，被丢掉了。
 * 于是测试拿到 `"Object"`、断言「不含空文件」而红，**产品文案一个字都没错**。
 *
 * 这里绕开封装直接发 `Runtime.evaluate`，从 `exceptionDetails.exception` 里取回原始对象。
 * 这条路径是「验错误文案」的唯一正确姿势，别改回 conn.ipc。
 */
async function ipcError(conn, method, path, body = null) {
  const raw = await conn.send('Runtime.evaluate', {
    expression: `window.__TAURI_INTERNALS__.invoke('project_request', { method: ${JSON.stringify(method)}, path: ${JSON.stringify(path)}, body: ${JSON.stringify(body)} })`,
    returnByValue: true,
    awaitPromise: true,
  });
  const ex = raw?.exceptionDetails;
  if (!ex) return null; // 没抛 → 调用方自己判

  // 抛出的对象是「引用类型」，`returnByValue` 对它不生效（`exception.value` 为 undefined），
  // 只剩 `preview.properties` 里的 name/value 对。这是拿到真实 message 的**唯一**来源。
  const props = ex.exception?.preview?.properties ?? [];
  const get = (k) => props.find((p) => p?.name === k)?.value;
  const message = get('message');
  if (typeof message === 'string' && message) {
    const code = get('code');
    return code ? `${message}（${code}）` : message;
  }
  // 兜底：非结构化错误（字符串抛出、或没生成 preview 的对象）
  const plain = ex.exception?.value ?? ex.exception?.description ?? ex.text ?? '';
  return msgOf(plain);
}

/** 收集解析结果里全部节点文字（前序） */
function flatten(root) {
  const out = [];
  const walk = (n, d) => {
    out.push({ text: n.text, depth: d });
    for (const c of n.children ?? []) walk(c, d + 1);
  };
  walk(root, 1);
  return out;
}

async function main() {
  const inst = await launchApp({ exe, tag: 'qa180' });
  const main = await mainConn(inst);
  await readyApp(main);
  const proj = await seedProject(main, 'QA180 脑图导入');
  console.log(`\n作品 ${proj.pid}\n`);

  const fx = (name) => resolve(process.cwd(), 'tests/fixtures/mindmap', name);

  console.log('[A] 解析契约（三格式 + 护栏）');
  await check('A1 .xmind 新版：能解析出树，层数与文字正确', async () => {
    const r = await parse(main, fx('basic-new.xmind'));
    assert.equal(r.format, 'xmind');
    assert.ok(r.root.text.length > 0, '根节点不应为空');
    const nodes = flatten(r.root);
    assert.ok(nodes.length >= 2, `节点数应 ≥2，实得 ${nodes.length}`);
    assert.equal(r.stats.nodes, nodes.length, 'stats.nodes 必须与实际节点数一致');
  });

  await check('A2 .mm（FreeMind）：4 层结构，空 TEXT 节点保留为空串', async () => {
    const r = await parse(main, fx('basic.mm'));
    assert.equal(r.format, 'freemind');
    const nodes = flatten(r.root);
    assert.ok(r.stats.maxDepth >= 4, `应识别到 ≥4 层，实得 ${r.stats.maxDepth}`);
    assert.ok(nodes.some((n) => n.text === ''), '空 TEXT 节点必须保留为空串（P0-03）');
  });

  await check('A3 .opml（幕布）：能解析出树', async () => {
    const r = await parse(main, fx('basic.opml'));
    assert.equal(r.format, 'opml');
    assert.ok(flatten(r.root).length >= 2);
  });

  await check('A4 中文样本：中文不丢字', async () => {
    const r = await parse(main, fx('中文样本.xmind'));
    const nodes = flatten(r.root);
    assert.ok(nodes.some((n) => /[\u4e00-\u9fa5]/.test(n.text)), '应含中文节点');
  });

  await check('A5 内容嗅探：把 .mm 内容改名成 .xmind 仍能解析（按内容不按扩展名）', async () => {
    const fs = await import('node:fs');
    const tmp = resolve(artifactsDir, 'qa180-renamed.xmind');
    fs.mkdirSync(artifactsDir, { recursive: true });
    fs.copyFileSync(fx('basic.mm'), tmp);
    const r = await parse(main, tmp);
    assert.equal(r.format, 'freemind', '扩展名是 .xmind，但内容应被识别为 freemind');
    fs.rmSync(tmp, { force: true });
  });

  await check('A6 空文件：报「这个文件是空文件」', async () => {
    const fs = await import('node:fs');
    fs.mkdirSync(artifactsDir, { recursive: true });
    const tmp = resolve(artifactsDir, 'qa180-empty.xmind');
    fs.writeFileSync(tmp, '');
    const msg = await ipcError(main, 'POST', '/mindmap/parse', { path: tmp });
    assert.ok(msg !== null, '空文件必须报错，不能静默返回');
    assert.ok(msg.includes('空文件'), `文案应含「空文件」，实得：${msg}`);
    fs.rmSync(tmp, { force: true });
  });

  await check('A7 非脑图文件：报「无法解析该文件」且带「输入无效：」前缀', async () => {
    const fs = await import('node:fs');
    fs.mkdirSync(artifactsDir, { recursive: true });
    const tmp = resolve(artifactsDir, 'qa180-bogus.opml');
    fs.writeFileSync(tmp, '这不是 xml，只是一段普通文字');
    const msg = await ipcError(main, 'POST', '/mindmap/parse', { path: tmp });
    assert.ok(msg !== null, '非脑图文件必须报错，不能静默返回');
    assert.ok(msg.includes('无法解析该文件'), `文案应含「无法解析该文件」，实得：${msg}`);
    // §8.3 硬要求：断言必须绑在用户可见的完整串上，不能只断言片段
    assert.ok(msg.startsWith('输入无效：'), `必须以「输入无效：」开头（三层壳的地基），实得：${msg}`);
    fs.rmSync(tmp, { force: true });
  });

  console.log('\n[B] 导入只碰 mindmaps（P0-05 不回退）');
  await check('B1 导入前后：卷/章数、outline、角色/设定数逐项不变', async () => {
    const beforeDetails = await main.ipc('GET', `/projects/${proj.pid}`);
    const beforePlanning = (await main.ipc('GET', `/projects/${proj.pid}/planning`)).content ?? {};

    // 走真实 UI 点「导入」不可行（要弹系统文件框），所以这里用「导入等价路径」：
    // 调 IPC 解析 + 手写 mindmaps 落盘。T02 的 importMindmap 内部就是
    // 「parseMindmap → prepareImportedTree → saveMerged({mindmaps})」，这里复刻同一条链。
    //
    // ⚠️ **data 必须是画布形状 `{data:{text,uid}, children}`，不能直接塞 `parsed.root`。**
    // `parsed.root` 是后端的 `{text, children}`；把它当 `data` 存进去，画布读 `data.data.text`
    // 得到 undefined，`replace()` 直接抛错、被 ErrorBoundary 兜成人人可见的「脑图窗口出了点问题」。
    // 上一版就是这么写的，于是 B1 自己过了、后面的 D1 因为这张坏图打不开脑图窗而红 ——
    // **测试之间通过「库里留下的假数据」互相污染**，这类失败看起来像产品 bug、实际是测试造错了数据。
    const parsed = await parse(main, fx('basic.mm'));
    const toNode = (raw) => ({
      data: { text: typeof raw?.text === 'string' ? raw.text : '', uid: crypto.randomUUID() },
      children: (raw?.children ?? []).map(toNode),
    });
    const pid = proj.pid;
    const latest = await main.ipc('GET', `/projects/${pid}/planning`);
    const content = { ...(latest.content ?? {}) };
    content.mindmaps = [
      ...(content.mindmaps ?? []),
      {
        id: crypto.randomUUID(),
        name: 'QA180 导入样本',
        layout: parsed.layoutHint || 'logicalStructure',
        theme: 'default',
        data: toNode(parsed.root),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        source: { name: 'basic.mm', importedAt: new Date().toISOString() },
      },
    ];
    await main.ipc('PUT', `/projects/${pid}/planning`, { generation: latest.generation, content });

    const afterDetails = await main.ipc('GET', `/projects/${pid}`);
    const afterPlanning = (await main.ipc('GET', `/projects/${pid}/planning`)).content ?? {};

    assert.equal(afterDetails.documents.length, beforeDetails.documents.length, '章节数不该变');
    assert.equal(afterDetails.groups.length, beforeDetails.groups.length, '卷数不该变');
    assert.equal((afterPlanning.mindmaps ?? []).length, 1, '脑图应 +1');
    // 逐键比对：除 mindmaps 外，其它键必须逐字节相同
    for (const key of Object.keys(beforePlanning)) {
      if (key === 'mindmaps') continue;
      assert.deepEqual(afterPlanning[key], beforePlanning[key], `planning.${key} 不该被改动`);
    }
  });

  console.log('\n[C] 转换：countPlan 与真实落点必须一致（P0-10 ③）');
  await check('C1 append 建结构后，新增卷章数与请求一致、顺序与请求一致', async () => {
    const pid = proj.pid;
    // ⚠️ 新建作品**自带 1 卷 1 章**（`第一卷` / `第一卷-第一章`）。append 是「往后加」，
    // 所以总数 = 基线 + 请求数，不是请求数本身。早先这里直接断言 2/3 而红 —— 那时
    // 抓到的是「脚本忘了基线」，不是产品算错；把基线读出来再做增量断言，这条才有意义。
    const base = await main.ipc('GET', `/projects/${pid}`);
    const baseGroups = base.groups.length;
    const baseDocs = base.documents.length;

    // 用与 countPlan 同源的请求体：2 卷 3 章
    const req = {
      mode: 'append',
      groups: [
        { title: '第一卷 潮汐', documents: [{ title: '第一场 雨夜' }, { title: '第二场 天亮' }] },
        { title: '第二卷 暗流', documents: [{ title: '第三场 起风' }] },
      ],
      looseDocuments: [],
    };
    const r = await main.ipc('POST', `/projects/${pid}/structure/apply`, req);
    assert.equal(r.groups.length, 2, '响应里应有本次新建的 2 卷（响应只含新建部分）');
    const docs = r.groups.reduce((s, g) => s + g.documents.length, 0);
    assert.equal(docs, 3, '响应里应有本次新建的 3 章');

    // 左栏真实数据 = 基线 + 新建
    const details = await main.ipc('GET', `/projects/${pid}`);
    assert.equal(details.groups.length, baseGroups + 2, `卷数应为基线 ${baseGroups} + 2`);
    assert.equal(details.documents.length, baseDocs + 3, `章数应为基线 ${baseDocs} + 3`);
    // 顺序：新卷接在原有卷之后，且彼此顺序与请求一致
    const tail = details.groups.slice(-2).map((g) => g.title);
    assert.deepEqual(tail, ['第一卷 潮汐', '第二卷 暗流'], `新增卷顺序应与请求一致，实得：${tail.join(' / ')}`);
  });

  await check('C2 rebuild + keep：卷删、章变未归属、正文不丢', async () => {
    const pid = proj.pid;
    const before = await main.ipc('GET', `/projects/${pid}`);
    const beforeDocCount = before.documents.length;
    const r = await main.ipc('POST', `/projects/${pid}/structure/apply`, {
      mode: 'rebuild',
      rebuild: { text: 'keep' },
      groups: [{ title: '重建后的卷', documents: [{ title: '重建后的章' }] }],
      looseDocuments: [],
    });
    assert.equal(r.groups.length, 1);
    const after = await main.ipc('GET', `/projects/${pid}`);
    // 原有 3 章变未归属 + 1 新章 = 4
    assert.equal(after.documents.length, beforeDocCount + 1, `keep 不该删正文：${beforeDocCount} -> ${after.documents.length}`);
    assert.equal(after.groups.length, 1, '旧卷应被清掉');
    const loose = after.documents.filter((d) => d.group_id === null);
    assert.equal(loose.length, beforeDocCount, '原章节应全部变成未归属');
  });

  await check('C3 事务原子性：第 2 个卷名非法 → 第 1 个卷也不存在', async () => {
    const pid = proj.pid;
    const before = await main.ipc('GET', `/projects/${pid}`);
    let failed = false;
    try {
      await main.ipc('POST', `/projects/${pid}/structure/apply`, {
        mode: 'append',
        groups: [
          { title: '合法卷', documents: [] },
          { title: '   ', documents: [] }, // 空名 → 整批拒绝
        ],
        looseDocuments: [],
      });
    } catch {
      failed = true;
    }
    assert.ok(failed, '空卷名应让整批失败');
    const after = await main.ipc('GET', `/projects/${pid}`);
    assert.equal(after.groups.length, before.groups.length, '失败后卷数不该变（不能写一半）');
    assert.ok(!after.groups.some((g) => g.title === '合法卷'), '第 1 个卷不该被建出来');
  });

  console.log('\n[D] 脑图窗 UI：导入/转为入口必须存在且状态正确');
  await check('D1 写作区工具栏能打开脑图窗，窗内有「导入」与「转为…」', async () => {
    // 打开作品。
    // ⚠️ 两步都不能省：① IPC 造的作品**必须先 reload** 书架才会列出（书架列表来自启动时的读盘，
    // IPC 写入不会推给它），不 reload 就永远 `no-card`；② 回到主页再点卡片。
    // 早先这条红在「脑图窗未就绪」，根因就是漏了 reload —— 卡片没点着，窗口自然没出来。
    await main.send('Page.reload');
    await readyApp(main);
    await main.evaluate(`document.querySelector('.tab-home')?.click(); true`);
    await sleep(300);
    const opened = await main.evaluate(`(() => {
      const card = [...document.querySelectorAll('.shelf-card')].find(el => el.textContent.includes('QA180'));
      if (!card) return 'no-card';
      card.click(); return 'ok';
    })()`);
    assert.equal(opened, 'ok', '书架应有 QA180 作品（漏了 reload 会拿不到）');
    await until(
      () => main.evaluate(`[...document.querySelectorAll('.editor-content .ProseMirror')].some(e => e.getClientRects().length > 0)`),
      '写作页未打开',
    );
    // 点顶栏「脑」按钮
    const clicked = await main.evaluate(`(() => {
      const w = [...document.querySelectorAll('.writer')].find(x => x.getClientRects().length > 0);
      const b = [...(w ?? document).querySelectorAll('button.tb')].find(x => (x.title || '').includes('脑图'));
      if (!b) return false; b.click(); return true;
    })()`);
    assert.ok(clicked, '顶栏应有脑图按钮');

    // 脑图是独立窗 → 另开 target
    const { windowConn } = await import('./qa-160-lib.mjs');
    const mm = await windowConn(inst, 'mindmap', '脑图窗未出现');
    // 等「工具条 + 脑图清单」都渲染完，不是只等 window 的 readyState：
    // 窗一开就是 loading 壳（`loadedRef` 未置真时渲染的是拖拽条 + 空壳），
    // 只等 `.mm-head` 会撞上中间态。
    await until(
      () => mm.evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('.mm-strip')) && Boolean(document.querySelector('.mm-head'))`),
      '脑图窗未就绪',
      15000,
    );
    const buttons = await mm.evaluate(`[...document.querySelectorAll('.mm-head button')].map(b => (b.textContent || '').trim() + '|' + (b.title || ''))`);
    assert.ok(buttons.some((b) => b.includes('导入')), `工具栏应有「导入」，实得：${buttons.join(' , ')}`);
    assert.ok(buttons.some((b) => b.includes('转为')), `工具栏应有「转为…」，实得：${buttons.join(' , ')}`);

    // 不能只验「按钮在」：B1 那张图曾经是坏形状，窗口整个被 ErrorBoundary 兜住，
    // 而 `.mm-head` 照样不存在 → 那条红是「测试造错数据」引发的。这里正向验一次：
    // B1 写入的脑图必须真的**渲染出来**（画布有节点、且节点文字是源文件里那些）。
    //
    // ⚠️ 取节点文字用 `textContent` 不用 `innerText`：画布整层套了 CSS transform，
    // `innerText` 依赖布局计算，对这些节点一律返回空串（实测 6 个全空，而 bodyText 里字都在）。
    // 用 innerText 会得到「节点 0 个」的假红。
    const canvas = await mm.evaluate(`({
      hasCanvas: Boolean(document.querySelector('.smm-canvas, svg')),
      onBoundary: (document.body.innerText || '').includes('脑图窗口出了点问题'),
      nodes: [...document.querySelectorAll('.smm-node')]
        .map(n => (n.textContent || '').trim())
        .filter(Boolean),
      itemName: [...document.querySelectorAll('.mm-item-name')].map(n => (n.textContent || '').trim()),
    })`);
    assert.equal(canvas.onBoundary, false, `脑图窗不该落进 ErrorBoundary，左侧清单：${JSON.stringify(canvas.itemName)}`);
    assert.ok(canvas.hasCanvas, '画布应已渲染');
    assert.ok(canvas.itemName.some((n) => n.includes('QA180 导入样本')), `左侧清单应有 B1 那张脑图，实得：${canvas.itemName.join(' / ')}`);
    assert.ok(canvas.nodes.length >= 2, `画布应渲染出 ≥2 个节点，实得 ${canvas.nodes.length}：${canvas.nodes.join(' | ')}`);
    // 节点文字必须来自源文件（basic.mm 的第一层标题），证明「解析 → 落库 → 画布」整条链没丢字
    assert.ok(
      canvas.nodes.some((n) => n.includes('第一层')),
      `画布节点应含源文件的「第一层」，实得：${canvas.nodes.join(' | ')}`,
    );
  });

  console.log('\n================ 结果 ================');
  console.log(`通过 ${pass} / 失败 ${fail}`);
  if (failures.length) failures.forEach((f) => console.log(`  · ${f}`));

  await inst.kill?.();
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error('QA 脚本异常：', e);
  process.exit(1);
});