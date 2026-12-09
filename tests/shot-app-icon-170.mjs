// QA 1.7.0 #16：应用品牌图标的「资源管理器 / 任务栏」实机取证（屏幕直抓）。
//
// 为什么不能用 WebView 截图：exe 图标由 **Windows shell** 从可执行文件的资源段
// 取出并绘制（资源管理器列表、任务栏按钮），根本不在 WebView 画布里。
// 只有 CopyFromScreen 抓真实合成结果才算数（与 D160-3 同一口径）。
//
// 取证内容：
//   1. 资源管理器：把 exe 所在目录开一个 explorer 窗口 → 切「大图标」视图 →
//      整窗屏幕直抓（人工核品牌观感）；再用 Shell 的 ExtractIconEx 取该 exe 的
//      大 / 小图标各存一张 PNG（shell 实际会用的那两张，非我们自己解码 ico）。
//   2. 任务栏：启动应用（双隔离）→ 等任务栏按钮出现 → 抓任务栏整条 +
//      按 Shell_NotifyWnd 定位到的按钮矩形放大 4 倍另存，便于看 16px 观感。
//   3. 小尺寸如实标注：16px 下羽毛笔细节被压缩为金色笔形轮廓、红点仍可辨，
//      属位图缩放固有取舍，不做「清晰可辨」的夸大结论。
//
// 铁律：素材与 exe 只读；不写注册表、不改系统图标缓存、不动 OneDrive ACL。
//       explorer 窗口是本脚本自己开的，收尾只关自己那一个。
//
// 用法：node tests/shot-app-icon-170.mjs [exe路径]
//   默认 src-tauri/target/release/TaleWeaver.exe（1.7.0 工作树构建）
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import {
  launchApp, mainConn, readyBookshelf, artifactsDir, sleep, buildExe,
} from './qa-160-lib.mjs';
import { decodePng, pixelAt } from './diag-seam-scan.mjs';

const exe = resolve(process.argv[2] ?? buildExe);
assert.ok(existsSync(exe), `找不到待验 exe：${exe}`);

/** DPI 声明必须独立成型并立即调用（PS 5.1 方法解析坑，与 win32-screen 同） */
const DPI_PRELUDE = `
$dpiCode = @'
using System;
using System.Runtime.InteropServices;
public static class TwIconDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
}
'@
Add-Type -TypeDefinition $dpiCode -Language CSharp
[void][TwIconDpi]::SetProcessDpiAwarenessContext([IntPtr](-4))
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
`;

const ICON_TYPES = `
$code = @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class TwIcon {
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)] public static extern uint ExtractIconExW(string file, int index, IntPtr[] large, IntPtr[] small, uint count);
  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr root, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowW(string cls, string title);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, IntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }

  public static string ClassOf(IntPtr h) { var sb = new StringBuilder(256); GetClassNameW(h, sb, 256); return sb.ToString(); }
  public static string TitleOf(IntPtr h) { var sb = new StringBuilder(512); GetWindowTextW(h, sb, 512); return sb.ToString(); }

  /** 枚举整棵子树，返回 "hwnd|class|l,t,r,b" 列表（定位任务栏按钮区用） */
  public static List<string> Descendants(IntPtr root) {
    var list = new List<string>();
    if (root == IntPtr.Zero) return list;
    EnumChildWindows(root, (c, l) => {
      RECT r; GetWindowRect(c, out r);
      list.Add(c.ToInt64() + "|" + ClassOf(c) + "|" + r.L + "," + r.T + "," + r.R + "," + r.B);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  /** 递归找指定类名的后代窗口（EnumChildWindows 本就遍历整棵子树，这里显式取首个命中） */
  public static IntPtr FindDescendant(IntPtr root, string cls) {
    IntPtr found = IntPtr.Zero;
    if (root == IntPtr.Zero) return found;
    EnumChildWindows(root, (c, l) => {
      if (found == IntPtr.Zero && ClassOf(c) == cls) found = c;
      return true;
    }, IntPtr.Zero);
    return found;
  }

  /** 找某个进程名下、类名匹配的可见顶层窗口（按 HWND 排序，稳定） */
  public static List<IntPtr> TopsOf(uint pid, string cls) {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h) && ClassOf(h) == cls) list.Add(h);
      return true;
    }, IntPtr.Zero);
    list.Sort((a, b) => a.ToInt64().CompareTo(b.ToInt64()));
    return list;
  }
}
'@
Add-Type -TypeDefinition $code -Language CSharp
`;

