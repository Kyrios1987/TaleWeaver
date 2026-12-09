// OS 层窗口取证公共库（D160-3 / D170-1 专用，Windows）。
//
// 为什么必须走这一层：D160-3 的缺边发生在 **WebView 之外**——渲染子窗比窗口
// 客户区大 1px，最外的下 / 右 1px 被窗口裁掉。CDP 的 Page.captureScreenshot
// 抓的是 WebView 自己的画布，那条线在画布里始终存在，所以 WebView 截图会**假绿**。
// 只有屏幕直抓（CopyFromScreen，抓真实合成结果）才能证伪。
//
// 两个坑（都踩过）：
//   1. PowerShell 进程默认非 per-monitor DPI aware，GetWindowRect 返回虚拟化
//      逻辑坐标，据此建 Bitmap 会把图左上裁切 → 必须先 SetProcessDpiAwarenessContext(-4)，
//      且该 P/Invoke 要单独一个 C# 类型、Add-Type 后立刻调用。
//   2. 三窗默认层叠，屏幕直抓会抓到邻窗像素 → 探测前先把窗口横向铺开。
//
// 本库只做「读 + 抓屏 + 可选改窗口尺寸」，不注入代码、不改窗口样式。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePng, pixelAt } from './diag-seam-scan.mjs';
import { readFileSync } from 'node:fs';

/** DPI 声明必须独立成型并立即调用，否则 PowerShell 方法解析会失败 */
const DPI_PRELUDE = `
$dpiCode = @'
using System;
using System.Runtime.InteropServices;
public static class TwDpiShared {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
}
'@
Add-Type -TypeDefinition $dpiCode -Language CSharp
[void][TwDpiShared]::SetProcessDpiAwarenessContext([IntPtr](-4))
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
`;

const WIN32_TYPES = `
$code = @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class TwScreen {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }

  public static List<IntPtr> Tops(uint pid) {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h)) {
        var sb = new StringBuilder(256); GetClassNameW(h, sb, 256);
        if (sb.ToString() == "Tauri Window") list.Add(h);
      }
      return true;
    }, IntPtr.Zero);
    // EnumWindows 按 **Z 序** 返回，而本库抓屏时会临时置顶再复位，
    // Z 序会在两次调用之间变化 → idx 不是稳定身份。按 HWND 数值排序，
    // 让同一批窗口在多次探测中保持同一 idx（窗口销毁重建才会变）。
    list.Sort((a, b) => a.ToInt64().CompareTo(b.ToInt64()));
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
`;

/**
 * 铺开窗口（避免互相遮挡）→ 可选改尺寸 → 逐窗屏幕直抓 + 量几何。
 *
 * @param {number} pid 应用进程号
 * @param {string} outDir 截图输出目录
 * @param {string} prefix 截图文件名前缀
 * @param {string} resizeSpec 空串不改尺寸；否则分号分隔的条目，两种写法：
 *   - `idx:w:h` 按本次枚举序号（Tops 已按 HWND 排序，同批窗口序号稳定）
 *   - `@旧宽x旧高:w:h` **按当前物理客户区尺寸寻址**（推荐）。窗口销毁重建后
 *     HWND 会变、序号可能错位，用尺寸寻址不会误改到别的窗口。
 *   两种写法中的 w/h 都是目标**物理客户区**尺寸（无边框窗即窗口尺寸）。
 * @returns {Array<{idx,hwnd,title,dpi,win,client,renderer,png}>}
 *   `hwnd` 是窗口句柄数值，可交给 `postWindowMessage()` 定向操作该窗
 */
