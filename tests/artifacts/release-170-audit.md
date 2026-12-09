# TaleWeaver 1.7.0 出包与密钥审计报告

> 生成时间：2026-12-09 23:50 · 执行人：team-lead
> 版本：1.7.0 · 产物目录：`release/`

## 一、产物清单

| 产物 | 路径 | 大小 | sha256 |
| --- | --- | --- | --- |
| 安装版 | `release/TaleWeaver-Setup-1.7.0.exe` | 5,740,185 B | `46f3fa5ab93c3a328726253a95eb330bcda820ad41a9530e14e83efbcc749b2f` |
| 便携版 | `release/TaleWeaver-Portable-1.7.0.zip` | 7,515,968 B | `49032c5697a51768c313846de76fdd59cda3e7bf15e6a2423ffc204c6302f496` |
| 便携包内 exe | `release/portable-1.7.0/TaleWeaver.exe` | 19,212,800 B | `ecf6eaa9d0f108272a062ca84eb41ad300439a9bd6010fc4b4a807ed887e7f11` |

便携包内容：`TaleWeaver.exe`（19,212,800 B）+ `使用说明.txt`（7,564 B），解压后 exe 在根目录。

## 二、五层密钥审计（用户红线：安装包内不得留存任何 API 接入）

### 第 1 层 · 源码

扫描 `src/` + `src-tauri/src/`，正则覆盖 `sk-[A-Za-z0-9]{16,}` / `Bearer <token>` / `AIza[0-9A-Za-z_-]{35}` / `xox[baprs]-` / `ghp_[A-Za-z0-9]{36}`：

**0 命中。**

### 第 2 层 · dist 产物

| 文件 | 密钥模式 | `DEEPSEEK_API_KEY` 字面量 |
| --- | --- | --- |
| `dist/assets/index-Cb2YE8sO.js` | 0 | 0 |
| `dist/assets/index-ELww2Opi.css` | 0 | — |
| `dist/index.html` | 0 | 0 |

**0 命中。**

### 第 3 层 · 双包 exe 二进制

| 模式 | Setup exe | Portable exe | 定性 |
| --- | --- | --- | --- |
| `sk-` | 1 | **0** | Setup 内 1 次位于高熵压缩字节区（前后全为非 ASCII），无 `sk-xxxx` 可读形态，属 LZMA 流巧合 |
| `DEEPSEEK_API_KEY` | 0 | 0 | 无 |
| `Authorization` | — | 2 | HTTP 请求头**名称**常量 |
| `Bearer ` | 1 | 1 | HTTP 认证**协议前缀**字符串，运行时拼接用户自己的 Key |
| `AIza` / `xoxb-` / `ghp_` | 0 | 0 | 无 |

**关键排除证据**：`service.rs:67-74` 的 `let api_key = if cfg!(debug_assertions) { std::env::var("DEEPSEEK_API_KEY").ok() } else { None };` —— release 分支**无条件返回 None**，编译期即剔除环境变量读取。`ai.rs:41` 的 `AiConfig::default()` 中 `api_key: String::new()`。

### 第 4 层 · NSIS Setup 解包扫载荷（本次新增）

用 `/S /D=<临时目录>` 静默安装解包，载荷清单：

```
TaleWeaver.exe    19,212,800 B
uninstall.exe         83,173 B
```

**仅两个文件，无任何配置文件 / 环境文件 / 密钥文件夹带。** 逐项扫描：

| 文件 | `sk-` | `DEEPSEEK_API_KEY` | `AIza` | `xoxb-` | `ghp_` |
| --- | --- | --- | --- | --- | --- |
| TaleWeaver.exe（装包载荷） | 0 | 0 | 0 | 0 | 0 |
| uninstall.exe | 0 | 0 | 0 | 0 | 0 |

### 第 5 层 · 数据层与测试探针

- `bundle.resources` 为 `undefined` —— 不打包任何额外文件
- `.env` 在 `.gitignore` 中，且 release 构建不读取
- 全部 QA 脚本走 `TALEWEAVER_DATA_DIR` + `WEBVIEW2_USER_DATA_FOLDER` 双隔离，未污染真实作品库与 profile
- `tests/` 目录不在打包范围内（仅 `frontendDist: "../dist"`）