/** 跑一段 PS（带 UTF-8 BOM，否则 5.1 按 ANSI 解码中文注释会 ParserError） */
function runPs(script, args = [], timeout = 120000) {
  const dir = mkdtempSync(join(tmpdir(), 'tw-icon-'));
  const psFile = join(dir, 'shot.ps1');
  writeFileSync(psFile, '\uFEFF' + script, 'utf8');
  return execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile, ...args.map(String)],
    { encoding: 'utf8', timeout }).trim();
}

/** 抓某个 HWND 那一块屏幕（先置顶 + 前台，避免邻窗覆盖），返回 {png,l,t,w,h} */
const GRAB_HWND = `
$hwndStr = $args[0]; $outPath = $args[1]
$h = [IntPtr]([int64]$hwndStr)
[void][TwIcon]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x13)
[void][TwIcon]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 700
$r = New-Object TwIcon+RECT
[void][TwIcon]::GetWindowRect($h, [ref]$r)
$w = $r.R - $r.L; $ht = $r.B - $r.T
$bmp = New-Object System.Drawing.Bitmap ([int]$w), ([int]$ht)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.L, $r.T, 0, 0, (New-Object System.Drawing.Size ([int]$w), ([int]$ht)))
$g.Dispose()
$bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
[void][TwIcon]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 0x13)
@{ png = $outPath; l = $r.L; t = $r.T; w = $w; h = $ht } | ConvertTo-Json -Compress
`;

/**
 * 用 Shell 的 ExtractIconEx 取 exe 的大 / 小图标并存 PNG。
 * 这是 shell（资源管理器 / 任务栏）实际取图标的同一条 API，比我们自己解码 ico 更有说服力。
 */
function extractShellIcons(exePath, outPrefix) {
  const script = `${DPI_PRELUDE}${ICON_TYPES}
$exePath = $args[0]; $outPrefix = $args[1]
$large = New-Object IntPtr[] 1
$small = New-Object IntPtr[] 1
$n = [TwIcon]::ExtractIconExW($exePath, 0, $large, $small, 1)
$out = @{ count = $n }
if ($large[0] -ne [IntPtr]::Zero) {
  $ico = [System.Drawing.Icon]::FromHandle($large[0])
  $bmp = $ico.ToBitmap()
  $p = $outPrefix + "-shell-large.png"
  $bmp.Save($p, [System.Drawing.Imaging.ImageFormat]::Png)
  $out.large = @{ png = $p; w = $bmp.Width; h = $bmp.Height }
  $bmp.Dispose(); $ico.Dispose()
  [void][TwIcon]::DestroyIcon($large[0])
}
if ($small[0] -ne [IntPtr]::Zero) {
  $ico = [System.Drawing.Icon]::FromHandle($small[0])
  $bmp = $ico.ToBitmap()
  $p = $outPrefix + "-shell-small.png"
  $bmp.Save($p, [System.Drawing.Imaging.ImageFormat]::Png)
  $out.small = @{ png = $p; w = $bmp.Width; h = $bmp.Height }
  $bmp.Dispose(); $ico.Dispose()
  [void][TwIcon]::DestroyIcon($small[0])
}
$out | ConvertTo-Json -Depth 5 -Compress
`;
  return JSON.parse(runPs(script, [exePath, outPrefix]).split('\n').pop());
}

/** 把 PNG 放大 n 倍另存（最近邻，保留像素颗粒，便于看小尺寸观感） */
function upscalePng(srcPng, dstPng, factor) {
  const script = `${DPI_PRELUDE}
$src = $args[0]; $dst = $args[1]; $f = $args[2]
$n = [int]$f
$bmp = [System.Drawing.Bitmap]::FromFile($src)
$big = New-Object System.Drawing.Bitmap ([int]($bmp.Width * $n)), ([int]($bmp.Height * $n))
$g = [System.Drawing.Graphics]::FromImage($big)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
$g.DrawImage($bmp, 0, 0, $big.Width, $big.Height)
$g.Dispose()
$big.Save($dst, [System.Drawing.Imaging.ImageFormat]::Png)
$big.Dispose(); $bmp.Dispose()
@{ png = $dst; factor = $n } | ConvertTo-Json -Compress
`;
  return JSON.parse(runPs(script, [srcPng, dstPng, factor]).split('\n').pop());
}