export function screenProbe(pid, outDir, prefix, resizeSpec = '') {
  const script = `${DPI_PRELUDE}${WIN32_TYPES}
$appPid = [int]$args[0]
$outDir = $args[1]
$prefix = $args[2]
$resizeSpec = $args[3]
# 不做平铺：三窗合计宽度远超屏幕，平铺必然重叠或越界，CopyFromScreen
# 会抓到邻窗 / 桌面像素（曾据此误判缺边）。改为「逐窗置顶后再抓自己那一块」，
# 置顶保证该窗矩形内没有别的窗口压在上面，与窗口位置无关。
if ($resizeSpec -ne "") {
  $tops0 = [TwScreen]::Tops([uint32]$appPid)
  foreach ($item in $resizeSpec.Split(';')) {
    $parts = $item.Split(':')
    $target = [IntPtr]::Zero
    if ($parts[0].StartsWith("@")) {
      # 按当前物理客户区尺寸寻址（@宽x高），窗口重建后也不会错位
      $wh = $parts[0].Substring(1).Split('x')
      $wantW = [int]$wh[0]; $wantH = [int]$wh[1]
      foreach ($h in $tops0) {
        $r0 = New-Object TwScreen+RECT
        [void][TwScreen]::GetClientRect($h, [ref]$r0)
        if (($r0.R - $r0.L) -eq $wantW -and ($r0.B - $r0.T) -eq $wantH) { $target = $h; break }
      }
    } else {
      $i = [int]$parts[0]
      if ($i -lt $tops0.Count) { $target = $tops0[$i] }
    }
    if ($target -ne [IntPtr]::Zero) {
      # SWP_NOMOVE(2) | SWP_NOZORDER(4) | SWP_NOACTIVATE(0x10)
      [void][TwScreen]::SetWindowPos($target, [IntPtr]::Zero, 0, 0, [int]$parts[1], [int]$parts[2], 0x16)
    }
  }
  Start-Sleep -Milliseconds 900
}
$tops = [TwScreen]::Tops([uint32]$appPid)
$rows = @()
$idx = 0
foreach ($h in $tops) {
  $title = New-Object System.Text.StringBuilder 256
  [void][TwScreen]::GetWindowTextW($h, $title, 256)
  $wr = New-Object TwScreen+RECT
  [void][TwScreen]::GetWindowRect($h, [ref]$wr)
  $cr = New-Object TwScreen+RECT
  [void][TwScreen]::GetClientRect($h, [ref]$cr)
  $w = $wr.R - $wr.L
  $ht = $wr.B - $wr.T
  # 置顶 + 前台：确保这一窗矩形内无其它窗口覆盖（HWND_TOPMOST=-1，
  # SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE = 0x13）
  [void][TwScreen]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x13)
  [void][TwScreen]::SetForegroundWindow($h)
  # 等渲染子窗尺寸稳定：Chromium 的 Chrome_RenderWidgetHostHWND 是异步重建的，
  # 不等它落定就抓屏会拍到中间态（描边一时缺一边），造成假红。
  $last = ""
  for ($try = 0; $try -lt 20; $try++) {
    Start-Sleep -Milliseconds 150
    $now = [TwScreen]::Renderer($h)
    if ($now -ne "" -and $now -eq $last) { break }
    $last = $now
  }
  Start-Sleep -Milliseconds 250
  $scr = New-Object System.Drawing.Bitmap ([int]$w), ([int]$ht)
  $sg = [System.Drawing.Graphics]::FromImage($scr)
  $sg.CopyFromScreen($wr.L, $wr.T, 0, 0, (New-Object System.Drawing.Size ([int]$w), ([int]$ht)))
  $sg.Dispose()
  $scPath = Join-Path $outDir ($prefix + "-" + $idx + ".png")
  $scr.Save($scPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $scr.Dispose()
  # 抓完取消置顶（HWND_NOTOPMOST=-2），避免影响后续窗口的抓取顺序
  [void][TwScreen]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 0x13)
  $rows += @{
    idx = $idx
    hwnd = $h.ToInt64()
    title = $title.ToString()
    dpi = [TwScreen]::GetDpiForWindow($h)
    win = @{ l = $wr.L; t = $wr.T; w = $w; h = $ht }
    client = @{ w = $cr.R - $cr.L; h = $cr.B - $cr.T }
    renderer = [TwScreen]::Renderer($h)
    png = $scPath
  }
  $idx = $idx + 1
}
$rows | ConvertTo-Json -Depth 6 -Compress
`;
  const dir = mkdtempSync(join(tmpdir(), 'tw-screen-'));
  const psFile = join(dir, 'probe.ps1');
  // 必须带 UTF-8 BOM：Windows PowerShell 5.1 对无 BOM 文件按 ANSI 解码，
  // 中文注释会变乱码并吃掉换行，导致 ParserError。
  writeFileSync(psFile, '\uFEFF' + script, 'utf8');
  const raw = execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile,
      String(pid), outDir, prefix, resizeSpec],
    { encoding: 'utf8', timeout: 180000 });
  const rows = JSON.parse(raw.trim().split('\n').pop());
  return Array.isArray(rows) ? rows : [rows];
}

