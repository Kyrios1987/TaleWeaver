#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod webview_fit;

use std::path::PathBuf;

use serde::Deserialize;
use serde_json::Value;
use taleweaver::library;
use taleweaver::service::{Service, ServiceError};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri::webview::{PermissionKind, PermissionResponse};

/// 关窗前请前端落盘的事件名（前端在 App.tsx 里监听，落完调 `quit_after_flush`）
const BEFORE_QUIT: &str = "tw:before-quit";
/// 等前端落盘的上限：超过就直接退出，保证窗口任何时候都关得掉
const BEFORE_QUIT_GRACE_MS: u64 = 6_000;

/// 前端落盘完成后放行退出。走这个命令而不是 `window.close()`：
/// close 会再触发一次 CloseRequested，来回踢皮球。
#[tauri::command]
fn quit_after_flush(app: AppHandle) {
    app.exit(0);
}

/// 1.8.4：流式对话。事件名固定，靠 payload 里的 `id` 分流，
/// 这样同一个面板开多路流也不会串台。
const AI_STREAM: &str = "ai-stream";

/// 起一个线程跑流，立刻返回。
///
/// 不走 `project_request` 那条手写路由：那条路是「一请求一响应」的，
/// 拿不到增量。Tauri 的 invoke 也没有 AbortSignal，所以「停止」是
/// 另一条命令 `ai_chat_cancel`，只负责打标记，由读循环自己收尾。
#[tauri::command]
fn ai_chat_stream(app: AppHandle, service: State<'_, Service>, id: String, body: Value) -> Result<(), String> {
    let ai = service.ai_handle();
    let handle = app.clone();
    std::thread::spawn(move || {
        let stream_id = id.clone();
        let res = ai.chat_stream(&stream_id, &body, |event| {
            let _ = handle.emit(AI_STREAM, event.payload());
        });
        if let Err(e) = res {
            let _ = handle.emit(AI_STREAM, taleweaver::ai::StreamEvent::Failed { id, message: e }.payload());
        }
    });
    Ok(())
}

/// 停止某一路流：只打标记，读循环在下一行收尾（已推出去的内容保留）。
#[tauri::command]
fn ai_chat_cancel(id: String) -> Result<(), String> {
    taleweaver::ai::cancel_stream(&id);
    Ok(())
}

#[tauri::command]
async fn project_request(
    service: State<'_, Service>,
    method: String,
    path: String,
    body: Option<Value>,
) -> Result<Value, ServiceError> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.request(&method, &path, &body.unwrap_or(Value::Null)))
        .await
        .map_err(|_| ServiceError::unavailable())?
}

// ===== 窗口模型（文档 02 第 1 / 7.9 / 9 节，对标阅文作家助手 5.26.1）=====
//
// 主窗只有一个（书架 / 写作同窗切页，2026-12-07 起为多标签页）；此外只有一类窗：
//   · 面板独立窗 panel-<project>-<tool>
// 「不抢主窗焦点」「点关闭只是隐藏不销毁」「记忆位置尺寸」。
// （码字悬浮窗已按用户要求删除，2026-12-07。）

/// 独立窗清单：tool -> (中文标题, 最小宽度)。高一律 700（照蓝本：AI 325 / 其它 720）。
const PANEL_TOOLS: [(&str, &str, f64); 6] = [
    ("outline", "大纲", 720.0),
    ("characters", "角色", 720.0),
    ("settings", "设定", 720.0),
    ("ai", "AI 助手", 325.0),
    ("reference", "资料库", 720.0),
    ("inspiration", "灵感箱", 720.0),
];

/// 前端记忆的窗口位置尺寸（localStorage），创建时带进来；不合法则用默认。
///
/// **单位一律物理像素**（D170-1）：前端 `outerPosition()` / `outerSize()` 返回的就是
/// 物理像素，1.6.x 起一直如此存盘，但恢复时误用了 builder 的逻辑像素接口
/// （`position()` / `inner_size()`），DPI≠100% 时每次重开都放大一个缩放倍数。
/// 现改为创建后按物理值下发（见 `restore_bounds`），旧存盘数据天然兼容、无需迁移。
#[derive(Deserialize, Clone, Copy, Debug)]
struct Bounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

impl Bounds {
    /// 明显不可能是窗口尺寸的值直接判废（负数 / 0 / 大于 8K 屏）。
    fn is_sane(&self) -> bool {
        self.width >= 200 && self.height >= 150 && self.width <= 16384 && self.height <= 16384
    }
}