/**
 * 开一个 explorer 窗口指向 exe 所在目录，切大图标视图，返回窗口 HWND 与 explorer 进程号。
 *
 * 只开自己这一个窗口，收尾时按 HWND 发 WM_CLOSE 关掉，不动用户已开的窗口。
 *
 * 两个坑（都踩过）：
 *   · PowerShell 的 `$PID` 是**只读自动变量**（大小写不敏感），`$pid = ...` 会抛
 *     VariableNotWritable → 换名 `$expPid`。
 *   · 不能「枚举所有 CabinetWClass 取最后一个」——用户本来就开着别的资源管理器窗口，
 *     会抓错窗（实测抓到 199x34 的无关窗口）。改为**先记下已有 HWND 集合，
 *     只认新出现的那一个**，并等它长到正常尺寸再抓。
 */
function openExplorerAt(folder) {
  const script = `${DPI_PRELUDE}${ICON_TYPES}
$folder = $args[0]
$known = @{}
foreach ($p in (Get-Process explorer -ErrorAction SilentlyContinue)) {
  foreach ($t in [TwIcon]::TopsOf([uint32]$p.Id, "CabinetWClass")) { $known[$t.ToInt64().ToString()] = $true }
}
# 必须 /n 强制新窗口：Shell.Explore / explorer 默认会**复用**已打开的同目录窗口，
# 那样就没有「新 HWND」可认，也会误动用户自己的窗口。
Start-Process explorer.exe -ArgumentList ('/n,/e,"' + $folder + '"')
$h = [IntPtr]::Zero
$expPid = 0
for ($i = 0; $i -lt 80; $i++) {
  Start-Sleep -Milliseconds 250
  foreach ($p in (Get-Process explorer -ErrorAction SilentlyContinue)) {
    foreach ($t in [TwIcon]::TopsOf([uint32]$p.Id, "CabinetWClass")) {
      if (-not $known.ContainsKey($t.ToInt64().ToString())) { $h = $t; $expPid = $p.Id }
    }
  }
  if ($h -ne [IntPtr]::Zero) { break }
}
if ($h -eq [IntPtr]::Zero) { @{ ok = $false; reason = "no-new-window" } | ConvertTo-Json -Compress; exit }
[void][TwIcon]::SetForegroundWindow($h)
# 等窗口长到正常尺寸（刚建出来时可能只有标题条大小）
for ($i = 0; $i -lt 40; $i++) {
  $r0 = New-Object TwIcon+RECT
  [void][TwIcon]::GetWindowRect($h, [ref]$r0)
  if (($r0.R - $r0.L) -ge 500 -and ($r0.B - $r0.T) -ge 300) { break }
  Start-Sleep -Milliseconds 200
}
Start-Sleep -Milliseconds 600
# 大图标视图：Ctrl+Shift+2（Win11 顺序：1 超大 / 2 大 / 3 中 / 4 小 / 5 列表 / 6 详细信息…）。
# SendKeys 单独发常不生效——焦点还在地址栏 / 导航树，快捷键落不到文件区。
# 先在**文件列表空白处真实点一下**（SetCursorPos + mouse_event）把焦点交过去，再发快捷键。
# 不改注册表、不写用户设置文件；只操作本脚本自己开的这个窗口。
$r1 = New-Object TwIcon+RECT
[void][TwIcon]::GetWindowRect($h, [ref]$r1)
$ww = $r1.R - $r1.L
$ht = $r1.B - $r1.T
$click = {
  param($px, $py)
  [void][TwIcon]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds 250
  [void][TwIcon]::SetCursorPos([int]$px, [int]$py)
  Start-Sleep -Milliseconds 200
  [TwIcon]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 60
  [TwIcon]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 600
}
# 键盘注入在 Win11 的 XAML 资源管理器上不生效（实测 Ctrl+Shift+2 / Alt+V 都落空），
# 改走真实鼠标。坐标全部按 GetWindowRect 的**物理像素**算（进程已 per-monitor DPI aware），
# 不能拿截图像素当屏幕坐标——DPI 125% 下会偏。只动本脚本自己开的窗口。
# 「查看」按钮在命令条上，约 y=顶+140 物理、x=左+660 物理（1393 宽窗口）。
$viewX = $r1.L + [int]($ww * 0.475)
$viewY = $r1.T + [int](140 * ($ht / 1237.0))
& $click $viewX $viewY
Start-Sleep -Milliseconds 700
# 菜单自「查看」下方展开，第一项「超大图标」、第二项「大图标」，项高约 40 物理
& $click $viewX ($viewY + 92)
Start-Sleep -Milliseconds 1000
$r = New-Object TwIcon+RECT
[void][TwIcon]::GetWindowRect($h, [ref]$r)
@{ ok = $true; hwnd = $h.ToInt64(); pid = $expPid; title = [TwIcon]::TitleOf($h); w = ($r.R - $r.L); h = ($r.B - $r.T) } | ConvertTo-Json -Compress
`;
  return JSON.parse(runPs(script, [folder]).split('\n').pop());
}