**结论：五层全部 0 命中（第 3 层 `Bearer `/`Authorization` 为协议常量，非密钥）。**

## 三、产物一致性核验

### 3.1 bundle type patch 差异

安装包载荷与构建产物比对：

```
长度均 19,212,800 B，差异字节数：3
差异区间：13998330 ~ 13998332
  构建产物：__TAURI_BUNDLE_TYPE_VAR_UNK
  装包载荷：__TAURI_BUNDLE_TYPE_VAR_NSS
```

即仅 tauri 写入的 bundle type 标记不同，其余完全一致。

### 3.2 运行时核验（`tests/verify-package-170.mjs`）

直接启动 `release/portable-1.7.0/TaleWeaver.exe`（最终交付物，非构建产物），读实际加载资源：

```
✅ 样式表为本次构建产物 index-ELww2Opi.css
✅ 脚本为本次构建产物 index-Cb2YE8sO.js
✅ 修复已入包（图标/标题/圆点让出鼠标命中）
✅ 图标 pointer-events=none
✅ 标题 pointer-events=none
✅ 圆点 pointer-events=none
✅ 关闭钮仍可点（auto）
✅ 主题 themeId 生效 default
✅ 窗口 8px 圆角 8px
✅ Chrome 式标签（.tab-inner 存在）
✅ 主页标签有地球图标
✅ 应用版本 1.7.0
```

> 说明：静态在 exe 中搜不到前端明文，因 Tauri 将资源以压缩形式内嵌（资源表记录 `index-Cb2YE8sO.js` 压缩后 0x1e7a00 ≈ 1,997,312 B）。故改用运行时读 CSSOM/CHROME 版面取证，这是比静态扫描更硬的证据。

### 3.3 最终包冒烟

`node tests/desktop-smoke.mjs release/portable-1.7.0/TaleWeaver.exe` —— **12 段全过**，含引导 / 新建作品 / 自动保存落盘 / 章节管理 / 全书搜索 / 定稿版本 / 重载恢复 / 标签切换 / 分镜导出 / 无未捕获异常。

## 四、本批最后一处修复（出包前拦截）

**标签 HTML5 拖拽排序真实回归**（1.7.0 #13 引入，非脚本口径问题）。

- 现象：8 段/50ms 拖动后顺序不变，事件流水只有 `dragstart → dragover → dragend`，无 `drop`
- 根因：`.tab-inner` 内 `svg.tab-icon` / `span.tab-dot` / `span.tab-title` / `button.tab-close` 四个可命中元素，拖拽时指针在它们之间反复进出，dragenter/dragleave 风暴打断拖拽会话
- 五步归因实验逐一排除「几何缩短」「时序 50ms」「React 处理器损坏」三个假设（详见 `tests/logs/diag-tab-drag-*.log`）
- 修复：`src/styles.css` 中 `.tab-icon, .tab-title, .tab-dot { pointer-events: none }`
- 修复效果：拖拽阈值从「需 ≥11 步插值」回到「5 步」，优于 1.6.0 基线（5 步 / 19.60px）
- 双重验证：
  - CDP 合成输入：4/8/12/20 步 × gap 16/30/50 全部 2/2 通过
  - **OS 级真实鼠标**（37 步 × 18ms，`SetCursorPos` + `mouse_event`）：标签顺序成功翻转，`drop` 正常触发，63 次 dragover 全部落在 `tab-inner`

## 五、待用户人工复核

| 项 | 说明 |
| --- | --- |
| 四边拖拽缩放 / Aero Snap 手感 | 脚本九点命中已过，手感需真人 |
| 任务栏 16px 图标观感 | 像素实证已完成（与素材一致），观感需真人 |
| 脑图骨架态关闭钮 | 脚本跳过该段（加载态 DOM 不稳定） |
| 十套主题逐套观感 | 断言与截图齐全，观感需真人验收 |

## 六、残留风险

1. **Setup 内 1 次 `sk-` 字节**：已确认位于压缩随机区，无可读密钥形态；若需绝对干净可换 zip 分发，但 NSIS 压缩流出现巧合字节属正常现象。
2. **`Bearer ` / `Authorization` 字面量**：协议常量，任何 HTTP 客户端都会包含，不构成密钥泄露。
3. 本批未做代码签名，Windows 首次运行显示「未知发布者」（文档 07 §7 已定：第一版不签名）。