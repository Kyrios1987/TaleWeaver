// 交付包实测：解压出来的 exe 能不能正常启动、库里是否干净
//
// 这是最后一道门 —— `target/release` 通过 ≠ 用户手上那份通过。
// 隔离两处（缺一不可，见《交接与迭代指南》）：
//   TALEWEAVER_DATA_DIR          作品库
//   WEBVIEW2_USER_DATA_FOLDER    WebView2 用户数据（不隔离会污染用户真实 profile）
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

// ⚠️ 直接跑 release/ 里那份**真交付物**，不跑人工拷贝的副本。
// 原来这里指 `.verify/pack-180/TaleWeaver.exe`（从 zip 手工解出来的），有两个问题：
//   ① 副本是人工拷贝的，「拷错一份」正是本版踩过的坑同款（build 与 package 之间没有互锁）；
//   ② 那个目录会被清理，脚本在清理后必然立刻退出，而失败原因和产品无关 ——
//      一份「跑必然失败」的最后一道门，等于没有门。
// 交付物本身就在 release/ 里，直接指向它才是「审计对象 = 用户拿到的东西」。
const EXE = path.resolve('release/portable-1.8.0/TaleWeaver.exe');
const ZIP = path.resolve('release/TaleWeaver-Portable-1.8.0.zip');
const DATA = path.resolve('.verify/data-180');
const WV2 = path.resolve('.verify/wv2-180');
const PORT = 9431;

// 审计基线自校验：审计脚本被改过而留档没更新，则「审计通过」不再代表当前脚本的结论。
// 与其靠人记得，不如让它变成审计里的一条红。
const PINNED = {
  'tests/audit-clean-180.py': 'da917ec846f38574acc272edf2370c28',
  'tests/audit-key-172.mjs': 'ea0fc8605bc1c8e1b5d2bb3763f9d7b4',
};
const DRIFT = [];
for (const [rel, want] of Object.entries(PINNED)) {
  const abs = path.resolve(rel);
  if (!existsSync(abs)) {
    DRIFT.push(`${rel} 不存在`);
    continue;
  }
  const got = createHash('md5').update(readFileSync(abs)).digest('hex');
  // ⚠️ 别只截前缀：md5 只差末位时，两边前 8 位一模一样，报出来的红自己都看不懂。
  const brief = (h) => `${h.slice(0, 6)}…${h.slice(-6)}`;
  if (got !== want) DRIFT.push(`${rel} md5 ${brief(got)} ≠ 留档 ${brief(want)}`);
}

// ── 交付物指纹校验（2026-12-10 新增，起因是一次真实事故）──
//
// `audit-clean-180.py` 一直**打印**三个产物的 sha256，但**从来没人校验它**：
// 那段代码只是 `print(...)`，跑完就过去了。于是留档里那三个哈希属于「记录下来的数字」，
// 而不是「被守护的不变量」—— 任何人改了产物、或换了一份产物，审计照样 FAIL 0。
//
// 实测代价（当天）：06:36~06:37 之间 release/ 里三件产物被改名重写两次
// （zip 大小 7,673,981 → 7,648,584，内层 exe 一度差 1 个字节、说明书一度是 18,571 B），
// 而 `audit-clean-180.py` 全程 FAIL 0 / 通过 33 —— 它每次都忠实地把**新的**哈希打印出来，
// 一次都没报错。**「打印」和「校验」是两件事，前者不会失败。**
//
// 所以这里把留档值钉死。产物任何字节变化都会在第一行之后立刻红。
const ARTIFACTS = {
  'release/TaleWeaver-Setup-1.8.0.exe': {
    size: 5943709,
    sha: 'c0cbe6be1517cce9c6ce33c2054a09423b1533dee88a1e8deafceb1d001c1a78',
  },
  'release/portable-1.8.0/TaleWeaver.exe': {
    size: 19551744,
    sha: '9aa13dd38eafc012121b836e6e9b72da3de7901f29dece219dd05619a9ef2608',
  },
  'release/TaleWeaver-Portable-1.8.0.zip': {
    size: 7648584,
    sha: '010572d8e7fa53193770e6bc897da47fd9fa916c7cdbf2ccf01d71fb05797842',
  },
};
const ARTIFACT_DRIFT = [];
for (const [rel, want] of Object.entries(ARTIFACTS)) {
  const abs = path.resolve(rel);
  if (!existsSync(abs)) {
    ARTIFACT_DRIFT.push(`${rel} 不存在`);
    continue;
  }
  const buf = readFileSync(abs);
  const gotSha = createHash('sha256').update(buf).digest('hex');
  const brief = (h) => `${h.slice(0, 16)}…`;
  if (buf.length !== want.size) {
    ARTIFACT_DRIFT.push(`${rel} 大小 ${buf.length.toLocaleString()} ≠ 留档 ${want.size.toLocaleString()}`);
  } else if (gotSha.slice(0, 16) !== want.sha.slice(0, 16)) {
    ARTIFACT_DRIFT.push(`${rel} sha256 ${brief(gotSha)} ≠ 留档 ${brief(want.sha)}`);
  }
}

