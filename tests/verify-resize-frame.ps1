param([string]$ExePath)
# 1.8.1 resize-frame acceptance: real mouse drag starting 5px inside the window edge.
# Before the fix the OS band was ~2px, so a 5px grab could never resize.
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
'@
$DOWN = 0x0002; $UP = 0x0004
$p = Start-Process -FilePath $ExePath -PassThru
Start-Sleep -Seconds 6
$h = $p.MainWindowHandle
if ($h -eq [IntPtr]::Zero) { throw "no main window handle" }

function Rect($handle) {
  $r = New-Object W+RECT
  [W]::GetWindowRect($handle, [ref]$r) | Out-Null
  return @{ L = $r.Left; T = $r.Top; R = $r.Right; B = $r.Bottom; W = ($r.Right - $r.Left); H = ($r.Bottom - $r.Top) }
}

$before = Rect $h
Write-Output "start: $($before.W) x $($before.H) at ($($before.L),$($before.T))"

[W]::SetCursorPos($before.L + 5, $before.T + 200) | Out-Null
Start-Sleep -Milliseconds 250
[W]::mouse_event($DOWN, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 250
for ($i = 1; $i -le 8; $i++) {
  [W]::SetCursorPos($before.L + 5 - ($i * 10), $before.T + 200) | Out-Null
  Start-Sleep -Milliseconds 60
}
[W]::mouse_event($UP, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 500
$after = Rect $h
Write-Output "after left-edge drag from +5px: $($after.W) x $($after.H) at ($($after.L),$($after.T))"
Write-Output "width delta: $($after.W - $before.W)  left delta: $($after.L - $before.L)"

[W]::SetCursorPos($after.L + 400, $after.B - 5) | Out-Null
Start-Sleep -Milliseconds 250
[W]::mouse_event($DOWN, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 250
for ($i = 1; $i -le 5; $i++) {
  [W]::SetCursorPos($after.L + 400, $after.B - 5 + ($i * 10)) | Out-Null
  Start-Sleep -Milliseconds 60
}
[W]::mouse_event($UP, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 500
$after2 = Rect $h
Write-Output "after bottom-edge drag from +5px: $($after2.W) x $($after2.H)"
Write-Output "height delta: $($after2.H - $after.H)"

$p.Kill()
Write-Output "done"
