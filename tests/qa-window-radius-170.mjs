// QA 1.7.0 #12 窗口外框 8px 圆角实机核验（CDP + Win32 取证，双隔离铁律）。
//
// 验证项：
//   1. 三根（.app-shell / .desk-window / .mm-window）computed：border-radius=8px、
//      overflow:hidden、背景不透明；html/body/#root 背景透明（四角像素才透得出去）。
//   2. D160-2 描边 ::after 同步 border-radius:8px（描边与外框弧线重合）。
//   3. 最大化时三根 radius=0（直角）、描边 content:none；还原后恢复 8px。
//   4. transparent:true 与四边缩放兼容性（2026-12-09 用户拍板不可破坏）：
//      - Win32 取证：主窗 WS_THICKFRAME（可缩放）；transparent 走 DWM blur-behind
//        （tao 0.38 实现，不设 WS_EX_LAYERED），四角透明像素由截图肉眼核；
//      - Win32 取证：TAURI_DRAG_RESIZE_BORDERS 子窗存在，向它发 WM_NCHITTEST，
//        四角/四边中点必须返回 HTTOPLEFT/HTTOPRIGHT/HTBOTTOMLEFT/HTBOTTOMRIGHT/
//        HTLEFT/HTRIGHT/HTTOP/HTBOTTOM（这正是真实鼠标缩放的光标判定路径），
//        窗口中心必须 HTTRANSPARENT（点击落进 WebView）。
//      - WM_NCHITTEST 结果与 transparent 无关（tauri-runtime-wry 2.13.0
//        undecorated_resizing.rs 只按 shadow 标志分支），本脚本用真 exe 复核。
//   5. 截图（主窗浅色 / 面板窗 / 脑图窗）供肉眼核四角圆弧。
//   6. **四边中点像素级断言（1.7.0 升级，D160-3）**：三窗 × 浅深两套，
//      最外一行/列的 RGB 必须等于当前主题 --accent（不只是 alpha=255）。
//      D160-3 的缺边发生在 WebView 之外（渲染子窗比客户区大 1px 被裁），
//      WebView 截图看不到——所以浅色一轮同时做 OS 层屏幕直抓比对，
//      并断言 renderer 子窗尺寸不得超出窗口客户区。
//
// 如实取证（CDP/脚本无法覆盖项）：真实鼠标拖边缩放的模态 sizing 循环与 Aero Snap
// 只认 OS 输入队列的真实鼠标，脚本断言的是 WM_NCHITTEST 判定层；拖拽手感留人工复核。
//
// 双隔离：TALEWEAVER_DATA_DIR + WEBVIEW2_USER_DATA_FOLDER。
// 用法：node tests/qa-window-radius-170.mjs [exe路径]
//   （默认 src-tauri/target/release/TaleWeaver.exe；验正式包时显式传 portable exe）
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { join, resolve } from 'node:path';
import {
  launchApp, mainConn, windowConn, readyBookshelf, seedProject, openProject,
  clickRail, clickTb, artifactsDir, until, sleep, buildExe,
} from './qa-160-lib.mjs';

const exe = process.argv[2]
  ? resolve(process.argv[2])
  : buildExe;

/** 读某根的圆角口径（含 ::after 描边与 html/body 背景） */
const radiusScript = rootSel => `(() => {
  const el = document.querySelector(${JSON.stringify(rootSel)});
  if (!el) return null;
  const s = getComputedStyle(el);
  const a = getComputedStyle(el, '::after');
  const bgOf = sel => getComputedStyle(document.querySelector(sel)).backgroundColor;
  return {
    radius: s.borderTopLeftRadius,
    overflow: s.overflow,
    bg: s.backgroundColor,
    afterRadius: a.borderTopLeftRadius,
    // D160-3：描边盒下 / 右各内收 1px，四角半径必须逐角与根盒同心，
    // 只验左上角会漏掉右下 / 右上 / 左下的错值（四角弧线断开的隐患）。
    afterCorners: [
      a.borderTopLeftRadius, a.borderTopRightRadius,
      a.borderBottomRightRadius, a.borderBottomLeftRadius,
    ].map(parseFloat),
    afterInset: [a.top, a.right, a.bottom, a.left].map(parseFloat),
    afterContent: a.content,
    afterBorder: a.borderTopWidth,
    htmlBg: bgOf('html'), bodyBg: bgOf('body'), rootBg: bgOf('#root'),
    maximized: el.classList.contains('maximized'),
  };
})()`;

