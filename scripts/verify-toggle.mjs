// 一次性验证：侧栏收放按钮的箭头方向与形状（验证完删除）
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ROOT = "C:/Users/1/WorkBuddy/spaces/2026_12_06_03-58-59/taleweaver";
const EXE = path.join(ROOT, "src-tauri/target/release/TaleWeaver.exe");
const TMP = path.join(os.tmpdir(), "tw-toggle");
const PORT = 9336;

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(path.join(TMP, "data"), { recursive: true });
fs.mkdirSync(path.join(TMP, "webview"), { recursive: true });

const exe = spawn(EXE, [], {
  env: {
    ...process.env,
    TALEWEAVER_DATA_DIR: path.join(TMP, "data"),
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
      const p = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (p) return p;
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

async function evaluate(cdp, expression) {
  const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
}

async function shot(cdp, file) {
  const r = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(file, Buffer.from(r.result.data, "base64"));
}

const probe = `(() => {
  const t = document.querySelector(".tw-left-toggle");
  const s = document.querySelector(".tw-side-toggle");
  const read = (el) => {
    if (!el) return null;
    const cs = getComputedStyle(el);
    const path = el.querySelector("path");
    return {
      radius: cs.borderRadius,
      borderLeft: cs.borderLeftWidth,
      borderRight: cs.borderRightWidth,
      path: path ? path.getAttribute("d") : null,
      svgTransform: el.querySelector("svg") ? getComputedStyle(el.querySelector("svg")).transform : null,
      title: el.getAttribute("title"),
    };
  };
  return JSON.stringify({ left: read(t), side: read(s) });
})()`;

const run = async () => {
  const page = await waitPage();
  if (!page) throw new Error("窗口没起来");
  const cdp = await connect(page.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await sleep(2500);

  await evaluate(
    cdp,
    `(async () => {
      localStorage.setItem("tw.onboarding", JSON.stringify({ done: true, type: "novel" }));
      const inv = window.__TAURI__.core.invoke;
      const p = await inv("project_request", { method: "POST", path: "/projects", body: { type: "novel", title: "按钮验证" } });
      const d = await inv("project_request", { method: "POST", path: "/projects/" + p.id + "/documents", body: { title: "第一章" } });
      return d.id;
    })()`,
  );

  const enter = async () => {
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
      })()`,
    );
    await sleep(800);
  };

  // 默认布局
  await evaluate(cdp, `localStorage.setItem("tw.sidebarSwap", "0")`);
  await enter();
  console.log("default:", await evaluate(cdp, probe));
  await shot(cdp, path.join(TMP, "default.png"));

  // 互换布局
  await evaluate(cdp, `localStorage.setItem("tw.sidebarSwap", "1")`);
  await enter();
  console.log("swapped:", await evaluate(cdp, probe));
  await shot(cdp, path.join(TMP, "swapped.png"));

  // 互换 + 收起章节树，看按钮形状与箭头
  await evaluate(cdp, `document.querySelector(".tw-left-toggle").click()`);
  await sleep(900);
  console.log("swapped-collapsed:", await evaluate(cdp, probe));
  await shot(cdp, path.join(TMP, "swapped-collapsed.png"));
  console.log("tmp:", TMP);
};

run()
  .catch((e) => console.error("FAILED:", e.message))
  .finally(async () => {
    await sleep(400);
    try {
      exe.kill();
    } catch {}
  });