/**
 * 窗口标题 → 窗口种类（粗分类，仅供日志展示）。
 *
 * 注意：标题经 PowerShell 控制台输出时中文可能被 ANSI 化而失真，
 * 所以中文关键字不一定命中。**需要精确对应某个 CDP 连接时，不要用本函数**，
 * 改用 `matchBySize()` 按窗口物理尺寸与各窗 CDP 视口 × dpr 对齐。
 */
export function kindOfTitle(title) {
  const t = String(title ?? '');
  if (t.includes('脑图')) return 'mindmap';
  if (/大纲|角色|设定|AI 助手|资料库|灵感箱/.test(t)) return 'panel';
  // 标题格式 `TaleWeaver · <名称>`：带后缀的都是独立窗，
  // 中文失真时至少不会误判成主窗（主窗标题就是纯 TaleWeaver）
  if (t.includes('·') || /^TaleWeaver\s+\S/.test(t)) return 'panel';
  return 'main';
}

/**
 * 按物理尺寸把 OS 探到的窗口与 CDP 连接精确配对。
 *
 * 窗口客户区物理尺寸 = CDP `innerWidth/innerHeight × devicePixelRatio`（±1 取整）。
 * 标题中文在控制台会失真，尺寸不会——这是唯一可靠的对应依据。
 *
 * @param {Array} rows screenProbe 结果
 * @param {Record<string,{iw:number,ih:number,dpr:number}>} viewports 各窗 CDP 视口
 * @returns {Record<number,string>} row.idx → 窗口标签
 */
export function matchBySize(rows, viewports) {
  const mapping = {};
  const used = new Set();
  for (const row of rows) {
    let best = null;
    let bestErr = Infinity;
    for (const [label, v] of Object.entries(viewports)) {
      if (used.has(label)) continue;
      const err = Math.abs(v.iw * v.dpr - row.client.w) + Math.abs(v.ih * v.dpr - row.client.h);
      if (err < bestErr) { bestErr = err; best = label; }
    }
    // 允许 ±2 物理像素的取整误差；超出说明配对不可信，留空由调用方处理
    if (best && bestErr <= 4) { mapping[row.idx] = best; used.add(best); }
  }
  return mapping;
}

/**
 * 向指定 HWND 发消息（异步，不等处理完）。
 *
 * 主要用来发 WM_CLOSE(0x0010)：D170-1 要验「窗口销毁后重建」这条恢复路径，
 * 而前端 `plugin:window|destroy` 不在 ACL 白名单里（不该为测试放宽白名单）。
 * 独立窗的 CloseRequested 会 prevent_close + hide，所以连发两次 WM_CLOSE
 * 即可走到真实销毁；用 PostMessage 而非 SendMessage，避免被 prevent_close 卡住。
 */