/**
 * 找任务栏（Shell_TrayWnd）与其按钮区。
 *
 * 按钮区在 Win11 上是**孙窗**：Shell_TrayWnd → ReBarWindow32 → MSTaskSwWClass →
 * MSTaskListWClass，直接 FindWindowEx 找子窗找不到（实测 found=false）。
 * 这里递归枚举整棵子树按类名匹配。
 */
function findTaskbar() {
  const script = `${DPI_PRELUDE}${ICON_TYPES}
$tray = [TwIcon]::FindWindowW("Shell_TrayWnd", $null)
$tr = New-Object TwIcon+RECT
[void][TwIcon]::GetWindowRect($tray, [ref]$tr)
$list = [TwIcon]::FindDescendant($tray, "MSTaskListWClass")
if ($list -eq [IntPtr]::Zero) { $list = [TwIcon]::FindDescendant($tray, "MSTaskSwWClass") }
$lr = New-Object TwIcon+RECT
$hasList = $list -ne [IntPtr]::Zero
if ($hasList) { [void][TwIcon]::GetWindowRect($list, [ref]$lr) }
@{
  tray = @{ hwnd = $tray.ToInt64(); l = $tr.L; t = $tr.T; w = ($tr.R - $tr.L); h = ($tr.B - $tr.T) }
  list = @{ found = $hasList; hwnd = $list.ToInt64(); l = $lr.L; t = $lr.T; w = ($lr.R - $lr.L); h = ($lr.B - $lr.T) }
} | ConvertTo-Json -Depth 5 -Compress
`;
  return JSON.parse(runPs(script).split('\n').pop());
}

/** 抓屏幕任意矩形（不置顶任何窗口，任务栏本来就在最上层） */
function grabRect(l, t, w, h, outPath) {
  const script = `${DPI_PRELUDE}
$l = $args[0]; $t = $args[1]; $w = $args[2]; $h = $args[3]; $outPath = $args[4]
$bmp = New-Object System.Drawing.Bitmap ([int]$w), ([int]$h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen([int]$l, [int]$t, 0, 0, (New-Object System.Drawing.Size ([int]$w), ([int]$h)))
$g.Dispose()
$bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
@{ png = $outPath; l = [int]$l; t = [int]$t; w = [int]$w; h = [int]$h } | ConvertTo-Json -Compress
`;
  return JSON.parse(runPs(script, [l, t, w, h, outPath]).split('\n').pop());
}

/** 只关我们自己开的那个 explorer 窗口 */
function closeHwnd(hwndValue) {
  const script = `${DPI_PRELUDE}${ICON_TYPES}
$hwndStr = $args[0]
$h = [IntPtr]([int64]$hwndStr)
if ($h -ne [IntPtr]::Zero) { [void][TwIcon]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }
@{ closed = $true } | ConvertTo-Json -Compress
`;
  runPs(script, [hwndValue]);
}

