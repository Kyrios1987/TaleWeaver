# TaleWeaver 1.7.1 出包报告

- 出包时间：2026-12-09 23:54
- 版本依据：1.7.0 出包后才发现 #13 引入的标签拖拽回归，按「修 bug → 末位 +1」约定重出 **1.7.1**
- 本版范围：**只叠加标签拖拽修复（`pointer-events` 一处）**，其余与 1.7.0 完全相同；**未改任何色值**

## 一、产物清单

| 文件 | 大小 | sha256 |
| --- | --- | --- |
| `release/TaleWeaver-Setup-1.7.1.exe` | 5,745,969 B | `b43afbaebed433f0411aab654e9b0706d29a0f665259285a9de7317c88ecf52b` |
| `release/TaleWeaver-Portable-1.7.1.zip` | 7,515,918 B | `6eec7dd7cc99f5c97c7567ff86ce9685fe9ce8175655482afab93b07aadea6eb` |
| `release/portable-1.7.1/TaleWeaver.exe` | 19,212,800 B | `18f4a76133e990833b005370362e52e354886cb14c0181e43599a24f74c39f9e` |
| `release/portable-1.7.1/使用说明.txt` | 7,478 B | `b864e07d8bc6846c98283805eb8e424ec36e3f780535b289d133a1c014529895` |

Portable zip 内含且仅含两项：`TaleWeaver.exe`（19,212,800 B）+ `使用说明.txt`（7,478 B）。

> 说明：zip 于 23:59 重新打包一次——16px 图标描述由「红点仍可辨」改为「红点只剩约一个像素（能看出有个小红点，但认不出是圆点）」，依据是像素统计（`app-icon-170-shell-small-x8.png` 中红点包围盒 8×8 px，折算 16px 约 0.8 px）。Setup 与 exe 未变动，sha256 与首发一致。

## 二、五层密钥审计（全部 0 个真实密钥）

| 层 | 范围 | 结论 |
| --- | --- | --- |
| L1 源码 | `src/` + `src-tauri/src/` | `sk-xxxx` 真实形态 0；硬编码 key 赋值 0 ✅ |
| L2 dist | `index.html` / `index-Cb2YE8sO.js` / `index-ELww2Opi.css` | `sk-` 命中 JS 7 次、CSS 40 次，**全部为 `desk-*` 与 `mask-*` 的伪命中**（如 `desk-window`、`mask-box-image`），无密钥形态 ✅ |
| L3 exe | Portable exe 18.3 MB | `sk-[A-Za-z0-9]{16,}` 0 ✅；`DEEPSEEK_API_KEY` 0 ✅；`api_key` ×2 为 Rust 结构体字段名（`provider/base_url/api_key/model/thinking_model/...` 序列化字段）、`apiKey` ×1 为 IPC 返回字段名、`Bearer ` ×1 为 HTTP 协议前缀，均为代码标识符非密钥值 ✅ |
| L4 NSIS 载荷 | 静默解包后仅 2 文件 | `TaleWeaver.exe` / `uninstall.exe` 两者 `sk-xxxx` 均 0 ✅；uninstall.exe 全项 0 ✅ |
| L5 数据层 | 构建期注入源 | `src-tauri/src/service.rs:70` 的 `std::env::var("DEEPSEEK_API_KEY")` 严格受 `cfg!(debug_assertions)` 门控，release 恒为 `None`，exe 内 `DEEPSEEK_API_KEY` 字符串 0 命中，证明该分支已被编译器裁掉 ✅ |

**结论：安装包内不存在任何可用 API 接入。**

## 三、产物一致性

- Setup 载荷 `TaleWeaver.exe` 与构建产物 `src-tauri/target/release/TaleWeaver.exe`：长度完全相同（19,212,800 B），**仅 3 字节差异**（偏移 13,998,314–16），内容为 bundle type 标记 `__TAURI_BUNDLE_TYPE_VAR_UNK` → `__TAURI_BUNDLE_TYPE_VAR_NSS`，符合 Tauri 打 NSIS 时的预期改写。
- 前端资源哈希与 1.7.0 完全一致（`index-Cb2YE8sO.js` / `index-ELww2Opi.css`）——本版只改 CSS 未改 JS，且 Vite 对该 CSS 改动后仍产出同名哈希，说明改动确在 CSS 层。