// ── 0c) zip 成员与目录逐字节比对（2026-12-10 新增）──
//
// 0b) 那个 zip 的 sha256 只能证明**「这个包在我核对之后没被动过」**，不能证明「包里装的是对的」。
// 两种情形它会绿而包其实是坏的：① 包一直是同一个坏包、从没被改；② 有人换了包内文件、
// 再把新 sha 抄进 ARTIFACTS。更根本的是：**同样内容重新 deflate 会得到不同字节**
// （当天 7,673,981 → 7,648,584 的主因之一），所以「sha 不符」只推出「有人重打过」，推不出「内容坏了」。
//
// ⇒ **必须解包比成员**。这条不问压缩参数，只问「里外是不是同一份」。
// 原来这件事靠「发之前记得手跑一行 python」—— **靠人记得的检查等于没有检查**（本轮主题）。
const ZIP_MEMBER_DRIFT = [];
if (existsSync(ZIP)) {
  try {
    const py = `
import zipfile, hashlib
from pathlib import Path
z = zipfile.ZipFile("release/TaleWeaver-Portable-1.8.0.zip")
bad = []
zip_names = sorted(n for n in z.namelist() if not n.endswith("/"))
dir_names = sorted(p.name for p in Path("release/portable-1.8.0").iterdir() if p.is_file())
# \u26a0\ufe0f \u5148\u6bd4\u96c6\u5408\uff0c\u518d\u6bd4\u5185\u5bb9\u3002\u53ea\u6bd4\u4e24\u4e2a\u300c\u5df2\u77e5\u6210\u5458\u300d\u7684\u8bdd\uff0c\u300c\u591a\u585e\u4e00\u4e2a\u6587\u4ef6\u300d\u8fd9\u7c7b\u6c38\u8fdc\u67e5\u4e0d\u5230\u3002
extra = [n for n in zip_names if n not in dir_names]
miss  = [n for n in dir_names if n not in zip_names]
if extra:
    bad.append("zip \u91cc\u6709\u76ee\u5f55\u6ca1\u6709\u7684\u6210\u5458\uff1a" + "\u3001".join(extra))
if miss:
    bad.append("zip \u91cc\u7f3a\u5c11\u76ee\u5f55\u6709\u7684\u6210\u5458\uff1a" + "\u3001".join(miss))
for n in dir_names:
    if n not in zip_names:
        continue
    d = z.read(n)
    p = Path("release/portable-1.8.0") / n
    if d != p.read_bytes():
        # \u26a0\ufe0f \u4e0d\u8981\u62a5\u957f\u5ea6\uff1a\u4e24\u4efd\u957f\u5ea6\u76f8\u540c\u3001\u5185\u5bb9\u4e0d\u540c\u65f6\u4f1a\u62a5\u6210\u300c(18523 vs 18523)\u300d
        # \u2014\u2014 \u4e24\u4e2a\u6570\u5b57\u4e00\u6837\uff0c\u8bfb\u7684\u4eba\u770b\u4e0d\u51fa\u4e3a\u4ec0\u4e48\u7ea2\u3002\u672c\u8f6e\u771f\u5b9e\u8e29\u5230\u8fc7\u8fd9\u4e2a\u5199\u6cd5\u3002
        bad.append("%s \u5185\u5bb9\u4e0d\u540c %s \u2260 %s" % (
            n, hashlib.sha256(d).hexdigest()[:12], hashlib.sha256(p.read_bytes()).hexdigest()[:12]))
print("BAD " + "|".join(bad) if bad else "ALLOK")
`;
    const r = execFileSync('python', ['-c', py], { encoding: 'utf8' }).trim().split('\n');
    const badLine = r.find((l) => l.startsWith('BAD '));
    if (badLine) ZIP_MEMBER_DRIFT.push(badLine.slice(4));
  } catch (e) {
    // 缺 python 时判 FAIL 而不是跳过 —— 跳过会让这条断言静默消失（本轮第 8 条假绿）。
    ZIP_MEMBER_DRIFT.push(`解包比对未执行：${String(e.message ?? e).slice(0, 100)}`);
  }
} else {
  ZIP_MEMBER_DRIFT.push('zip 不存在，无法比对成员');
}