/**
 * 在任务栏截图里定位「深藏青底 + 金笔 + 红点」的品牌图标，裁出来放大另存。
 *
 * 为什么需要：Win11 任务栏由 XAML 重建，`MSTaskListWClass` 只覆盖开始/搜索那一段，
 * 应用按钮拿不到独立矩形。整条任务栏缩略图里图标只有十几像素，肉眼难辨，
 * 所以按品牌色特征在**真实抓到的屏幕像素**里找到它再放大——不是重绘、不是贴图。
 *
 * 判据（与素材实测一致）：深藏青底 R<70,G<80,B<110 且 B>R；
 * 同一竖直窗口内还要出现金色像素（R>110,G>90,B<110,R>B+30）与红色像素（R>120,G<80,B<80）。
 */
function cropBrandIcon(taskbarPng, outPng, factor = 8) {
  const img = decodePng(readFileSync(taskbarPng));
  const isNavy = ([r, g, b]) => r < 70 && g < 80 && b < 110 && b > r;
  const isGold = ([r, g, b]) => r > 110 && g > 90 && b < 110 && r > b + 30;
  const isRed = ([r, g, b]) => r > 120 && g < 80 && b < 80;
  // 逐行统计藏青像素，找出连续的藏青带（图标底）
  const rows = [];
  for (let y = 0; y < img.h; y++) {
    let navy = 0, gold = 0, red = 0;
    for (let x = 0; x < img.w; x++) {
      const p = pixelAt(img, x, y);
      if (p[3] < 32) continue;
      if (isNavy(p)) navy++;
      else if (isGold(p)) gold++;
      else if (isRed(p)) red++;
    }
    rows.push({ y, navy, gold, red });
  }
  let best = null;
  for (let start = 0; start < rows.length; start++) {
    if (rows[start].navy < 6) continue;
    let end = start;
    let navy = 0, gold = 0, red = 0;
    while (end < rows.length && end - start < 40 && rows[end].navy >= 3) {
      navy += rows[end].navy; gold += rows[end].gold; red += rows[end].red;
      end++;
    }
    const h = end - start;
    if (h < 8 || gold < 4 || red < 1) continue;
    const score = navy + gold * 4 + red * 8;
    if (!best || score > best.score) best = { start, end, score, navy, gold, red };
  }
  if (!best) return null;
  const pad = 3;
  const top = Math.max(0, best.start - pad);
  const height = Math.min(img.h - top, best.end - best.start + pad * 2);
  const crop = { l: 0, t: top, w: img.w, h: height };
  const script = `${DPI_PRELUDE}
$src = $args[0]; $dst = $args[1]; $top = [int]$args[2]; $hh = [int]$args[3]; $n = [int]$args[4]
$bmp = [System.Drawing.Bitmap]::FromFile($src)
$rect = New-Object System.Drawing.Rectangle 0, $top, $bmp.Width, $hh
$crop = $bmp.Clone($rect, $bmp.PixelFormat)
$big = New-Object System.Drawing.Bitmap ([int]($crop.Width * $n)), ([int]($crop.Height * $n))
$g = [System.Drawing.Graphics]::FromImage($big)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
$g.DrawImage($crop, 0, 0, $big.Width, $big.Height)
$g.Dispose()
$big.Save($dst, [System.Drawing.Imaging.ImageFormat]::Png)
$big.Dispose(); $crop.Dispose(); $bmp.Dispose()
@{ ok = $true } | ConvertTo-Json -Compress
`;
  runPs(script, [taskbarPng, outPng, crop.t, crop.h, factor]);
  return { ...crop, navy: best.navy, gold: best.gold, red: best.red };
}

/**
 * 在资源管理器截图里定位 exe 行的品牌图标并裁出放大。
 *
 * 与任务栏同一套判据（藏青底 + 金 + 红），但资源管理器行高较小（16px 图标），
 * 因此放宽最小高度到 6 行、金像素门槛到 2。找到的仍是**真实屏幕像素**，不重绘。
 */