## 四、运行时核验（`tests/verify-package-170.mjs`，已改指 1.7.1 包）

直接启动 `release/portable-1.7.1/TaleWeaver.exe`，读实际加载的 CSSOM / computed style，13 项全 ✅：

- 样式表 `index-ELww2Opi.css`、脚本 `index-Cb2YE8sO.js` 与本次构建一致
- `.tab-icon` / `.tab-title` / `.tab-dot` 的 computed `pointer-events` 均为 `none`；`.tab-close` 为 `auto`（保持可点）
- `themeId=default`、窗口圆角 8px、`.tab-inner` 存在、主页地球图标存在、主页标签底 `rgba(0,0,0,0)`（素色底）
- `window.__TAURI__.app.getVersion()` 返回 **1.7.1**

## 五、安装器升级行为（供用户参考）

Tauri NSIS 模板 `pages/reinstall.nsh` 的实际逻辑：

- 已装旧版且新版更高（升级）时，弹「维护选项」页，两项：**① 安装前卸载（默认勾选）② 请勿卸载**
- 选 ② 直接覆盖安装，不跑旧卸载器
- 默认勾 ① 是 NSIS 模板写死的行为，Tauri 2 的 `bundle.windows.nsis` 无配置项可改默认值

卸载老版本的实际影响（`installer.nsi:590-606`）：

- 「删除应用数据」复选框默认**不勾**（仅 `/DELETEAPPDATA` 参数才置位）→ `%LOCALAPPDATA%\local.tale-weaver\EBWebView` 不受影响，标签页 / 主题等偏好保留
- 只删安装目录（`%LOCALAPPDATA%\TaleWeaver · 故事编织者`）+ 注册项 + 快捷方式
- 作品库在 `文档\TaleWeaver`，与安装目录无关，**卸载不动稿件**

## 六、已知信息暴露项（非缺陷，取舍记录）

**二进制含构建机依赖镜像路径，不含密钥与用户数据，可接受。**

- 现象：`TaleWeaver.exe` 的 panic 字符串里带 `registry\src\rsproxy.cn-e3de039b2554c837\http-1.6.0\...`，暴露 Rust 镜像源域名与 registry 索引哈希。（`target/` 里的 rustc 路径，不含 workspace 绝对路径）
- 定性：`rsproxy.cn` 是公开的 Rust 镜像源，`e3de039b2554c837` 是 registry 索引哈希，两者**均不构成密钥、不构成用户隐私**。这是 Rust `panic!` 默认携带 `file!()` 的行为。
- 消除代价：需 `strip` + `panic=abort`。`panic=abort` 会让用户崩溃时拿不到调用栈 —— 本产品是离线单机工具，用户出问题只能截图回来求助，砍掉可诊断性换「好看」得不偿失；`strip` 对 19 MB 包体节省有限，却会让后续所有崩溃报告失效。
- 裁决（2026-12-10）：**本轮不改。** 记录为取舍项而非缺陷。

## 七、残留风险 / 待人工复核

1. **本机存在一处安装注册项污染**（非产品问题，见交接文档）：`HKCU\...\Uninstall\TaleWeaver · 故事编织者` 的 `InstallLocation` 与 `HKCU\Software\一个人力量有限制作组\TaleWeaver · 故事编织者` 默认值均指向已删除的临时解包目录 `%TEMP%\tw-nsis-83a5dd9a`，`DisplayVersion` 记为 1.7.0。若直接安装 1.7.1，`RestorePreviousInstallLocation` 会把程序装进该临时目录。**装包前必须先清理此污染。**
2. 真人手感项目仍需人工验收：四边拖拽缩放手感、Aero Snap、任务栏 16px 图标观感、脑图骨架态收起钮、十套主题逐套观感。
3. `qa-mindmap-close-170` / `qa-window-radius-170` 无产物留存，`qa-window-bounds-170` / `qa-window-border-160` 产物时间早于本批修复版，需 QA 补跑（已交办）。