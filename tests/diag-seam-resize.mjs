// D160-3 对照实验：把窗口调到「逻辑尺寸 × DPI 为整数」与「含 .5」两组，
// 各自量 WebView 视口 / 客户区 / 渲染子窗矩形 + 屏幕直抓四边中点像素。
// 目的：坐实「DPI 125% 下逻辑↔物理取整使 WebView 比客户区多 1px，下/右描边被裁」。
//
// 用法：node tests/diag-seam-resize.mjs [exe路径] [tag]
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  launchApp, mainConn, windowConn, readyBookshelf, seedProject, openProject,
  clickRail, clickTb, artifactsDir, until, sleep, defaultExe,
} from './qa-160-lib.mjs';

const exe = resolve(process.argv[2] ?? defaultExe);
const TAG = process.argv[3] ?? '160';

/** 只探测 + 抓屏，不改任何窗口状态；$arg2 = 输出前缀 */
const PS = `
$dpiCode = @'
using System;
using System.Runtime.InteropServices;
public static class TwDpi2 {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
}
'@
Add-Type -TypeDefinition $dpiCode -Language CSharp
[void][TwDpi2]::SetProcessDpiAwarenessContext([IntPtr](-4))

$code = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class TwWin2 {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public static System.Collections.Generic.List<IntPtr> Tops(uint pid) {
    var list = new System.Collections.Generic.List<IntPtr>();
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h)) {
        var sb = new StringBuilder(256); GetClassNameW(h, sb, 256);
        if (sb.ToString() == "Tauri Window") list.Add(h);
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
  public static string Renderer(IntPtr h) {
    var found = "";
    EnumChildWindows(h, (c, l) => {
      var cn = new StringBuilder(256); GetClassNameW(c, cn, 256);
      if (cn.ToString() == "Chrome_RenderWidgetHostHWND") {
        RECT r; GetWindowRect(c, out r);
        found = r.L + "," + r.T + "," + r.R + "," + r.B;
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@
Add-Type -TypeDefinition $code -Language CSharp
Add-Type -AssemblyName System.Drawing
$appPid = [int]$args[0]
$outDir = $args[1]
$prefix = $args[2]
$resizeSpec = $args[3]   # 形如 "idx:w:h;idx:w:h"（物理客户区尺寸），空串表示不改
# 先把三窗横向铺开，避免互相遮挡污染屏幕直抓（默认位置是层叠的）
$topsInit = [TwWin2]::Tops([uint32]$appPid)
$cursorX = 0
$cursorY = 0
foreach ($h in $topsInit) {
  $r0 = New-Object TwWin2+RECT
  [void][TwWin2]::GetWindowRect($h, [ref]$r0)
  $w0 = $r0.R - $r0.L
  # 屏宽放不下就换行，保证三窗互不遮挡（SWP_NOZORDER|SWP_NOACTIVATE|SWP_NOSIZE）
  if (($cursorX + $w0) -gt 1900) { $cursorX = 0; $cursorY = $cursorY + 960 }
  [void][TwWin2]::SetWindowPos($h, [IntPtr]::Zero, $cursorX, $cursorY, 0, 0, 0x15)
  $cursorX = $cursorX + $w0 + 8
}
Start-Sleep -Milliseconds 600
if ($resizeSpec -ne "") {
  $tops0 = [TwWin2]::Tops([uint32]$appPid)
  foreach ($item in $resizeSpec.Split(';')) {
    $parts = $item.Split(':')
    $i = [int]$parts[0]
    $w = [int]$parts[1]
    $h = [int]$parts[2]
    if ($i -lt $tops0.Count) {
      # SWP_NOMOVE(2) | SWP_NOZORDER(4) | SWP_NOACTIVATE(0x10)
      [void][TwWin2]::SetWindowPos($tops0[$i], [IntPtr]::Zero, 0, 0, $w, $h, 0x16)
    }
  }
  Start-Sleep -Milliseconds 900
}
$tops = [TwWin2]::Tops([uint32]$appPid)
$rows = @()
$idx = 0
foreach ($h in $tops) {
  $title = New-Object System.Text.StringBuilder 256
  [void][TwWin2]::GetWindowTextW($h, $title, 256)
  $wr = New-Object TwWin2+RECT
  [void][TwWin2]::GetWindowRect($h, [ref]$wr)
  $cr = New-Object TwWin2+RECT
  [void][TwWin2]::GetClientRect($h, [ref]$cr)
  $w = $wr.R - $wr.L
  $ht = $wr.B - $wr.T
  [void][TwWin2]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds 400
  $scr = New-Object System.Drawing.Bitmap ([int]$w), ([int]$ht)
  $sg = [System.Drawing.Graphics]::FromImage($scr)
  $sg.CopyFromScreen($wr.L, $wr.T, 0, 0, (New-Object System.Drawing.Size ([int]$w), ([int]$ht)))
  $sg.Dispose()
  $scPath = Join-Path $outDir ($prefix + "-" + $idx + ".png")
  $scr.Save($scPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $scr.Dispose()
  $rows += @{
    idx = $idx
    title = $title.ToString()
    dpi = [TwWin2]::GetDpiForWindow($h)
    win = @{ l = $wr.L; t = $wr.T; w = $w; h = $ht }
    client = @{ w = $cr.R; h = $cr.B }
    renderer = [TwWin2]::Renderer($h)
    png = $scPath
  }
  $idx = $idx + 1
}
$rows | ConvertTo-Json -Depth 6 -Compress
`;