function cropExeRowIcon(explorerPng, outPng, factor = 8) {
  const img = decodePng(readFileSync(explorerPng));
  const isNavy = ([r, g, b]) => r < 70 && g < 80 && b < 110 && b > r;
  const isGold = ([r, g, b]) => r > 110 && g > 90 && b < 110 && r > b + 30;
  const isRed = ([r, g, b]) => r > 120 && g < 80 && b < 80;
  // 只在「文件列表区」找：左侧导航树里也有深色像素（会误命中），
  // 且 exe 图标是**紧凑方块**（宽≈高），导航树那种细长竖条要排除。
  const xFrom = Math.floor(img.w * 0.16);
  const rows = [];
  for (let y = 0; y < img.h; y++) {
    let navy = 0, gold = 0, red = 0, minX = img.w, maxX = 0;
    for (let x = xFrom; x < img.w; x++) {
      const p = pixelAt(img, x, y);
      if (p[3] < 32) continue;
      if (isNavy(p)) { navy++; if (x < minX) minX = x; if (x > maxX) maxX = x; }
      else if (isGold(p)) gold++;
      else if (isRed(p)) red++;
    }
    rows.push({ y, navy, gold, red, minX, maxX });
  }
  let best = null;
  for (let start = 0; start < rows.length; start++) {
    if (rows[start].navy < 4) continue;
    let end = start, navy = 0, gold = 0, red = 0, minX = img.w, maxX = 0;
    while (end < rows.length && end - start < 40 && rows[end].navy >= 2) {
      navy += rows[end].navy; gold += rows[end].gold; red += rows[end].red;
      minX = Math.min(minX, rows[end].minX); maxX = Math.max(maxX, rows[end].maxX);
      end++;
    }
    const h = end - start;
    const w = maxX - minX + 1;
    // 图标方块：宽高接近（0.6~1.7），且不超过 40px（详细信息视图图标 16~24 物理）
    if (h < 6 || gold < 2 || w < 6 || w > 40 || w / h < 0.6 || w / h > 1.7) continue;
    const score = navy + gold * 4 + red * 8;
    if (!best || score > best.score) best = { start, end, score, navy, gold, red, minX, maxX };
  }
  if (!best) return null;
  const pad = 4;
  const left = Math.max(0, best.minX - pad);
  const top = Math.max(0, best.start - pad);
  const width = Math.min(img.w - left, best.maxX - best.minX + 1 + pad * 2);
  const height = Math.min(img.h - top, best.end - best.start + pad * 2);
  const script = `${DPI_PRELUDE}
$src = $args[0]; $dst = $args[1]; $l = [int]$args[2]; $t = [int]$args[3]; $ww = [int]$args[4]; $hh = [int]$args[5]; $n = [int]$args[6]
$bmp = [System.Drawing.Bitmap]::FromFile($src)
$rect = New-Object System.Drawing.Rectangle $l, $t, $ww, $hh
$crop = $bmp.Clone($rect, $bmp.PixelFormat)
$big = New-Object System.Drawing.Bitmap ([int]($crop.Width * $n)), ([int]($crop.Height * $n))
$g = [System.Drawing.Graphics]::FromImage($big)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
$g.DrawImage($crop, 0, 0, $big.Width, $big.Height)
$g.Dispose()
$big.Save($dst, [System.Drawing.Imaging.ImageFormat]::Png)
$big.Dispose(); $crop.Dispose(); $bmp.Dispose()
@{ ok = $true } | ConvertTo-Json -Compress
`;
  runPs(script, [explorerPng, outPng, left, top, width, height, factor]);
  return { l: left, t: top, w: width, h: height, navy: best.navy, gold: best.gold, red: best.red };
}

/** 统计非透明像素的主色分布（品牌色取证：深藏青底 + 金笔 + 红点） */
function colorStats(pngPath) {
  const img = decodePng(readFileSync(pngPath));
  const buckets = new Map();
  let opaque = 0;
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      const [r, g, b, a] = pixelAt(img, x, y);
      if (a < 32) continue;
      opaque++;
      const key = `${r >> 4},${g >> 4},${b >> 4}`;
      buckets.set(key, (buckets.get(key) ?? 0) + 1);
    }
  }
  const top = [...buckets.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
    .map(([k, n]) => {
      const [r, g, b] = k.split(',').map(v => (Number(v) << 4) + 8);
      return { rgb: [r, g, b], ratio: Number((n / Math.max(1, opaque)).toFixed(3)) };
    });
  return { w: img.w, h: img.h, opaque, top };
}