fn is_uuid(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|value| value.to_string() == id)
}

/// 记忆的位置是否仍落在某台显示器内（照蓝本 isBoundsInDisplay）：全在屏外就丢弃。
///
/// `available_monitors()` 的 position / size 同为物理像素，与本结构同单位；
/// 多屏不同 DPI 也成立（虚拟桌面坐标本就是物理像素，不受各屏缩放影响）。
fn bounds_visible(app: &AppHandle, b: &Bounds) -> bool {
    let Ok(monitors) = app.available_monitors() else { return false };
    monitors.iter().any(|m| {
        let pos = m.position();
        let size = m.size();
        let (mx, my) = (pos.x as i64, pos.y as i64);
        let (mw, mh) = (size.width as i64, size.height as i64);
        let (bx, by) = (b.x as i64, b.y as i64);
        let (bw, bh) = (b.width as i64, b.height as i64);
        bx + bw > mx && bx < mx + mw && by + bh > my && by < my + mh
    })
}

/// 按**物理像素**恢复窗口位置尺寸（D170-1）。
///
/// 不能用 builder 的 `position()` / `inner_size()`——那两个收的是逻辑像素，
/// 而前端存的是物理像素。这里在窗口建好后用 `PhysicalPosition` / `PhysicalSize`
/// 下发，运行时不做任何 logical↔physical 换算，多屏不同 DPI 也不会串。
///
/// 尺寸下限按当前屏 DPI 把逻辑最小值换算成物理值后再夹，避免 125% 下
/// 用逻辑最小值去夹物理尺寸导致窗口被缩得过小。
fn restore_bounds(
    window: &tauri::WebviewWindow,
    bounds: Bounds,
    min_width_logical: f64,
    min_height_logical: f64,
) {
    let scale = window.scale_factor().unwrap_or(1.0).max(0.1);
    let min_w = (min_width_logical * scale).round() as u32;
    let min_h = (min_height_logical * scale).round() as u32;
    let size = tauri::PhysicalSize::new(bounds.width.max(min_w), bounds.height.max(min_h));
    let _ = window.set_size(size);
    let _ = window.set_position(tauri::PhysicalPosition::new(bounds.x, bounds.y));
}

#[tauri::command]
async fn open_panel_window(
    app: AppHandle,
    project: String,
    tool: String,
    bounds: Option<Bounds>,
) -> Result<(), String> {
    let Some((_, title, min_width)) = PANEL_TOOLS.iter().find(|(key, _, _)| *key == tool) else {
        return Err("面板窗口类型无效".into());
    };
    if !is_uuid(&project) {
        return Err("作品编号无效".into());
    }
    let label = format!("panel-{project}-{tool}");
    // 已开则切过去，不重复开（文档 02 第 7.9 节）
    if let Some(existing) = app.get_webview_window(&label) {
        existing.show().map_err(|_| "无法显示面板窗口".to_string())?;
        return existing.set_focus().map_err(|_| "无法切换到面板窗口".into());
    }
    let url = WebviewUrl::App(format!("index.html?view=panel&project={project}&tool={tool}").into());
    let builder = WebviewWindowBuilder::new(&app, &label, url)
        .title(format!("TaleWeaver · {title}"))
        .inner_size(1030.0, 720.0)
        .min_inner_size(*min_width, 700.0)
        // 1.4.0 #9：去掉系统标题栏，头部由前端自绘（拖拽区 + 「回到侧边栏」）。
        // shadow(false)：用户 2026-12-09 拍板——shadow:true 时 Windows 只允许上边缘缩放
        // （tauri-runtime-wry undecorated_resizing.rs 锁死），放弃系统投影换四边缩放 + Aero Snap。
        .decorations(false)
        .shadow(false)
        // 1.7.0 #12：窗口四角透明，前端三根 border-radius:8px 画圆角外框。
        // transparent 不影响 undecorated_resizing 的四边 hit-test（已实机验证）。
        .transparent(true)
        // 打开时不抢主窗焦点（蓝本同款）
        .focused(false)
        // 关掉 WebView2 原生拖放：它在 Windows 上会吃掉网页内的 HTML5 拖拽
        .disable_drag_drop_handler();
    let window = builder.build().map_err(|_| "无法打开面板窗口".to_string())?;
    // D170-1：记忆值是物理像素，建好后按物理值下发（不走 builder 的逻辑接口）
    if let Some(b) = bounds.filter(|b| b.is_sane() && bounds_visible(&app, b)) {
        restore_bounds(&window, b, *min_width, 700.0);
    }
    Ok(())
}