export function postWindowMessage(pid, hwndValue, msg, wParam = 0) {
  const script = `${DPI_PRELUDE}${WIN32_TYPES}
$appPid = [int]$args[0]
$h = [IntPtr]([int64]$args[1])
$msg = [uint32]$args[2]
$wp = [IntPtr]([int64]$args[3])
$ok = $false
if ([TwScreen]::IsWindow($h)) { $ok = [TwScreen]::PostMessage($h, $msg, $wp, [IntPtr]::Zero) }
@{ posted = $ok; alive = [TwScreen]::IsWindow($h); iconic = [TwScreen]::IsIconic($h) } | ConvertTo-Json -Compress
`;
  const dir = mkdtempSync(join(tmpdir(), 'tw-msg-'));
  const psFile = join(dir, 'msg.ps1');
  writeFileSync(psFile, '\uFEFF' + script, 'utf8');
  const raw = execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile,
      String(pid), String(hwndValue), String(msg), String(wParam)],
    { encoding: 'utf8', timeout: 60000 });
  return JSON.parse(raw.trim().split('\n').pop());
}

/** WM_SYSCOMMAND 的 wParam：最大化 / 还原 / 最小化 */
export const SC = { MAXIMIZE: 0xF030, RESTORE: 0xF120, MINIMIZE: 0xF020 };

/**
 * 按 HWND 移动窗口（物理屏幕坐标，SWP_NOSIZE|SWP_NOZORDER|SWP_NOACTIVATE）。
 *
 * 走 OS 层而不是 `plugin:window|set_position`：后者不在 ACL 白名单内。
 * 这与用户拖动标题栏产生的效果一致，同样会触发前端 onMoved → 记忆存值。
 */
export function moveWindow(pid, hwndValue, x, y) {
  const script = `${DPI_PRELUDE}${WIN32_TYPES}
$appPid = [int]$args[0]
$h = [IntPtr]([int64]$args[1])
$x = [int]$args[2]
$y = [int]$args[3]
$ok = $false
if ([TwScreen]::IsWindow($h)) { $ok = [TwScreen]::SetWindowPos($h, [IntPtr]::Zero, $x, $y, 0, 0, 0x15) }
$r = New-Object TwScreen+RECT
[void][TwScreen]::GetWindowRect($h, [ref]$r)
@{ moved = $ok; l = $r.L; t = $r.T } | ConvertTo-Json -Compress
`;
  const dir = mkdtempSync(join(tmpdir(), 'tw-move-'));
  const psFile = join(dir, 'move.ps1');
  writeFileSync(psFile, '\uFEFF' + script, 'utf8');
  const raw = execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile,
      String(pid), String(hwndValue), String(x), String(y)],
    { encoding: 'utf8', timeout: 60000 });
  return JSON.parse(raw.trim().split('\n').pop());
}

/** renderer 相对客户区的超出量（物理像素）；探不到 renderer 返回 null */
export function rendererDelta(row) {
  if (!row.renderer) return null;
  const [l, t, r, b] = row.renderer.split(',').map(Number);
  return { dw: r - l - row.client.w, dh: b - t - row.client.h };
}

/**
 * 屏幕直抓图的四边中点像素（向内第 k 个，k=0 为最外一行/列）。
 * 这是 D160-3 唯一不会假绿的取证口径。
 */
export function screenEdges(pngPath) {
  const img = decodePng(readFileSync(pngPath));
  const mx = img.w >> 1, my = img.h >> 1;
  return {
    img,
    top: pixelAt(img, mx, 0),
    bottom: pixelAt(img, mx, img.h - 1),
    left: pixelAt(img, 0, my),
    right: pixelAt(img, img.w - 1, my),
    /** 向内一格，用于分辨「线被裁掉」与「线内收了一格」 */
    inset: {
      top: pixelAt(img, mx, 1),
      bottom: pixelAt(img, mx, img.h - 2),
      left: pixelAt(img, 1, my),
      right: pixelAt(img, img.w - 2, my),
    },
  };
}