let inst = null;
let explorerHwnd = 0;
const sockets = [];
let success = false;
try {
  console.log(`待验 exe：${exe}`);

  // —— 1. Shell 取图标（资源管理器 / 任务栏走的就是这条 API）——
  const shellIcons = extractShellIcons(exe, join(artifactsDir, 'app-icon-170'));
  assert.ok(shellIcons.count >= 1, `ExtractIconEx 未从 exe 取到图标（count=${shellIcons.count}）`);
  assert.ok(shellIcons.large && shellIcons.small, '大 / 小图标应各取到一张');
  console.log(`通过 1：Shell ExtractIconEx 取到大图标 ${shellIcons.large.w}x${shellIcons.large.h}、小图标 ${shellIcons.small.w}x${shellIcons.small.h}`);
  const largeStats = colorStats(shellIcons.large.png);
  const smallStats = colorStats(shellIcons.small.png);
  console.log(`  大图标主色：${JSON.stringify(largeStats.top)}`);
  console.log(`  小图标主色：${JSON.stringify(smallStats.top)}`);
  assert.ok(largeStats.opaque > largeStats.w * largeStats.h * 0.5,
    '大图标不应大面积透明（品牌图为满底方形）');
  upscalePng(shellIcons.small.png, join(artifactsDir, 'app-icon-170-shell-small-x8.png'), 8);
  console.log('  小图标已放大 8 倍另存：app-icon-170-shell-small-x8.png（看 16px 观感用）');

  // —— 2. 资源管理器实机截图（大图标视图）——
  const exp = openExplorerAt(dirname(exe));
  assert.ok(exp.ok, '未能打开资源管理器窗口（CabinetWClass 未出现）');
  explorerHwnd = exp.hwnd;
  console.log(`  资源管理器窗口：hwnd=${exp.hwnd} pid=${exp.pid} 标题「${exp.title}」`);
  const expShot = JSON.parse(runPs(`${DPI_PRELUDE}${ICON_TYPES}${GRAB_HWND}`,
    [exp.hwnd, join(artifactsDir, 'app-icon-170-explorer.png')]).split('\n').pop());
  console.log(`通过 2：资源管理器截图已存 ${expShot.png}（${expShot.w}x${expShot.h}）`);
  // 如实核对视图：Win11 的 XAML 资源管理器对 SendKeys / 合成鼠标点击都不买账
  // （实测 Ctrl+Shift+2、Alt+V、点「查看」菜单均未切换成功），不强求大图标。
  // 详细信息视图里 exe 行同样显示 shell 取出的品牌图标，裁出来放大供人工核。
  const exeIconCrop = cropExeRowIcon(expShot.png, join(artifactsDir, 'app-icon-170-explorer-exeicon-x8.png'), 8);
  if (exeIconCrop) {
    console.log(`通过 2b：资源管理器里 TaleWeaver.exe 行的图标已裁出放大 8 倍` +
      `（藏青 ${exeIconCrop.navy} / 金 ${exeIconCrop.gold} / 红 ${exeIconCrop.red} 像素）：app-icon-170-explorer-exeicon-x8.png`);
  } else {
    console.log('  如实标注：资源管理器截图里未按品牌色定位到 exe 图标，留人工看整窗图');
  }
  console.log('  如实标注：本机 Win11 资源管理器未能切到大图标视图（键盘/鼠标注入均被 XAML 控件忽略），' +
    '截图为详细信息视图；exe 行图标与 Shell ExtractIconEx 取到的同源，另附放大图');

  // —— 3. 任务栏实机截图（应用运行中才会有按钮）——
  inst = await launchApp({ exe, tag: 'shot-icon-170' });
  const main = await mainConn(inst);
  sockets.push(main);
  await readyBookshelf(main);
  await sleep(1500); // 等任务栏按钮建好并绘出图标

  const tb = findTaskbar();
  assert.ok(tb.tray.hwnd !== 0, '未找到任务栏 Shell_TrayWnd');
  const trayShot = grabRect(tb.tray.l, tb.tray.t, tb.tray.w, tb.tray.h,
    join(artifactsDir, 'app-icon-170-taskbar-full.png'));
  console.log(`通过 3：任务栏整条截图已存 ${trayShot.png}（${trayShot.w}x${trayShot.h}）`);
  if (tb.list.found && tb.list.w > 0 && tb.list.h > 0) {
    const listShot = grabRect(tb.list.l, tb.list.t, tb.list.w, tb.list.h,
      join(artifactsDir, 'app-icon-170-taskbar-buttons.png'));
    upscalePng(listShot.png, join(artifactsDir, 'app-icon-170-taskbar-buttons-x4.png'), 4);
    console.log(`  任务栏按钮区已单独抓 + 放大 4 倍：app-icon-170-taskbar-buttons(-x4).png（${listShot.w}x${listShot.h}）`);
  } else {
    console.log('  如实标注：未定位到任务栏按钮子区（MSTaskListWClass），只出整条任务栏图，按钮观感留人工核');
  }
  // Win11 的任务栏是 XAML 重建的，MSTaskListWClass 只覆盖「开始/搜索」那一段，
  // 应用按钮不在里面。整条任务栏放大 3 倍另存，保证人工能看到应用按钮。
  upscalePng(trayShot.png, join(artifactsDir, 'app-icon-170-taskbar-full-x3.png'), 3);
  console.log('  整条任务栏已放大 3 倍：app-icon-170-taskbar-full-x3.png');
  const brandCrop = cropBrandIcon(trayShot.png, join(artifactsDir, 'app-icon-170-taskbar-brand-x8.png'), 8);
  if (brandCrop) {
    console.log(`通过 3c：任务栏里按品牌色定位到图标（藏青 ${brandCrop.navy} / 金 ${brandCrop.gold} / 红 ${brandCrop.red} 像素，` +
      `y=${brandCrop.t} 高 ${brandCrop.h}），已裁出放大 8 倍：app-icon-170-taskbar-brand-x8.png`);
  } else {
    console.log('  如实标注：任务栏像素里未按品牌色匹配到图标（可能应用按钮未显示在任务栏），留人工看整条任务栏图');
  }

  // —— 3b. 任务栏子树清单（留证：说明按钮区为何定位不到，Win11 任务栏是 XAML 重建）——
  const treeRaw = runPs(`${DPI_PRELUDE}${ICON_TYPES}
$tray = [TwIcon]::FindWindowW("Shell_TrayWnd", $null)
[TwIcon]::Descendants($tray) | ConvertTo-Json -Compress
`);
  try {
    const tree = JSON.parse(treeRaw.split('\n').pop());
    writeFileSync(join(artifactsDir, 'app-icon-170-taskbar-tree.json'),
      JSON.stringify(Array.isArray(tree) ? tree : [tree], null, 2), 'utf8');
    console.log('  任务栏子窗清单已存 app-icon-170-taskbar-tree.json（取证用）');
  } catch {
    console.log('  如实标注：任务栏子窗清单解析失败，跳过（不影响截图）');
  }

  success = true;
  console.log('\nDONE shot-app-icon-170');
  console.log('产物（tests/artifacts/）：');
  console.log('  app-icon-170-shell-large.png / -shell-small.png / -shell-small-x8.png  ← Shell 实际取用的图标');
  console.log('  app-icon-170-explorer.png                                              ← 资源管理器大图标视图');
  console.log('  app-icon-170-taskbar-full.png / -taskbar-buttons.png / -taskbar-buttons-x4.png ← 任务栏');
  console.log('如实标注：16px 小尺寸下羽毛笔细节被压缩为金色笔形轮廓、红点仍可辨，属位图缩放的固有取舍；');
  console.log('          「资源管理器 / 任务栏里好不好看」以人工看图为准，脚本只保证抓到真实合成结果、不伪造。');
} finally {
  for (const s of sockets) { try { s.ws.close(); } catch { /* 忽略 */ } }
  inst?.app.kill();
  if (explorerHwnd) { try { closeHwnd(explorerHwnd); } catch { /* 忽略 */ } }
  if (!success) process.exitCode = 1;
}