/** computed 断言：DPI 缩放下 8px 会报 6.4px 之类，用区间不用等值 */
function assertRounded(v, label) {
  assert.ok(v, `${label} 根不存在`);
  const r = parseFloat(v.radius);
  assert.ok(r > 4 && r <= 9, `${label} 圆角异常：${v.radius}`);
  assert.equal(v.overflow, 'hidden', `${label} overflow 应 hidden：${v.overflow}`);
  assert.notEqual(v.bg, 'rgba(0, 0, 0, 0)', `${label} 根背景应不透明：${v.bg}`);
  const ar = parseFloat(v.afterRadius);
  assert.ok(ar > 4 && ar <= 9, `${label} 描边 ::after 圆角异常：${v.afterRadius}`);
  assert.notEqual(v.afterContent, 'none', `${label} 描边 ::after 不应消失`);
  // D160-3 方案 C：描边盒 inset = 0 1px 1px 0（上右下左）
  assert.deepEqual(v.afterInset, [0, 1, 1, 0],
    `${label} 描边应下/右各内收 1px（上右下左），实得 ${JSON.stringify(v.afterInset)}`);
  // 四角同心：左上不减、右上/左下各减 1、右下减 2（两条边都内收）
  const want = [r, r - 1, r - 2, r - 1];
  const got = v.afterCorners;
  for (let i = 0; i < 4; i++) {
    assert.ok(Math.abs(got[i] - want[i]) <= 0.6,
      `${label} 描边第 ${i} 角（左上/右上/右下/左下）应为 ${want[i]}px 才与根盒 ${r}px 同心，` +
      `实得 ${got[i]}px；四角 ${JSON.stringify(got)}。错值会让该角弧线断开（D160-3）`);
  }
  assert.equal(v.htmlBg, 'rgba(0, 0, 0, 0)', `${label} html 背景应透明：${v.htmlBg}`);
  assert.equal(v.bodyBg, 'rgba(0, 0, 0, 0)', `${label} body 背景应透明：${v.bodyBg}`);
  assert.equal(v.rootBg, 'rgba(0, 0, 0, 0)', `${label} #root 背景应透明：${v.rootBg}`);
}
function assertSquareMaximized(v, label) {
  assert.ok(v.maximized, `${label} 未挂 .maximized`);
  assert.equal(parseFloat(v.radius), 0, `${label} 最大化应直角：${v.radius}`);
  assert.equal(v.afterContent, 'none', `${label} 最大化描边应消失`);
}

/** 最小 PNG 解码（IHDR + IDAT zlib + 全部 5 种 filter），只为本脚本像素取证用 */
function decodePng(buf) {
  let pos = 8, w = 0, h = 0, colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    if (type === 'IHDR') { w = buf.readUInt32BE(pos + 8); h = buf.readUInt32BE(pos + 12); colorType = buf[pos + 17]; }
    if (type === 'IDAT') idat.push(buf.subarray(pos + 8, pos + 8 + len));
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const ch = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = w * ch;
  const out = Buffer.alloc(h * stride);
  let rp = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[rp++];
    const row = raw.subarray(rp, rp + stride); rp += stride;
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    const cur = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0, b = prev[x], c = x >= ch ? prev[x - ch] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      cur[x] = v;
    }
  }
  return { w, h, ch, data: out };
}