/// 脑图独立窗（用户 2026-12-07 定：只有窗口形态，没有右栏面板）。
/// 行为与面板独立窗一致：不抢焦点、关闭只隐藏、记忆位置尺寸。
#[tauri::command]
async fn open_mindmap_window(
    app: AppHandle,
    project: String,
    bounds: Option<Bounds>,
) -> Result<(), String> {
    if !is_uuid(&project) {
        return Err("作品编号无效".into());
    }
    let label = format!("mindmap-{project}");
    if let Some(existing) = app.get_webview_window(&label) {
        existing.show().map_err(|_| "无法显示脑图窗口".to_string())?;
        return existing.set_focus().map_err(|_| "无法切换到脑图窗口".into());
    }
    let url = WebviewUrl::App(format!("index.html?view=mindmap&project={project}").into());
    let builder = WebviewWindowBuilder::new(&app, &label, url)
        .title("TaleWeaver · 脑图")
        .inner_size(1180.0, 760.0)
        .min_inner_size(840.0, 700.0)
        // 1.4.0 #9：与面板独立窗同口径（无系统标题栏 + shadow:false 保四边缩放）
        // 1.7.0 #12：四角透明 + 前端 8px 圆角，与面板独立窗同口径
        .decorations(false)
        .shadow(false)
        .transparent(true)
        .focused(false)
        .disable_drag_drop_handler();
    let window = builder.build().map_err(|_| "无法打开脑图窗口".to_string())?;
    // D170-1：同面板独立窗，记忆值按物理像素恢复
    if let Some(b) = bounds.filter(|b| b.is_sane() && bounds_visible(&app, b)) {
        restore_bounds(&window, b, 840.0, 700.0);
    }
    Ok(())
}

/// 把前端导出的 data URL（脑图 PNG / SVG）落盘。路径由用户在保存对话框里选定。
#[tauri::command]
fn save_export_file(path: String, data_url: String) -> Result<(), String> {
    let (mime, payload) = data_url
        .split_once(',')
        .ok_or_else(|| "导出内容格式无效".to_string())?;
    let bytes = if mime.ends_with(";base64") {
        decode_base64(payload).ok_or_else(|| "导出内容编码无效".to_string())?
    } else {
        payload.as_bytes().to_vec()
    };
    std::fs::write(&path, bytes).map_err(|_| "无法写入导出文件".to_string())
}

/// 极简 base64 解码（只用于导出文件落盘，避免为它多引一个依赖）。
fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() / 4 * 3);
    let mut buffer = 0u32;
    let mut bits = 0u32;
    for byte in input.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return None,
        } as u32;
        buffer = (buffer << 6) | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buffer >> bits) & 0xFF) as u8);
        }
    }
    Some(out)
}

/// 追加 WebView2 启动参数（保留用户/系统已有值，不覆盖）。
///
/// 背景：本机实测发现 Chromium 沙箱在此环境下无法初始化——WebView2 的 browser/gpu/utility
/// 子进程能创建，但 renderer 进程一启动即崩溃（CDP 报 `Inspector.detached: Render process gone`），
/// 表现为窗口全白后闪退。加 `--no-sandbox` 后 renderer 正常启动、页面完整渲染。
///
/// 已用最小探针项目（零业务代码）对照验证：探针与本项目表现完全一致 → 属环境层问题，
/// 非本项目代码缺陷。此参数只影响本地渲染隔离，不改变任何数据读写行为。
fn append_webview_args(extra: &str) {
    const KEY: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";
    let mut current = std::env::var(KEY).unwrap_or_default();
    for arg in extra.split_whitespace() {
        if !current.split_whitespace().any(|existing| existing == arg) {
            if !current.is_empty() {
                current.push(' ');
            }
            current.push_str(arg);
        }
    }
    // SAFETY: 在 Tauri 创建任何窗口/线程之前调用，此时进程内尚无并发环境变量读写。
    unsafe { std::env::set_var(KEY, current) };
}

