// 一次性验证脚本：左右侧栏互换（不入库，验证完删除）
// 用法：node scripts/verify-swap.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ROOT = "C:/Users/1/WorkBuddy/spaces/2026_12_06_03-58-59/taleweaver";
const EXE = path.join(ROOT, "src-tauri/target/release/TaleWeaver.exe");
const TMP = path.join(os.tmpdir(), "tw-swap-verify");
const DATA = path.join(TMP, "data");
const PROFILE = path.join(TMP, "webview");
const PORT = 9333;

function rm(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {}
}
rm(TMP);
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(PROFILE, { recursive: true });

const exe = spawn(EXE, [], {
  env: {
    ...process.env,
    TALEWEAVER_DATA_DIR: DATA,
    WEBVIEW2_USER_DATA_FOLDER: PROFILE,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
  },
  stdio: "ignore",
  detached: false,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function targets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  return res.json();
}

async function waitTarget(timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const list = await targets();
      const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch {}
    await sleep(500);
  }
  throw new Error("CDP 未就绪");
}

function connect(url) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    };
    ws.onopen = () =>
      resolve({
        send(method, params = {}) {
          return new Promise((res) => {
            const mid = ++id;
            pending.set(mid, res);
            ws.send(JSON.stringify({ id: mid, method, params }));
          });
        },
        close: () => ws.close(),
      });
  });
}

async function evaluate(cdp, expression) {
  const r = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.result?.exceptionDetails) {
    throw new Error(JSON.stringify(r.result.exceptionDetails));
  }
  return r.result?.result?.value;
}

async function shot(cdp, file) {
  const r = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(file, Buffer.from(r.result.data, "base64"));
  console.log("shot:", file);
}

const run = async () => {
  const page = await waitTarget();
  const cdp = await connect(page.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await sleep(2500);

  // 播种：一个作品 + 一卷 + 三章
  const seed = await evaluate(
    cdp,
    `(async () => {
      localStorage.setItem("tw.onboarding", JSON.stringify({ done: true, type: "novel" }));
      const inv = window.__TAURI__.core.invoke;
      const p = await inv("project_request", { method: "POST", path: "/projects", body: { type: "novel", title: "布局验证" } });
      const g = await inv("project_request", { method: "POST", path: "/projects/" + p.id + "/groups", body: { title: "第一卷" } });
      await inv("project_request", { method: "POST", path: "/projects/" + p.id + "/documents", body: { title: "第一章 起风", groupId: g.id } });
      await inv("project_request", { method: "POST", path: "/projects/" + p.id + "/documents", body: { title: "第二章 落雨", groupId: g.id } });
      await inv("project_request", { method: "POST", path: "/projects/" + p.id + "/documents", body: { title: "第三章 归途", groupId: g.id } });
      return p.id;
    })()`,
  );
  console.log("project:", seed);

  // 回书架 → 进写作页 → 开大纲面板
  await cdp.send("Page.reload");
  await sleep(3000);
  const opened = await evaluate(
    cdp,
    `(async () => {
      const card = document.querySelector(".shelf-grid .shelf-card:not(.preview-card)");
      if (!card) return "no-card:" + document.body.innerText.slice(0, 120);
      card.click();
      await new Promise(r => setTimeout(r, 2500));
      const rail = [...document.querySelectorAll(".rail-btn")].find(b => b.title && b.title.includes("大纲"));
      if (rail) rail.click();
      await new Promise(r => setTimeout(r, 1200));
      return "ok";
    })()`,
  );
  console.log("open:", opened);
  await sleep(1200);
  await shot(cdp, path.join(TMP, "A-default.png"));

  // 切到互换布局
  await evaluate(cdp, `localStorage.setItem("tw.sidebarSwap", "1")`);
  await cdp.send("Page.reload");
  await sleep(3000);
  await evaluate(
    cdp,
    `(async () => {
      const card = document.querySelector(".shelf-grid .shelf-card:not(.preview-card)");
      if (card) card.click();
      await new Promise(r => setTimeout(r, 2500));
      const rail = [...document.querySelectorAll(".rail-btn")].find(b => b.title && b.title.includes("大纲"));
      if (rail) rail.click();
      await new Promise(r => setTimeout(r, 1200));
      return "ok";
    })()`,
  );
  await sleep(1200);
  await shot(cdp, path.join(TMP, "B-swapped.png"));

  // 输出结构信息，便于判定顺序与边框
  const info = await evaluate(
    cdp,
    `(() => {
      const body = document.querySelector(".writer-body");
      const kids = [...body.children].map(el => ({
        cls: el.className,
        x: Math.round(el.getBoundingClientRect().x),
        w: Math.round(el.getBoundingClientRect().width),
        bl: getComputedStyle(el).borderLeftWidth,
        br: getComputedStyle(el).borderRightWidth,
      }));
      const panel = document.querySelector(".panel");
      const inner = panel ? [...panel.querySelectorAll(".tw-panel > *")].map(el => ({
        cls: el.className,
        x: Math.round(el.getBoundingClientRect().x),
        w: Math.round(el.getBoundingClientRect().width),
      })) : [];
      return JSON.stringify({ kids, inner }, null, 1);
    })()`,
  );
  console.log(info);
  fs.writeFileSync(path.join(TMP, "layout.json"), info);

  cdp.close();
};

run()
  .catch((e) => {
    console.error("FAILED:", e.message);
  })
  .finally(async () => {
    await sleep(500);
    try {
      exe.kill();
    } catch {}
    console.log("tmp:", TMP);
  });