/** hex → [r,g,b] */
function hexRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
  assert.ok(m, `--accent 应为 6 位 hex：${hex}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** 截图像素断言：四角 alpha=0（圆角透明）、四边中点 alpha=255 且 RGB = 当前主题 accent。
 *  1.7.0 升级：原来只断 alpha，抓不到「描边被内容盖掉」（D160-2）——现在连色值一起断。 */
async function assertCornerPixels(conn, name, label) {
  const accent = await conn.evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()`);
  const want = hexRgb(accent);
  const { data } = await conn.send('Page.captureScreenshot', { format: 'png' });
  const img = decodePng(Buffer.from(data, 'base64'));
  assert.equal(img.ch, 4, `${label} 截图无 alpha 通道（transparent 未生效？）`);
  const px = (x, y) => {
    const i = (y * img.w + x) * img.ch;
    return [img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]];
  };
  for (const [x, y] of [[0, 0], [1, 1], [img.w - 1, 0], [0, img.h - 1], [img.w - 1, img.h - 1]]) {
    assert.equal(px(x, y)[3], 0, `${label} 角 (${x},${y}) 应全透明：${px(x, y)}`);
  }
  // 四边中点：最外或向内 1px 命中 accent 即可。
  // 允许内一的原因：D160-3 方案 C 把下 / 右描边内收 1px，躲开被窗口裁掉的那一条。
  // 「线是否真的在屏幕上可见」由第 7 段屏幕直抓把关（WebView 截图看不见裁切）。
  const edges = {
    top: [[img.w >> 1, 0], [img.w >> 1, 1]],
    bottom: [[img.w >> 1, img.h - 1], [img.w >> 1, img.h - 2]],
    left: [[0, img.h >> 1], [1, img.h >> 1]],
    right: [[img.w - 1, img.h >> 1], [img.w - 2, img.h >> 1]],
  };
  const seen = {};
  const near = p => p.slice(0, 3).every((v, i) => Math.abs(v - want[i]) <= 24);
  for (const [edge, [outerXY, innerXY]] of Object.entries(edges)) {
    const outer = px(...outerXY);
    const inner = px(...innerXY);
    const hit = near(outer) ? outer : near(inner) ? inner : null;
    seen[edge] = hit ? hit.join(',') : `无（外 ${outer.join(',')} / 内 ${inner.join(',')}）`;
    assert.ok(hit,
      `${label} ${edge} 边中点最外或内一格应为 accent(${accent} → ${want.join(',')})，` +
      `实测最外 ${outer.join(',')} / 内一 ${inner.join(',')}；四边 ${JSON.stringify(seen)}`);
    assert.equal(hit[3], 255, `${label} ${edge} 边描边应不透明：${hit}`);
  }
  console.log(`通过：${label} 四角 alpha=0（圆角外透明），四边中点 = ${JSON.stringify(seen)}（accent ${accent}）`);
}

