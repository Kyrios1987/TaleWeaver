// 一次性 CDP 驱动：连到 TaleWeaver 的 WebView2 页面，执行 JS，打印结果。
// 用法：node cdp.mjs "JS 表达式"（表达式可含 await）
const expr = process.argv.slice(2).join(" ");
if (!expr) {
  console.error("用法: node cdp.mjs \"<js>\"");
  process.exit(1);
}
const list = await (await fetch("http://127.0.0.1:9222/json")).json();
const page = list.find((t) => t.type === "page");
if (!page) {
  console.error("没有找到 page target");
  process.exit(1);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
};
const call = (method, params = {}) =>
  new Promise((res, rej) => {
    const myId = ++id;
    pending.set(myId, (m) => (m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result)));
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
await new Promise((r) => (ws.onopen = r));
try {
  const r = await call("Runtime.evaluate", {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    console.error("异常:", r.exceptionDetails.text, r.exceptionDetails.exception?.description ?? "");
    process.exit(2);
  }
  const v = r.result?.value;
  console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));
} finally {
  ws.close();
}
