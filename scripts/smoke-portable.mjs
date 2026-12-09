// 便携包冒烟：解压 release 里的 zip → 用里面的 exe 启动 → 确认页面能渲染 → 退出
//
// 版本号不再硬编码：默认读 package.json 的 version（出包时三处已同步），
// 也可用命令行第一个参数显式指定要验的版本，例如：
//   node scripts/smoke-portable.mjs 1.4.0
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const VERSION =
  process.argv[2] ?? JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const ZIP = path.join(ROOT, `release/TaleWeaver-Portable-${VERSION}.zip`);
console.log("portable zip:", ZIP);
const TMP = path.join(os.tmpdir(), "tw-smoke");
const PORT = 9335;

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
// 用 Windows 自带解压（等价于用户双击解压）
execFileSync("powershell", [
  "-NoProfile",
  "-Command",
  `Expand-Archive -LiteralPath '${ZIP}' -DestinationPath '${TMP}\\app' -Force`,
]);
const exePath = path.join(TMP, "app", "TaleWeaver.exe");
if (!fs.existsSync(exePath)) throw new Error("解压后没有 TaleWeaver.exe");
const readme = path.join(TMP, "app", "使用说明.txt");
console.log("readme exists:", fs.existsSync(readme));
const data = path.join(TMP, "data");
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(path.join(TMP, "webview"), { recursive: true });

const exe = spawn(exePath, [], {
  env: {
    ...process.env,
    TALEWEAVER_DATA_DIR: data,
    WEBVIEW2_USER_DATA_FOLDER: path.join(TMP, "webview"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
  },
  stdio: "ignore",
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitPage(timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch {}
    await sleep(400);
  }
  return null;
}

function connect(url) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
    };
    ws.onopen = () =>
      resolve({
        send: (method, params = {}) =>
          new Promise((res) => {
            const mid = ++id;
            pending.set(mid, res);
            ws.send(JSON.stringify({ id: mid, method, params }));
          }),
      });
  });
}

const run = async () => {
  const page = await waitPage();
  if (!page) throw new Error("窗口没起来");
  const cdp = await connect(page.webSocketDebuggerUrl);
  await cdp.send("Runtime.enable");
  await sleep(2500);
  const r = await cdp.send("Runtime.evaluate", {
    expression: `JSON.stringify({ title: document.title, text: document.body.innerText.slice(0, 80), hasOnboarding: !!document.querySelector(".onboarding"), hasShelf: !!document.querySelector(".bookshelf") })`,
    returnByValue: true,
  });
  console.log("page:", r.result?.result?.value);
};

run()
  .catch((e) => console.error("FAILED:", e.message))
  .finally(async () => {
    await sleep(300);
    try {
      exe.kill();
    } catch {}
    await sleep(1200);
    try {
      fs.rmSync(TMP, { recursive: true, force: true });
    } catch {
      // WebView 目录偶尔还被占用，留着无妨
    }
  });
