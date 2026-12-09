// 一次性验证：侧栏互换时面板宽度是否按布局分别记忆（验证完删除）
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ROOT = "C:/Users/1/WorkBuddy/spaces/2026_12_06_03-58-59/taleweaver";
const EXE = path.join(ROOT, "src-tauri/target/release/TaleWeaver.exe");
const TMP = path.join(os.tmpdir(), "tw-swap-width");
const DATA = path.join(TMP, "data");
const PROFILE = path.join(TMP, "webview");
const PORT = 9334;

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
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitTarget(timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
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
  const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
}

async function enterWriter(cdp) {
  return evaluate(
    cdp,
    `(async () => {
      const card = document.querySelector(".shelf-grid .shelf-card:not(.preview-card)");
      if (card) card.click();
      await new Promise(r => setTimeout(r, 2500));
      const rail = [...document.querySelectorAll(".rail-btn")].find(b => b.title && b.title.includes("大纲"));
      if (rail) rail.click();
      await new Promise(r => setTimeout(r, 1000));
      const panel = document.querySelector(".panel");
      return panel ? Math.round(panel.getBoundingClientRect().width) : -1;
    })()`,
  );
}

const run = async () => {
  const page = await waitTarget();
  const cdp = await connect(page.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await sleep(2500);

  await evaluate(
    cdp,
    `(async () => {
      localStorage.setItem("tw.onboarding", JSON.stringify({ done: true, type: "novel" }));
      // 两份宽度记忆：常规 320，互换 480
      localStorage.setItem("tw.panelWidths", JSON.stringify({ outline: 320 }));
      localStorage.setItem("tw.panelWidths:swap", JSON.stringify({ outline: 480 }));
      localStorage.setItem("tw.leftWidth", "260");
      localStorage.setItem("tw.leftWidth:swap", "220");
      const inv = window.__TAURI__.core.invoke;
      const p = await inv("project_request", { method: "POST", path: "/projects", body: { type: "novel", title: "宽度验证" } });
      const g = await inv("project_request", { method: "POST", path: "/projects/" + p.id + "/groups", body: { title: "第一卷" } });
      await inv("project_request", { method: "POST", path: "/projects/" + p.id + "/documents", body: { title: "第一章", groupId: g.id } });
      return p.id;
    })()`,
  );

  // 常规布局
  await evaluate(cdp, `localStorage.setItem("tw.sidebarSwap", "0")`);
  await cdp.send("Page.reload");
  await sleep(3000);
  const normalPanel = await enterWriter(cdp);
  const normalTree = await evaluate(cdp, `Math.round(document.querySelector(".chapter-tree").getBoundingClientRect().width)`);

  // 互换布局
  await evaluate(cdp, `localStorage.setItem("tw.sidebarSwap", "1")`);
  await cdp.send("Page.reload");
  await sleep(3000);
  const swappedPanel = await enterWriter(cdp);
  const swappedTree = await evaluate(cdp, `Math.round(document.querySelector(".chapter-tree").getBoundingClientRect().width)`);

  // 切回常规，确认没有被互换时的拖动污染
  await evaluate(cdp, `localStorage.setItem("tw.sidebarSwap", "0")`);
  await cdp.send("Page.reload");
  await sleep(3000);
  const backPanel = await enterWriter(cdp);

  console.log(
    JSON.stringify(
      { normalPanel, swappedPanel, backPanel, normalTree, swappedTree },
      null,
      1,
    ),
  );
  cdp.close();
};

run()
  .catch((e) => console.error("FAILED:", e.message))
  .finally(async () => {
    await sleep(500);
    try {
      exe.kill();
    } catch {}
    rm(TMP);
  });