fn main() {
    // 关闭 Chromium 沙箱：见 append_webview_args 注释（否则 renderer 进程无法启动 → 白屏闪退）
    append_webview_args("--no-sandbox");

    // 开发时从项目根 .env 加载 DEEPSEEK_API_KEY（生产环境由 ai.json 持久化，无需 .env）
    let _ = dotenv::dotenv();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        // 编辑区右键菜单要读剪贴板（判断「粘贴」能不能点 + 执行粘贴）。
        // WebView2 默认每次都弹「想要查看复制到剪贴板的文本和图像」，这里直接放行；
        // 其余权限（麦克风 / 相机 / 定位 / 通知等）一律保持默认，仍然弹框询问。
        .on_permission_request(|_, kind| match kind {
            PermissionKind::ClipboardRead => PermissionResponse::Allow,
            _ => PermissionResponse::Default,
        })
        .setup(|app| {
            // 应用配置目录（存作品库位置指针 + 插件启用状态），与作品库物理分离。
            //
            // 用 TALEWEAVER_DATA_DIR 覆盖库位置时（开发 / 验证），配置目录也要跟着走，
            // 否则验证过程中的「改库位置 / 插件开关」会写进用户真实的 settings.json。
            let (projects, config_dir) = match std::env::var_os("TALEWEAVER_DATA_DIR") {
                Some(value) if !value.is_empty() => {
                    let root = PathBuf::from(value);
                    let config = root.join("config");
                    (root, config)
                }
                _ => {
                    let config_dir = app.path().app_config_dir()?;
                    // 作品库位置（文档 07 第 4 节：默认 文档\TaleWeaver，可在设置内改/迁移）。
                    //
                    // 这里不能只看「目录存在」：本机文档目录被 OneDrive 重定向后，Rust 进程对其
                    // 完全不可写（建子目录、写文件均返回 NotFound），必须实测写入能力再决定。
                    // 候选顺序：文档目录 → 物理 Documents → AppData。
                    let mut candidates: Vec<PathBuf> = Vec::new();
                    if let Ok(docs) = app.path().document_dir() {
                        candidates.push(docs.join("TaleWeaver"));
                    }
                    if let Some(profile) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
                        candidates.push(PathBuf::from(profile).join("Documents").join("TaleWeaver"));
                    }
                    candidates.push(app.path().app_data_dir()?.join("TaleWeaver"));
                    let projects = library::resolve(&config_dir, &candidates);
                    (projects, config_dir)
                }
            };
            app.manage(Service::new(projects, config_dir)?);
            Ok(())
        })
        .on_window_event(|window, event| {
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    if window.label() == "main" {
                        // 主窗关闭 = 整个程序退出。
                        //
                        // 但前端的保存是 400ms 防抖：用户打完最后一个字立刻 Alt+F4 /
                        // 任务栏右键关闭 / 系统注销，草稿还在防抖窗口里没落盘，
                        // 这一刀直接 exit 就把它带走了。所以先拦一次，请前端 flush 完
                        // 再由前端回调 `quit_after_flush` 放行。
                        //
                        // 兜底：前端若是崩了 / 没有监听，6 秒后照退——窗口不能关不掉。
                        api.prevent_close();
                        let _ = window.emit(BEFORE_QUIT, ());
                        let handle = window.app_handle().clone();
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_millis(BEFORE_QUIT_GRACE_MS));
                            handle.exit(0);
                        });
                    } else {
                        // 独立窗：点关闭只是隐藏、不销毁（文档 02 第 7.9 / 9 节）
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
                // D160-3：尺寸 / DPI 变化后按物理像素把 WebView 贴合客户区。
                // runtime 自身的 Resized 处理走「物理→逻辑→物理」往返，四舍五入
                // 会让渲染子窗比客户区大 1px，导致下 / 右描边被裁（详见 webview_fit）。
                // 本回调在 runtime 派发之后执行，正好覆盖掉那次带误差的下发。
                WindowEvent::Resized(size) => {
                    webview_fit::trace(&format!("event Resized {} {}x{}", window.label(), size.width, size.height));
                    if let Some(webview_window) = window.app_handle().get_webview_window(window.label()) {
                        webview_fit::fit_to_client(&webview_window);
                    } else {
                        webview_fit::trace(&format!("no webview window for {}", window.label()));
                    }
                }
                WindowEvent::ScaleFactorChanged { .. } => {
                    if let Some(webview_window) = window.app_handle().get_webview_window(window.label()) {
                        webview_fit::fit_to_client(&webview_window);
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            project_request,
            open_panel_window,
            open_mindmap_window,
            save_export_file,
            quit_after_flush,
            ai_chat_stream,
            ai_chat_cancel
        ])
        .run(tauri::generate_context!())
        .expect("could not open TaleWeaver desktop window");
}
