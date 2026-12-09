//! D160-3：把 WebView2 的渲染区域精确贴合窗口客户区（Windows 专用）。
//!
//! ## 缺陷现象
//! DPI 125% 下，主窗与部分面板独立窗的「窗口内侧重点色描边」缺下边与右边，
//! 脑图窗却正常。四边缩放 / Aero Snap 均无异常。
//!
//! ## 根因（已用可逆对照实验坐实）
//! `tauri-runtime-wry` 收到 `TaoWindowEvent::Resized(物理尺寸)` 后，先把物理尺寸
//! `to_logical::<f32>(scale)` 转成逻辑尺寸交给 wry；wry 的 `set_bounds` 再
//! `to_physical::<i32>(scale)` 转回物理。`dpi` crate 的取整是**四舍五入**，
//! 于是「物理 → 逻辑 → 物理」这一趟往返在逻辑尺寸为小数时会多出 1px：
//!
//! ```text
//! 客户区 1638x1088 物理 → 1310.4x870.4 逻辑 → round(1310.4*1.25)=1639（+1）
//! ```
//!
//! 渲染子窗 `Chrome_RenderWidgetHostHWND` 因此比窗口客户区宽高各多 1px，
//! 多出来的下 / 右 1px 条被窗口裁掉——描边 `::after inset:0` 的下边与右边
//! 恰好画在那条里，于是「computedStyle 说有线、WebView 截图也有线，屏幕上却没有」。
//! 脑图窗 1180x760 逻辑在 125% 下恰好整除，所以一直没暴露。
//!
//! ## 本模块的修法（方案 A）
//! 窗口尺寸变化后，直接读 `GetClientRect` 的**物理**尺寸，走 WebView2 COM
//! `ICoreWebView2Controller::SetBounds` + 容器 `SetWindowPos` 原样下发，
//! 全程不做 logical↔physical 换算，把 Tauri 这一层的取整误差彻底消除。
//!
//! 不碰 `undecorated_resizing` 的 hit-test 子窗，也不改 `decorations` / `shadow` /
//! `transparent` 任何标志——四边缩放与 Aero Snap 的行为完全不变。
//!
//! ## 实测边界（如实记录，勿夸大）
//! 本修法把「窗口客户区 → WRY_WEBVIEW 容器 → controller.Bounds」这条链路
//! 全部校成精确物理值（诊断日志逐层回读确认相等）。但最内层
//! `Chrome_RenderWidgetHostHWND` 由 Chromium 自己按 CSS 视口尺寸创建，
//! 仍可能比客户区大 1px——那一层不在 Tauri 可控范围内。
//! 因此**必须配合前端方案 C**（描边 `::after` 下 / 右内收 1px）才能保证
//! 四边在屏幕上始终可见。屏幕直抓复验：分数尺寸下四边最外像素均为 accent。
//!
//! 非 Windows 平台为空实现（GTK / WKWebView 的视图由平台自行贴合父容器，
//! 不存在这条取整链路）。

/// Windows 实现：按窗口客户区的物理尺寸校正 WebView2 bounds。
#[cfg(windows)]
mod imp {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClientRect, SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER,
    };

    /// 把 `window` 的 WebView2 渲染区域贴合成窗口客户区（物理像素，零换算）。
    ///
    /// 通过 `with_webview` 取平台 controller，回调由运行时保证在 WebView 所属
    /// 线程执行，符合 COM 单线程套间要求。任何一步失败都静默跳过：校正只是
    /// 让描边可见，失败时退化成修复前的表现，绝不影响窗口可用性。
    pub fn fit_to_client(window: &tauri::WebviewWindow) {
        let Ok(raw_hwnd) = window.hwnd() else { return };
        // HWND 内含裸指针不是 Send，而 with_webview 的闭包要求 Send；
        // 句柄值本身是进程内稳定的整数，按 usize 跨线程搬运再还原即可。
        let hwnd_value = raw_hwnd.0 as usize;
        let _ = window.with_webview(move |platform| {
            let hwnd = HWND(hwnd_value as *mut core::ffi::c_void);
            let controller = platform.controller();
            unsafe {
                let mut client = RECT::default();
                if GetClientRect(hwnd, &mut client).is_err() {
                    return;
                }
                let width = client.right - client.left;
                let height = client.bottom - client.top;
                // 最小化 / 尚未布局时客户区为 0，此时下发会把 WebView 压没
                if width <= 0 || height <= 0 {
                    return;
                }
                let bounds = RECT { left: 0, top: 0, right: width, bottom: height };
                if controller.SetBounds(bounds).is_err() {
                    return;
                }
                // controller 的父窗是 wry 建的 WRY_WEBVIEW 容器，它的窗口矩形
                // 也要同步，否则容器仍按旧尺寸裁剪里面的渲染子窗。
                let mut container = HWND::default();
                if controller.ParentWindow(&mut container).is_err() {
                    return;
                }
                // 同步下发（不带 SWP_ASYNCWINDOWPOS）：跨线程异步投递会让容器
                // 的 WM_SIZE 晚于本次校正，WebView2 又按旧容器尺寸重算一遍，
                // 校正就被吃掉。同步 SetWindowPos 让容器当场完成 WM_SIZE。
                let _ = SetWindowPos(container, None, 0, 0, width, height, SWP_NOACTIVATE | SWP_NOZORDER);
                // 容器尺寸就位后再压一次 controller bounds，确保 Chromium 侧
                // 渲染子窗按最终尺寸重建（顺序反了会被容器的 WM_SIZE 覆盖）。
                let _ = controller.SetBounds(bounds);
                crate::webview_fit::trace(&format!("client={width}x{height} applied"));
            }
        });
    }
}

#[cfg(not(windows))]
mod imp {
    /// 非 Windows：WebView 由平台视图自行贴合，无需校正。
    pub fn fit_to_client(_window: &tauri::WebviewWindow) {}
}

/// 窗口尺寸 / DPI 变化后调用：让 WebView 渲染区域与客户区严丝合缝。
pub fn fit_to_client(window: &tauri::WebviewWindow) {
    imp::fit_to_client(window);
}

/// 诊断日志：仅在设置 `TALEWEAVER_FIT_TRACE` 时追加写临时目录日志。
/// 发布版无控制台（windows_subsystem），stderr 看不到，故落文件。
pub fn trace(message: &str) {
    if std::env::var_os("TALEWEAVER_FIT_TRACE").is_none() {
        return;
    }
    let line = format!("[fit] {message}\n");
    let _ = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(std::env::temp_dir().join("tw-fit-trace.log"))
        .and_then(|mut f| std::io::Write::write_all(&mut f, line.as_bytes()));
}