/** 跑一次 PowerShell 探测；resizeSpec 为空则纯测量 */
function probe(pid, prefix, resizeSpec = '') {
  const dir = mkdtempSync(join(tmpdir(), 'tw-resize-'));
  const psFile = join(dir, 'probe.ps1');
  writeFileSync(psFile, PS, 'utf8');
  const raw = execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile,
      String(pid), artifactsDir, prefix, resizeSpec],
    { encoding: 'utf8', timeout: 180000 });
  const rows = JSON.parse(raw.trim().split('\n').pop());
  return Array.isArray(rows) ? rows : [rows];
}

let inst = null;
const sockets = [];
try {
  inst = await launchApp({ exe, tag: `diag-resize-${TAG}` });
  const main = await mainConn(inst);
  sockets.push(main);
  await readyBookshelf(main);
  await seedProject(main, '取整对照甲', ['正文一段。']);
  await openProject(main, '取整对照甲');
  await clickRail(main, '设定');
  await until(() => main.evaluate(`[...document.querySelectorAll('.tw-list-control button')].some(b => b.title === '在独立窗口中打开此面板')`), '设定面板控制行未出现');
  await main.evaluate(`[...document.querySelectorAll('.tw-list-control button')].find(b => b.title === '在独立窗口中打开此面板').click()`);
  const pwin = await windowConn(inst, 'view=panel', '面板独立窗未打开');
  sockets.push(pwin);
  await until(() => pwin.visible('.desk-window'), '面板窗根未渲染');
  await main.send('Page.bringToFront');
  await clickTb(main, '脑图');
  const mwin = await windowConn(inst, 'view=mindmap', '脑图独立窗未打开');
  sockets.push(mwin);
  await until(() => mwin.visible('.mm-window'), '脑图窗根未渲染');
  await sleep(1200);

  const conns = [['mindmap', mwin], ['panel', pwin], ['main', main]];
  const connOf = Object.fromEntries(conns);
  const kindOfTitle = title => (title.includes('脑图') ? 'mindmap' : title.includes('设定') ? 'panel' : 'main');

  /** 每窗自己的视口 + CDP 窗口矩形（screenX/screenY 是 CSS 像素，×dpr 得物理） */
  const viewport = async () => {
    const out = {};
    for (const [label, conn] of conns) {
      const v = await conn.evaluate(`({ iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio, sx: window.screenX, sy: window.screenY })`);
      out[label] = v;
    }
    return out;
  };

  const report = async (prefix, resizeSpec) => {
    const rows = probe(inst.app.pid, prefix, resizeSpec);
    const vp = await viewport();
    console.log(`\n===== ${prefix} ${resizeSpec ? `(resize ${resizeSpec})` : '(原始尺寸)'} =====`);
    for (const r of rows) {
      const kind = kindOfTitle(r.title);
      const v = vp[kind] ?? {};
      const rend = r.renderer ? r.renderer.split(',').map(Number) : null;
      const dw = rend ? rend[2] - rend[0] - r.client.w : null;
      const dh = rend ? rend[3] - rend[1] - r.client.h : null;
      console.log(`${kind.padEnd(8)} 客户区=${r.client.w}x${r.client.h} 逻辑=${(r.client.w / 1.25).toFixed(2)}x${(r.client.h / 1.25).toFixed(2)} rendererDelta=${dw},${dh} 视口=${v.iw}x${v.ih} 屏幕物理=(${Math.round(v.sx * v.dpr)},${Math.round(v.sy * v.dpr)}) 图=${r.png}`);
    }
    return rows;
  };

  // 第 0 组：原始尺寸（主窗 1638x1088、面板 1288x900、脑图 1475x950）
  const base = await report('resize-base', '');
  const idxOf = kind => base.find(r => (kind === 'mindmap' ? r.title.includes('脑图') : kind === 'panel' ? r.title.includes('设定') : !r.title.includes('脑图') && !r.title.includes('设定')))?.idx;

  // 第 1 组：全部对齐到 5 物理像素（= 4 逻辑像素）的整数倍 → 逻辑值必为整数
  const snap5 = n => Math.round(n / 5) * 5;
  const spec1 = base.map(r => `${r.idx}:${snap5(r.client.w)}:${snap5(r.client.h)}`).join(';');
  await report('resize-aligned', spec1);

  // 第 2 组：故意回到含 .5 的尺寸（物理宽高位 = 2 mod 5）→ 逻辑值带 .6/.2
  const spec2 = base.map(r => `${r.idx}:${snap5(r.client.w) + 2}:${snap5(r.client.h) + 2}`).join(';');
  await report('resize-fraction', spec2);

  // 第 3 组：再回到整数组，确认可逆（排除「一次性初始化」解释）
  await report('resize-aligned2', spec1);

  console.log('\nDONE diag-seam-resize');
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  inst?.app.kill();
}