// ⚠️ exe 不存在时**不要在这里 process.exit**。原来这里直接打印一行再退出，
// 后果是整份审计输出消失：0) 基线自校验、0b) 产物指纹这两条结论都不再打印，
// 而它们本可以独立于「exe 能不能跑」给出判断。
// 「进程退出码 1」是对的，但「一条断言都没输出就退出」= 断言没执行 —— 与本留档第 8 条假绿同形。
// 所以改成：记成一条 FAIL，跳过需要跑 exe 的那部分，汇总照常打印。
const exeMissing = !existsSync(EXE);

const env = {
  ...process.env,
  TALEWEAVER_DATA_DIR: DATA,
  WEBVIEW2_USER_DATA_FOLDER: WV2,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
};

let child = null;
let stderr = '';
if (!exeMissing) {
  child = spawn(EXE, [], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: false });
  child.stderr.on('data', (d) => {
    stderr += d.toString();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdp(pathname = '/json/list') {
  const res = await fetch(`http://127.0.0.1:${PORT}${pathname}`);
  return res.json();
}

const out = [];
let fail = 0;
const ok = (label, pass, detail) => {
  if (!pass) fail += 1;
  out.push(`${pass ? '✅' : '❌'} ${label}${detail ? `  ${detail}` : ''}`);
};

try {
  // 0) 审计基线自校验 —— 必须最先做。脚本被改过时，后面所有 ✅ 都不再代表留档结论。
  ok(
    '审计脚本与留档 md5 一致（审计基线成立）',
    DRIFT.length === 0,
    DRIFT.length ? DRIFT.join('；') : `${Object.keys(PINNED).length} 个脚本逐一相符`,
  );
  // 0b) 交付物指纹 —— 与 0) 同样重要，但守的是另一边：
  //     0) 守「审计算法没被改」，0b) 守「被审的那份东西没被换」。
  //     只有前者时，产物被改也照样全绿（当天真实发生：三件被改名重写两次，审计 FAIL 0）。
  ok(
    '交付物指纹与留档一致（被审的就是留档的那三个文件）',
    ARTIFACT_DRIFT.length === 0,
    ARTIFACT_DRIFT.length
      ? ARTIFACT_DRIFT.join('；')
      : `${Object.keys(ARTIFACTS).length} 个产物 size + sha256 逐一相符`,
  );
  // 0c) zip 解包比成员 —— 0b) 只能证「包没被动过」，证不了「包里是对的」。
  //     比的是「成员集合 + 每个成员的内容」，所以多一个、少一个、换一个都会红。
  ok(
    'zip 成员集合与内容均与目录一致（包内正确，不只是包没动过）',
    ZIP_MEMBER_DRIFT.length === 0,
    ZIP_MEMBER_DRIFT.length ? ZIP_MEMBER_DRIFT.join('；') : '集合相等，且 exe 与说明书逐字节相同',
  );

  // 等 CDP 起来（最多 30 秒）
  let targets = null;
  if (exeMissing) {
    ok('交付包 exe 能启动（CDP 可达）', false, `找不到 ${EXE} —— 后续运行期断言全部无法执行`);
  } else {
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      try {
        targets = await cdp();
        if (Array.isArray(targets) && targets.length > 0) break;
      } catch {
        /* 还没起来 */
      }
    }
    ok('交付包 exe 能启动（CDP 可达）', Array.isArray(targets) && targets.length > 0,
      `目标数 ${targets?.length ?? 0}`);
  }

  if (Array.isArray(targets) && targets.length > 0) {
    const page = targets.find((t) => t.type === 'page') ?? targets[0];
    ok('主窗已加载页面', Boolean(page?.url), page?.url?.slice(0, 80));

    // 连上去问几个只有真应用才答得出的问题
    const { WebSocket } = await import('node:worker_threads').then(() => ({ WebSocket: globalThis.WebSocket }));
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        const myId = ++id;
        pending.set(myId, resolve);
        ws.send(JSON.stringify({ id: myId, method, params }));
      });
    await new Promise((r) => ws.addEventListener('open', r));
    await send('Runtime.enable');

    const evaluate = async (expr) => {
      const r = await send('Runtime.evaluate', {
        expression: expr,
        returnByValue: true,
        awaitPromise: true,
      });
      if (r.result?.exceptionDetails) return { error: r.result.exceptionDetails.text };
      return { value: r.result?.result?.value };
    };

    // ⚠️ CDP 连通 ≠ 前端已挂载。React 要等 bundle 解析 + effect 跑完才有 DOM，
    // 早先直接取值得到空 body，会误判成「白屏」—— 那是验证脚本的时序问题，不是产品问题。
    // 这里显式等「body 有可见文字」或超时，把「等」和「判」分开。
    let ready = false;
    for (let i = 0; i < 40; i++) {
      const t = await evaluate('document.body.innerText.trim().length');
      if (typeof t.value === 'number' && t.value > 10) {
        ready = true;
        break;
      }
      await sleep(500);
    }
    ok('前端已挂载（body 有可见文字）', ready);

    // 1) 骨架渲染出来了（不是白屏）
    const bodyText = await evaluate('document.body.innerText.slice(0, 300)');
    ok('页面有可见内容（非白屏）', Boolean(bodyText.value && bodyText.value.trim().length > 0),
      (bodyText.value ?? '').replace(/\s+/g, ' ').slice(0, 60));

    // 2) 没有落在错误页
    const hasErr = await evaluate(
      `!!document.querySelector('.err-boundary, [data-error-boundary]') || /出了点问题|加载失败/.test(document.body.innerText)`,
    );
    ok('没有落到错误兜底页', hasErr.value === false);

    // 3) 版本号：直接问运行时。
    // ⚠️ 别在 body 里找 —— 首次启动进的是引导页，版本号只常驻在设置面板底部（SettingsModal）。
    // 早先在 body innerText 里匹配 `1.x.x` 必然找不到，那是断言位置错了，不是产品没版本号。
    const ver = await evaluate(
      `(async () => { try { const m = await import('/assets/' + ''); } catch(e){} try { return await window.__TAURI_INTERNALS__.invoke('plugin:app|version'); } catch(e){ return 'ERR:'+e; } })()`,
    );
    ok('运行时版本号为 1.8.0', ver.value === '1.8.0', String(ver.value));

    // 4) 库里是干净的（没有任何预置作品）
    const projects = await evaluate(
      `(async () => { try { const r = await window.__TAURI_INTERNALS__.invoke('project_request', {method:'GET', path:'/projects'}); return JSON.stringify(r); } catch(e){ return 'ERR:'+e; } })()`,
    );
    let projCount = -1;
    try {
      const parsed = JSON.parse(projects.value);
      projCount = Array.isArray(parsed) ? parsed.length : (parsed?.projects?.length ?? -1);
    } catch {
      /* 保持 -1 */
    }
    ok('全新库里没有任何预置作品', projCount === 0, `作品数 ${projCount}`);

    // 5) 没有预置 API Key（红线）
    //
    // ⚠️ 这里原来问的是 `/settings` —— **后端没有这个路由**。service.rs 里
    // `/settings` 会走到 `strip_prefix("/projects").ok_or(Error::Missing)` 那条 ⇒ 返回 Err
    // ⇒ 前端 catch 拿回字符串 `"ERR:..."` ⇒ 里面当然没有 `sk-` ⇒ **断言恒 pass，
    // 即使真的预置了 key**。这是「红线项靠一条取不到数的断言守护」，比没有断言更坏：
    // 它给人「已经查过了」的错觉。
    //
    // 现在改用 `/ai/config`（service.rs:88 真实路由），读 `hasKey` 布尔值：
    //   · 后端设计上 api_key 从不出现在返回值里，只给 `hasKey` —— 直接读它比 grep `sk-` 强，
    //     因为 `sk-` 只覆盖一种 key 形态，换个 provider 的 key 就不带这个前缀。
    //   · 同时要求这个响应**必须是合法 JSON 且含 hasKey 字段**，否则判为「取不到数」= FAIL。
    const aiCfg = await evaluate(
      `(async () => { try { const r = await window.__TAURI_INTERNALS__.invoke('project_request', {method:'GET', path:'/ai/config'}); return JSON.stringify(r); } catch(e){ return 'ERR:'+e; } })()`,
    );
    let aiObj = null;
    try {
      aiObj = JSON.parse(aiCfg.value);
    } catch {
      /* 保持 null */
    }
    const cfgReachable = aiObj !== null && typeof aiObj.hasKey === 'boolean';
    ok(
      '能读到 AI 配置（取不到数就不算通过）',
      cfgReachable,
      cfgReachable ? `hasKey=${aiObj.hasKey}` : `响应=${String(aiCfg.value).slice(0, 80)}`,
    );
    ok('出厂没有预置 API Key', cfgReachable && aiObj.hasKey === false, cfgReachable ? `hasKey=${aiObj.hasKey}` : '取不到配置，无从判断');
    ok(
      '出厂没有预置 AI 后端地址 / 模型',
      cfgReachable && !aiObj.baseUrl && !aiObj.model,
      cfgReachable ? `baseUrl=${aiObj.baseUrl || '(空)'} model=${aiObj.model || '(空)'}` : '取不到配置',
    );

    ws.close();
  }
} finally {
  if (child) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    await sleep(1500);
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* ignore */
    }
  }
}

console.log('\n==== 交付包实测 ====');
for (const line of out) console.log(line);
console.log(`\n通过 ${out.length - fail} / 失败 ${fail}`);
if (stderr.trim()) {
  console.log('\n--- exe stderr（前 500 字）---');
  console.log(stderr.slice(0, 500));
}
process.exit(fail === 0 ? 0 : 1);