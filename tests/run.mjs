// 前端回归闸：`npm test`
//
// 为什么不是 vitest：这个仓库从来没装过前端测试框架，而"能不能在自己的机器上
// 一条命令跑绿"是这条闸存在的前提。esbuild 已经是构建依赖（0.21.5），拿它把
// 测试入口打成一个 ESM 文件直接丢给 node 跑，零新增依赖、零网络。
//
// 两步：
//   1. 静态不变量（源码级）——1.8.0 事故的直接成因是 `stopRef.current.stop`
//      只有置 true 没有复位。这类"少一行"的缺陷造不出运行期夹具，但源码里写得出来。
//   2. 行为测试（跑出来的）——判定链路的调用次数、回填、回落、fatal 短路、解析比例闸。
//
// 任何一项红 → 退出码 1。

import { build } from "esbuild";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const outDir = join(here, ".out");

mkdirSync(outDir, { recursive: true });

let failed = 0;
function pass(label) {
  console.log(`PASS  ${label}`);
}
function fail(label, detail = "") {
  failed += 1;
  console.error(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
}

// ── 1. 静态不变量 ─────────────────────────────────────────────────────────
function staticChecks() {
  const dialogPath = join(root, "src", "components", "MindMapConvertDialog.tsx");
  let src = "";
  try {
    src = readFileSync(dialogPath, "utf8");
  } catch {
    fail("[static] MindMapConvertDialog.tsx is readable", dialogPath);
    return;
  }

  const setsStop = /stopRef\.current\.stop\s*=\s*true/.test(src);
  const clearsStop = /stopRef\.current\.stop\s*=\s*false/.test(src);
  if (!setsStop) {
    fail("[static] Dialog still uses stopRef.current.stop = true", "语法变了，请同步更新本条闸");
  } else if (!clearsStop) {
    fail(
      "[static] every stopRef.stop = true has a reset",
      "全文件只置 true 不复位 → 开发模式 StrictMode 的「挂载→清理→再挂载」会把判定永久卡在「已中断」",
    );
  } else {
    pass("[static] stopRef.current.stop is reset before judging");
  }

  // 判定面板必须能在配置不全时给出可操作的话，而不是只显示「AI 未判出」
  if (/setAiPhase\(\s*"blocked"\s*\)/.test(src)) {
    pass("[static] dialog still has an explicit blocked phase for 剧本四类");
  } else {
    console.warn("warn  [static] 没找到 setAiPhase(\"blocked\")，剧本四类的配置拦截可能被绕过");
  }

  // 2.0.1：AI 配置的写操作不许再吞错。设置页「设为默认 / 删除模型」以前是
  // `activateAiModel(...).catch(() => {})`，后端拒绝（条目缺地址、ai.json 写不进去）时
  // 用户点完看不到任何提示。这里按文件禁掉这个写法，逼后续改动把错误显出来。
  const settingsPath = join(here, "..", "src", "components", "SettingsModal.tsx");
  let settingsSrc = "";
  try {
    settingsSrc = readFileSync(settingsPath, "utf8");
  } catch {
    fail("[static] SettingsModal.tsx is readable", settingsPath);
    return;
  }
  const swallowed = /(activateAiModel|clearBackendAiConfig)\([^)]*\)\s*\.catch\(/.exec(settingsSrc);
  if (swallowed) {
    fail(
      "[static] activateAiModel / clearBackendAiConfig 的错误必须显出来",
      `找到了被吞掉的写法：${swallowed[0]}（应改成 try/catch + setAiMsg）`,
    );
  } else {
    pass("[static] AI 配置写入失败不会被 SettingsModal 吞掉");
  }

  // 2.0.2：关窗落盘握手。Alt+F4 / 任务栏关闭走 Rust 的 CloseRequested，不经自绘 X 按钮。
  // 以前那里直接 exit(0)，400ms 防抖里的最后一段草稿会被带走。这里钉住两端的接线，
  // 免得以后有人「简化」掉 prevent_close 或漏接 before-quit。
  const mainRs = join(here, "..", "src-tauri", "src", "main.rs");
  const appPath = join(here, "..", "src", "App.tsx");
  let mainSrc = "";
  let appSrc = "";
  try {
    mainSrc = readFileSync(mainRs, "utf8");
    appSrc = readFileSync(appPath, "utf8");
  } catch (e) {
    fail("[static] main.rs / App.tsx 可读", String(e));
    return;
  }
  const guards = [
    [/WindowEvent::CloseRequested[\s\S]{0,900}?api\.prevent_close\(\)/, "CloseRequested 里要先 prevent_close 再请前端落盘"],
    [/emit\(BEFORE_QUIT/, "Rust 要发 tw:before-quit 事件"],
    [/fn quit_after_flush\(app: AppHandle\)/, "要有 quit_after_flush 命令"],
    [/generate_handler!\[[\s\S]*?quit_after_flush/, "quit_after_flush 必须注册进 generate_handler"],
    [/listen\(\s*"tw:before-quit"/, "App.tsx 要监听 tw:before-quit"],
    [/invoke\(\s*"quit_after_flush"\s*\)/, "落完盘要回 quit_after_flush"],
  ];
  for (const [re, label] of guards) {
    const ok = re.test(mainSrc) || re.test(appSrc);
    if (ok) pass(`[static] ${label}`);
    else fail(`[static] ${label}`, "关窗会绕过落盘，防抖里的草稿会丢");
  }
}

// ── 2. 行为测试 ───────────────────────────────────────────────────────────
//
// 每个 spec 单独打包成一个 ESM 再 import（不能并列成一个 outfile，esbuild 不允许）。
// `stubClient` 只给需要打桩 `src/api/client` 的 spec 用；纯函数 spec 不挂插件。
const SPECS = [
  { entry: "convertJudge.e2e.ts", out: "convertJudge.mjs", stubClient: true },
  { entry: "planningKeys.e2e.ts", out: "planningKeys.mjs", stubClient: false },
  { entry: "stampNode.e2e.ts", out: "stampNode.mjs", stubClient: false },
];

function clientStubPlugin() {
  return [
    {
      name: "stub-ai-client",
      setup(b) {
        // 只顶 `src/api/client`；相对路径在 onResolve 里已解析成 import 原样字符串，
        // 所以按「以 api/client 结尾」匹配即可
        b.onResolve({ filter: /(^|\/)api\/client(\.ts)?$/ }, () => ({
          path: join(here, "stubClient.ts"),
        }));
      },
    },
  ];
}

async function behaviorTests() {
  for (const spec of SPECS) {
    const out = join(outDir, spec.out);
    try {
      await build({
        entryPoints: [join(here, spec.entry)],
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node20",
        outfile: out,
        logLevel: "warning",
        legalComments: "none",
        plugins: spec.stubClient ? clientStubPlugin() : [],
      });
    } catch (e) {
      fail(`[build] ${spec.entry}`, e?.message ?? String(e));
      continue;
    }

    try {
      await import(pathToFileURL(out).href);
    } catch (e) {
      failed += 1;
      console.error(`\n${e?.stack ?? e?.message ?? String(e)}`);
    }
  }
}

staticChecks();
await behaviorTests();

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exitCode = 1;
} else {
  console.log("\nall front-end checks passed");
}
