// D160-3 取证（OS 层）：窗口矩形 vs WebView 客户区矩形 vs CSS 视口 vs 屏幕真实合成结果。
//
// 关键点：探测进程必须先声明 Per-Monitor-V2 DPI aware，否则 GetWindowRect / GetClientRect
// 返回的是被 DPI 虚拟化的逻辑坐标（125% 缩放下比真实物理值小 20%），
// 据此建的 Bitmap 会把 PrintWindow 结果左上裁切，得出假结论。
// 因此 DPI 声明放在独立的 TwDpi 类型里、Add-Type 之后立刻调用，先于任何窗口查询。
//
// 每个顶层窗取：GetWindowRect / GetClientRect（物理）、style / exstyle、DPI、子窗矩形；
// 再抓两份图：PrintWindow(PW_RENDERFULLCONTENT) 与「屏幕区域直抓」（真正的最终合成结果）。
// 用法：node tests/diag-seam-win32.mjs [exe路径] [tag]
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

const PS = `
$dpiCode = @'
using System;
using System.Runtime.InteropServices;
public static class TwDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
}
'@
Add-Type -TypeDefinition $dpiCode -Language CSharp
# DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
$dpiOk = [TwDpi]::SetProcessDpiAwarenessContext([IntPtr](-4))
$dpiMode = "PerMonitorV2"
if (-not $dpiOk) {
  # 回退：PROCESS_PER_MONITOR_DPI_AWARE = 2
  $hr = [TwDpi]::SetProcessDpiAwareness(2)
  $dpiMode = "ShCorePerMonitor(hr=$hr)"
}

$code = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class TwWin {
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr h, int idx);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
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
  public static string Children(IntPtr h) {
    var sb = new StringBuilder();
    EnumChildWindows(h, (c, l) => {
      var cn = new StringBuilder(256); GetClassNameW(c, cn, 256);
      RECT r; GetWindowRect(c, out r);
      sb.Append(cn.ToString()).Append("[").Append(r.L).Append(",").Append(r.T).Append(",").Append(r.R).Append(",").Append(r.B).Append("] ");
      return true;
    }, IntPtr.Zero);
    return sb.ToString();
  }
}
'@
Add-Type -TypeDefinition $code -Language CSharp
Add-Type -AssemblyName System.Drawing
$appPid = [int]$args[0]
$outDir = $args[1]
$tops = [TwWin]::Tops([uint32]$appPid)
$rows = @()
$idx = 0
foreach ($h in $tops) {
  $title = New-Object System.Text.StringBuilder 256
  [void][TwWin]::GetWindowTextW($h, $title, 256)
  $cls = New-Object System.Text.StringBuilder 256
  [void][TwWin]::GetClassNameW($h, $cls, 256)
  $wr = New-Object TwWin+RECT
  [void][TwWin]::GetWindowRect($h, [ref]$wr)
  $cr = New-Object TwWin+RECT
  [void][TwWin]::GetClientRect($h, [ref]$cr)
  $pt = New-Object TwWin+POINT
  $pt.X = 0; $pt.Y = 0
  [void][TwWin]::ClientToScreen($h, [ref]$pt)
  $w = $wr.R - $wr.L
  $ht = $wr.B - $wr.T

  # 1) PrintWindow：窗口自绘内容（不含 DWM 最终合成的裁切）
  $bmp = New-Object System.Drawing.Bitmap $w, $ht
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc()
  $ok = [TwWin]::PrintWindow($h, $hdc, 2)
  $g.ReleaseHdc($hdc)
  $g.Dispose()
  $pwPath = Join-Path $outDir ("win-" + $idx + "-print.png")
  $bmp.Save($pwPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()

  # 2) 屏幕直抓：置顶该窗后按物理矩形抓屏，这才是用户真正看到的像素
  [void][TwWin]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds 450
  $scr = New-Object System.Drawing.Bitmap $w, $ht
  $sg = [System.Drawing.Graphics]::FromImage($scr)
  $sg.CopyFromScreen($wr.L, $wr.T, 0, 0, (New-Object System.Drawing.Size $w, $ht))
  $sg.Dispose()
  $scPath = Join-Path $outDir ("win-" + $idx + "-screen.png")
  $scr.Save($scPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $scr.Dispose()

  $rows += @{
    idx = $idx
    title = $title.ToString()
    class = $cls.ToString()
    dpi = [TwWin]::GetDpiForWindow($h)
    style = [TwWin]::GetWindowLongW($h, -16)
    exstyle = [TwWin]::GetWindowLongW($h, -20)
    window = @{ l = $wr.L; t = $wr.T; r = $wr.R; b = $wr.B; w = $w; h = $ht }
    client = @{ w = $cr.R; h = $cr.B; screenX = $pt.X; screenY = $pt.Y }
    children = [TwWin]::Children($h)
    printOk = $ok
    dpiMode = $dpiMode
    printPng = $pwPath
    screenPng = $scPath
  }
  $idx = $idx + 1
}
$rows | ConvertTo-Json -Depth 6 -Compress
`;

let inst = null;
const sockets = [];
try {
  inst = await launchApp({ exe, tag: `diag-win32-${TAG}` });
  const main = await mainConn(inst);
  sockets.push(main);
  await readyBookshelf(main);
  await seedProject(main, 'OS 层取证甲', ['正文一段。']);
  await openProject(main, 'OS 层取证甲');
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

  const viewport = async (conn, label) => {
    const v = await conn.evaluate(`({ dpr: devicePixelRatio, iw: innerWidth, ih: innerHeight, ow: outerWidth, oh: outerHeight, sx: window.screenX, sy: window.screenY })`);
    console.log(`CDP ${label}: ${JSON.stringify(v)}`);
    return v;
  };
  await viewport(main, 'main');
  await viewport(pwin, 'panel');
  await viewport(mwin, 'mindmap');

  const dir = mkdtempSync(join(tmpdir(), 'tw-win32-'));
  const psFile = join(dir, 'probe.ps1');
  writeFileSync(psFile, PS, 'utf8');
  const raw = execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile, String(inst.app.pid), artifactsDir],
    { encoding: 'utf8', timeout: 180000 });
  const rows = JSON.parse(raw.trim().split('\n').pop());
  for (const r of Array.isArray(rows) ? rows : [rows]) {
    console.log(`\n窗口 #${r.idx} 「${r.title}」 class=${r.class} dpi=${r.dpi} dpiMode=${r.dpiMode}`);
    console.log(`  window rect(物理) = ${JSON.stringify(r.window)}`);
    console.log(`  client(物理)      = ${JSON.stringify(r.client)}`);
    console.log(`  style=0x${(r.style >>> 0).toString(16)} exstyle=0x${(r.exstyle >>> 0).toString(16)} printOk=${r.printOk}`);
    console.log(`  children          = ${r.children}`);
    console.log(`  PrintWindow 图    = ${r.printPng}`);
    console.log(`  屏幕直抓图        = ${r.screenPng}`);
  }
  console.log('\nDONE diag-seam-win32');
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  inst?.app.kill();
}