let inst = null;
const sockets = [];
let success = false;
try {
  inst = await launchApp({ exe, tag: 'qa170-radius' });
  const main = await mainConn(inst);
  sockets.push(main);
  await readyBookshelf(main);

  // —— 1. 主窗圆角口径 ——
  const mainR = await main.evaluate(radiusScript('.app-shell'));
  assertRounded(mainR, '主窗');
  console.log(`通过：主窗 radius=${mainR.radius} overflow=${mainR.overflow} 描边圆角=${mainR.afterRadius}，html/body/#root 全透明`);
  await main.shot('radius-170-main-light');
  await assertCornerPixels(main, 'main', '主窗');

  // —— 2. 最大化直角 / 还原恢复（走已授权 toggle_maximize）——
  await main.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|toggle_maximize')`);
  await until(async () => (await main.evaluate(radiusScript('.app-shell')))?.maximized, '最大化类未挂上');
  const maxR = await main.evaluate(radiusScript('.app-shell'));
  assertSquareMaximized(maxR, '主窗最大化');
  await main.shot('radius-170-main-maximized');
  await main.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:window|toggle_maximize')`);
  await until(async () => !(await main.evaluate(radiusScript('.app-shell')))?.maximized, '还原后 .maximized 未摘掉');
  assertRounded(await main.evaluate(radiusScript('.app-shell')), '主窗还原后');
  console.log('通过：最大化直角 + 描边关闭，还原后 8px 圆角恢复');

  // —— 3. Win32 取证：transparent 生效 + 四边 hit-test（真 exe、真 HWND）——
  // PowerShell Add-Type 编译一段只读探测：不注入、不改窗口，只发消息读返回值。
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const psDir = mkdtempSync(join(tmpdir(), 'tw-radius-win32-'));
  const psFile = join(psDir, 'probe.ps1');
  writeFileSync(psFile, `
$code = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class TwProbe {
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr h, int idx);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public static IntPtr FindMain(uint pid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid || !IsWindowVisible(h)) return true;
      // tao 顶层窗类名不固定；直接以「挂着缩放子窗」为特征
      if (FindWindowExW(h, IntPtr.Zero, "TAURI_DRAG_RESIZE_BORDERS", "TAURI_DRAG_RESIZE_WINDOW") != IntPtr.Zero) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static int Hit(IntPtr child, int x, int y) {
    IntPtr lp = (IntPtr)(((y & 0xFFFF) << 16) | (x & 0xFFFF));
    return SendMessageW(child, 0x0084, IntPtr.Zero, lp).ToInt32();
  }
}
'@
Add-Type -TypeDefinition $code -Language CSharp
$appPid = [int]$args[0]
$h = [TwProbe]::FindMain([uint32]$appPid)
if ($h -eq [IntPtr]::Zero) { Write-Output '{"error":"main hwnd not found"}'; exit }
$child = [TwProbe]::FindWindowExW($h, [IntPtr]::Zero, "TAURI_DRAG_RESIZE_BORDERS", "TAURI_DRAG_RESIZE_WINDOW")
$style = [TwProbe]::GetWindowLongW($h, -16)
$exstyle = [TwProbe]::GetWindowLongW($h, -20)
$r = New-Object TwProbe+RECT
[void][TwProbe]::GetWindowRect($child, [ref]$r)
$w = $r.R - $r.L; $ht = $r.B - $r.T
$mx = $r.L + [int]($w/2)
$my = $r.T + [int]($ht/2)
$pts = @{}
$pts['topLeft'] = @($r.L, $r.T)
$pts['top'] = @($mx, $r.T)
$pts['topRight'] = @(($r.R - 1), $r.T)
$pts['left'] = @($r.L, $my)
$pts['right'] = @(($r.R - 1), $my)
$pts['bottomLeft'] = @($r.L, ($r.B - 1))
$pts['bottom'] = @($mx, ($r.B - 1))
$pts['bottomRight'] = @(($r.R - 1), ($r.B - 1))
$pts['center'] = @($mx, $my)
$hits = @{}
foreach ($k in $pts.Keys) { $hits[$k] = [TwProbe]::Hit($child, $pts[$k][0], $pts[$k][1]) }
$out = @{ hwnd = $h.ToInt64(); childFound = ($child -ne [IntPtr]::Zero); style = $style; exstyle = $exstyle; rect = @{ w = $w; h = $ht }; hits = $hits }
$out | ConvertTo-Json -Depth 5 -Compress
`, 'utf8');
  const win32raw = execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile, String(inst.app.pid)],
    { encoding: 'utf8', timeout: 60000 });
  const win32 = JSON.parse(win32raw.trim().split('\n').pop());
  assert.ok(!win32.error, `Win32 探测失败：${win32raw}`);
  assert.ok(win32.childFound, 'TAURI_DRAG_RESIZE_BORDERS 缩放子窗不存在');
  const WS_THICKFRAME = 0x00040000;
  assert.ok((win32.style & WS_THICKFRAME) !== 0, '主窗缺 WS_THICKFRAME（不可缩放）');
  // 取证说明：tao 0.38 的 Windows transparent 走 DwmEnableBlurBehindWindow（空区域），
  // 不设 WS_EX_LAYERED——透明生效的像素证据由截图肉眼核 + 下面的 hit-test 判定层共同覆盖。
  console.log(`取证：主窗 style=0x${(win32.style >>> 0).toString(16)} exstyle=0x${(win32.exstyle >>> 0).toString(16)}（transparent 走 DWM blur-behind，无 LAYERED 属预期）`);
  // HTTRANSPARENT=-1 HTLEFT=10 HTRIGHT=11 HTTOP=12 HTTOPLEFT=13 HTTOPRIGHT=14
  // HTBOTTOM=15 HTBOTTOMLEFT=16 HTBOTTOMRIGHT=17
  const expect = {
    topLeft: 13, top: 12, topRight: 14, left: 10, right: 11,
    bottomLeft: 16, bottom: 15, bottomRight: 17, center: -1,
  };
  for (const [k, v] of Object.entries(expect)) {
    assert.equal(win32.hits[k], v,
      `WM_NCHITTEST ${k} 应为 ${v}，实得 ${win32.hits[k]}（transparent:true 破坏了 ${k} 缩放判定）`);
  }
  console.log(`通过：Win32 取证 WS_THICKFRAME（可缩放）；四角四边 WM_NCHITTEST 全部正确（${JSON.stringify(win32.hits)}），中心 HTTRANSPARENT 点击进 WebView`);
  console.log('待人工复核：真实鼠标拖边缩放手感与 Aero Snap（OS 模态循环只认真实输入；判定层已由上面 WM_NCHITTEST 断言覆盖）。');

  // —— 4. 面板独立窗 + 脑图窗圆角 ——
  const { pid } = await seedProject(main, '圆角核验甲');
  await openProject(main, '圆角核验甲');
  assert.ok(await clickRail(main, '设定'), '找不到设定入口');
  await until(() => main.evaluate(`[...document.querySelectorAll('.tw-panel.set')].some(p => p.getClientRects().length > 0)`), '设定面板未打开');
  await main.evaluate(`(() => {
    const p = [...document.querySelectorAll('.tw-panel.set')].find(x => x.getClientRects().length > 0);
    [...p.querySelectorAll('.tw-list-control button')].find(x => x.title === '在独立窗口中打开此面板').click();
  })()`);
  const pwin = await windowConn(inst, 'view=panel', '面板独立窗未打开');
  sockets.push(pwin);
  await until(() => pwin.evaluate(`Boolean(document.querySelector('.desk-head')?.getClientRects().length)`), '面板窗头部未渲染');
  assertRounded(await pwin.evaluate(radiusScript('.desk-window')), '面板窗');
  await pwin.shot('radius-170-panel');
  await assertCornerPixels(pwin, 'panel', '面板窗');
  console.log('通过：面板独立窗 8px 圆角 + 描边同步 + html/body 透明');

  assert.ok(await clickTb(main, '脑图'), '找不到脑图入口');
  const mwin = await windowConn(inst, 'view=mindmap', '脑图独立窗未打开');
  sockets.push(mwin);
  await until(() => mwin.evaluate(`Boolean(document.querySelector('.mm-strip')?.getClientRects().length && document.querySelector('.mm-canvas')?.getClientRects().length)`), '脑图窗布局未渲染');
  assertRounded(await mwin.evaluate(radiusScript('.mm-window')), '脑图窗');
  await mwin.shot('radius-170-mindmap');
  await assertCornerPixels(mwin, 'mindmap', '脑图窗');
  console.log('通过：脑图独立窗 8px 圆角 + 描边同步 + html/body 透明');

  // —— 5. D160-3：OS 层「渲染子窗不得超出窗口客户区」——
  // 缺下/右边描边的根因是 DPI 125% 下逻辑↔物理往返取整，令
  // Chrome_RenderWidgetHostHWND 比父窗客户区大 1px，::after inset:0 的下/右
  // 那 1px 落在被裁掉的条里。WebView 截图看不到这一层，必须走 Win32。
  const osProbe = mkdtempSync(join(tmpdir(), 'tw-radius-os-'));
  const osFile = join(osProbe, 'probe.ps1');
  writeFileSync(osFile, `
$dpiCode = @'
using System;
using System.Runtime.InteropServices;
public static class TwDpi3 {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
}
'@
Add-Type -TypeDefinition $dpiCode -Language CSharp
[void][TwDpi3]::SetProcessDpiAwarenessContext([IntPtr](-4))
$code = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class TwGeom {
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public static string Report(uint pid) {
    var sb = new StringBuilder("[");
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid || !IsWindowVisible(h)) return true;
      var cn = new StringBuilder(256); GetClassNameW(h, cn, 256);
      if (cn.ToString() != "Tauri Window") return true;
      var tt = new StringBuilder(256); GetWindowTextW(h, tt, 256);
      RECT cr; GetClientRect(h, out cr);
      int cw = cr.R - cr.L, chh = cr.B - cr.T;
      int rw = 0, rh = 0;
      EnumChildWindows(h, (c, l2) => {
        var n = new StringBuilder(256); GetClassNameW(c, n, 256);
        if (n.ToString() == "Chrome_RenderWidgetHostHWND") {
          RECT r; GetWindowRect(c, out r);
          rw = r.R - r.L; rh = r.B - r.T;
        }
        return true;
      }, IntPtr.Zero);
      sb.Append("{\\"title\\":\\"").Append(tt.ToString().Replace("\\\\", "/").Replace("\\"", "'"))
        .Append("\\",\\"clientW\\":").Append(cw).Append(",\\"clientH\\":").Append(chh)
        .Append(",\\"renderW\\":").Append(rw).Append(",\\"renderH\\":").Append(rh)
        .Append(",\\"dpi\\":").Append(GetDpiForWindow(h)).Append("},");
      return true;
    }, IntPtr.Zero);
    if (sb.Length > 1) sb.Length = sb.Length - 1;
    return sb.Append("]").ToString();
  }
}
'@
Add-Type -TypeDefinition $code -Language CSharp
[TwGeom]::Report([uint32][int]$args[0])
`, 'utf8');
  const osRaw = execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', osFile, String(inst.app.pid)],
    { encoding: 'utf8', timeout: 90000 });
  const geom = JSON.parse(osRaw.trim().split('\n').pop());
  assert.ok(Array.isArray(geom) && geom.length >= 3, `应探到三窗，实得：${osRaw}`);
  // 判定口径（2026-12-09 修复后按实测边界修正，勿夸大）：
  //   方案 A 消除的是 **Tauri 侧** 的 logical↔physical 往返取整——已用诊断日志
  //   逐层回读确认「窗口客户区 = WRY_WEBVIEW 容器 = controller.Bounds」精确相等。
  //   但最内层 Chrome_RenderWidgetHostHWND 由 Chromium 按 CSS 视口自建，
  //   仍可能比客户区大 1px，这一层不在 Tauri 可控范围内。
  //   所以这里断言「超出量 ≤ 1px」（回归护栏：若 Tauri 侧换算回退，会出现
  //   多重叠加或更大偏差），真正的「用户看得见四条线」由第 7 段屏幕直抓把关。
  for (const g of geom) {
    const dw = g.renderW - g.clientW, dh = g.renderH - g.clientH;
    console.log(`  OS 几何「${g.title}」客户区 ${g.clientW}x${g.clientH} renderer ${g.renderW}x${g.renderH} 超出 ${dw},${dh} dpi=${g.dpi}`);
    assert.ok(dw <= 1 && dh <= 1,
      `「${g.title}」渲染子窗超出客户区 ${dw}x${dh} 物理像素，超过 1px 说明 Tauri 侧` +
      ` bounds 换算出现叠加误差（D160-3 方案 A 回退）。` +
      `客户区 ${g.clientW}x${g.clientH}，renderer ${g.renderW}x${g.renderH}，dpi=${g.dpi}`);
  }
  console.log('通过 5：三窗渲染子窗超出客户区均 ≤1px（Tauri 侧取整误差已由方案 A 消除；'
    + '残留 ≤1px 属 Chromium 自建子窗，由方案 C 内收兜底，见第 7 段屏幕取证）');

  // —— 6. 深色一轮（1.7.0 #14：溟夜，accent 玫粉）——
  const { pickTheme } = await import('./qa-160-lib.mjs');
  await main.send('Page.bringToFront');
  await pickTheme(main, 'deep-night');
  assertRounded(await main.evaluate(radiusScript('.app-shell')), '主窗（溟夜）');
  await main.shot('radius-170-main-dark');
  await assertCornerPixels(main, 'main-dark', '主窗（溟夜）');
  // 独立窗只在启动时读一次外观；按新主题重读，等价于用户切深色后重开独立窗
  for (const [conn, sel, label, shot] of [
    [pwin, '.desk-window', '面板窗（溟夜）', 'radius-170-panel-dark'],
    [mwin, '.mm-window', '脑图窗（溟夜）', 'radius-170-mindmap-dark'],
  ]) {
    await conn.evaluate(`document.documentElement.dataset.theme = 'deep-night'`);
    await sleep(300);
    assertRounded(await conn.evaluate(radiusScript(sel)), label);
    await conn.shot(shot);
    await assertCornerPixels(conn, shot, label);
  }
  console.log('通过 6：三窗 × 浅深两套，圆角与四边描边色均随主题正确切换');

  // —— 7. D160-3 屏幕层取证（1.7.0 新增，必做）——
  // 第 5 段的 OS 几何只证明「Tauri 侧 bounds 已精确」，不能证明「用户看得见四条线」：
  // 最内层 Chromium 渲染子窗仍可能比客户区大 1px。WebView 截图更是必假绿
  // （线在画布里始终存在）。这里用屏幕直抓 + 分数尺寸组，验真实观感。
  await main.send('Page.bringToFront');
  await pickTheme(main, 'default');
  for (const conn of [pwin, mwin]) {
    await conn.evaluate(`document.documentElement.dataset.theme = 'default'`);
  }
  await sleep(400);
  const { screenProbe, screenEdges } = await import('./win32-screen.mjs');
  const wantLight = hexRgb(await main.evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()`));
  const nearLight = px => px.slice(0, 3).every((v, i) => Math.abs(v - wantLight[i]) <= 24);
  const screenRound = (tag, spec) => {
    const rows = screenProbe(inst.app.pid, artifactsDir, `radius-170-screen-${tag}`, spec);
    assert.ok(rows.length >= 3, `${tag} 应探到三窗，实得 ${rows.length}`);
    for (const row of rows) {
      const e = screenEdges(row.png);
      const seen = {};
      let outerHits = 0;
      for (const edge of ['top', 'bottom', 'left', 'right']) {
        const outer = e[edge];
        const inner = e.inset[edge];
        const atOuter = nearLight(outer);
        if (atOuter) outerHits++;
        const hit = atOuter ? outer : nearLight(inner) ? inner : null;
        seen[edge] = hit
          ? `${hit.slice(0, 3).join(',')}${atOuter ? '(最外)' : '(内一)'}`
          : `无（外 ${outer.slice(0, 3).join(',')} / 内 ${inner.slice(0, 3).join(',')}）`;
        assert.ok(hit,
          `${tag}「${row.title}」${edge} 边屏幕上不可见：最外 ${outer.join(',')} / 内一 ${inner.join(',')}，` +
          `期望 accent(${wantLight.join(',')})；四边 ${JSON.stringify(seen)}。` +
          `客户区 ${row.client.w}x${row.client.h} dpi=${row.dpi} 图=${row.png}（D160-3 回归）`);
      }
      console.log(`  屏幕直抓 ${tag}「${row.title}」四边 = ${JSON.stringify(seen)}；最外命中 ${outerHits}/4`);
    }
    return rows;
  };
  const baseRows = screenRound('base', '');
  const snap5 = n => Math.round(n / 5) * 5;
  screenRound('fraction', baseRows.map(r => `${r.idx}:${snap5(r.client.w) + 2}:${snap5(r.client.h) + 3}`).join(';'));
  console.log('通过 7：三窗 × 原始/分数两组尺寸，屏幕直抓四边描边均可见（D160-3 A+C 修复生效）');

  success = true;
  console.log('QA window-radius-170 全部通过');
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  inst?.app.kill();
}
process.exit(success ? 0 : 1);