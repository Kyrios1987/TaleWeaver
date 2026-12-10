# TaleWeaver · 故事编织者 — 交接文档

> 写于 2026-12-10（Asia/Shanghai），1.8.2 发版后同步过一次；2026-12-11 补了 1.8.3 的上下文包改动。
> 要确认 HEAD 直接 `git log -1`，别信这里的哈希（本文档自己也在这个提交里）。
> 本文只讲「接手需要知道的事」：怎么跑、代码在哪、哪四道闸、什么没做完、哪些坑踩过。

---

## 1. 一句话现状

Windows 桌面写作工具（Tauri v2 + React 18 + TypeScript + Rust + SQLite），本地离线，唯一联网功能是 AI 助手。
**当前已发布到 1.8.7**（`release/TaleWeaver-Setup-1.8.7.exe` + `release/portable-1.8.7/` + `release/TaleWeaver-Portable-1.8.7.zip` + `release/RELEASE-NOTES-1.8.7.md`）；1.8.6 及更早的产物已挪进 `..\taleweaver-release-archive\`。
1.8.1 是主题大改版，1.8.2 是三个小修（跨窗「去设置」、面板窗/脑图窗缩放热区、`tests/README.md`），都不动配色。
1.8.3 只改一件事：AI 助手的上下文从「前端平铺 + 3000 字截断」换成后端组装的「写前上下文包」（命中角色 / 命中设定带祖先链 / 本章章纲 / 上一章结尾 / 总纲，按预算装箱）。外观、数据格式、依赖一律未动。
1.8.4 把 AI 助手推到「能用得像样」：对话改流式（SSE 增量 + 停止）、会话按书落 SQLite（不再是 localStorage）、四个预设问题、资料合并的 id 护栏、上下文预算可在设置里调；顺带修了 `details()` 排序不带卷序导致章节目录乱序、AI 认错「上一章」的真 bug。外观与依赖仍未动。
1.8.5 回到 AI 面板的四个「该有而没做」：正文选中一段右键就能递给它、上下文摘要行点开看明细、会话能改名能搜、预设跟着章节位置换；另加两条维护者向整理（`tests/artifacts` 不再入 git、CHANGELOG 拆成按版本）。外观、数据格式、依赖仍未动。
1.8.6 是「把话说全」：一致性检查不再截断（按段落切段逐段送检）且改为手动触发、读流失败给可读错误；大纲树上的批注/伏笔/状态可右键删除；并排多份纲不再被压扁（`flex: 0 0 auto`）；脑图/大纲画布跟主题、独立窗导图随尺寸重建；批注圆点与状态角标扩到 14px 热区；五处长文本 AI 请求补上 `timeoutMs`，并新增 `POST /projects/{id}/documents/{doc}/ai-chat`（加法，旧路由不动）。
§7 的 P0 已清空，剩下的是 P1 三条已知限制（明确接受不修）+P2 技术债。

---

## 2. 怎么跑起来

### 2.1 环境（这台机器上的真实路径）

| 东西 | 路径 / 说明 |
| --- | --- |
| Node | `C:\Users\1\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe`（v24.21.0）。**PATH 里没有 node / npm**，命令要写全路径 |
| Python | `C:\Users\1\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe`（做截图拼图，装了 Pillow） |
| cargo | 正常在 PATH，但**必须在 `src-tauri/` 目录下跑** |
| 仓库根 | `C:\Users\1\WorkBuddy\spaces\2026_12_06_03-58-59\taleweaver` |
| 用户数据 | `%USERPROFILE%\Documents\TaleWeaver\`（`library.db` + 各作品目录 + `ai.json` + `.trash`） |

### 2.2 常用命令

```powershell
# 前端类型检查（0 错误是底线）
& $node node_modules\typescript\bin\tsc --noEmit
# 前端回归闸（静态不变量 + 行为测试，10 条断言）
& $node tests\run.mjs
# 主题一致性（10 套 × 4 槽 swatch + 10 条网格兜底 + 5 套纸面装饰）
& $node tests\check-theme-consistency.mjs
# Rust 单测（153 passed / 1 ignored）
cd src-tauri; cargo test --quiet
# 前端产物 + 桌面壳
& $node node_modules\vite\bin\vite.js build
cd src-tauri; cargo build --release      # 产物 src-tauri\target\release\TaleWeaver.exe
# 打安装包（含前端构建，一条到底；本机没有 npm，CLI 要直接点 tauri.js）
cd ..; & $node node_modules\@tauri-apps\cli\tauri.js build
```

> **编译前先杀进程**：`Get-Process TaleWeaver -ErrorAction SilentlyContinue | Stop-Process -Force`
> 不杀会 `拒绝访问 (os error 5)`——release exe 被正在跑的实例占着。

测试数据（1.8.3 新增的两个 example，`src-tauri/` 下跑）：

```powershell
# 造一份可复现的测试作品（《雾港灯语》：5 角色 / 11 条设定 / 2 章正文 / 章纲），可重复跑
cargo run --example seed_fixture -- 'D:\某个空目录\tw-fixture'
# 新旧上下文对照：走生产函数 for_document，输出 tw-ctx-old.txt / tw-ctx-new.txt
cargo run --example context_packet -- 'D:\某个空目录\tw-fixture'
# GUI 里看这个库而不碰真实作品：设 TALEWEAVER_DATA_DIR 再启动 exe（main.rs:284）
```

### 2.3 打发布包（照着 1.8.3 走一遍就行）

1. 三处版本号 → 新版本：`package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`。
2. 杀进程，然后 `& $node node_modules\@tauri-apps\cli\tauri.js build`（在仓库根跑）。
   NSIS 产物落在 `src-tauri/target/release/bundle/nsis/TaleWeaver_<ver>_x64-setup.exe`，
   拷成 `release/TaleWeaver-Setup-<ver>.exe`。
   **注意 `bundle/nsis/` 里会同时躺着旧版本文件**（1.8.0/1.8.1 的都在），别按修改时间抓，按文件名抓。
3. 绿色版：把 `src-tauri/target/release/TaleWeaver.exe` 拷进 `release/portable-<ver>/`，
   连同 `使用说明.txt`（**版本号要改**，两处：首行标题 + 正文里的 exe 名），
   再压成 `release/TaleWeaver-Portable-<ver>.zip`（`Compress-Archive`）。
4. `release/` 在 `.gitignore` 里，包不进仓库。发完版把三个产物一起归档到
   `..\taleweaver-release-archive\`（与本仓库同级），仓库里只留最新一版。

---

## 3. 代码地图

### 3.1 Rust（`src-tauri/src/`，约 11,500 行）

| 文件 | 行数 | 职责 |
| --- | --- | --- |
| `ai_context.rs` | 598 | **写前上下文包**（1.8.3）：命中判定、祖先链补全、按预算装箱、`for_document()` 是唯一入口。改预算/命中规则只看这一个文件 |
| `store.rs` | 4190 | **全项目的心脏**：SQLite schema/迁移、作品与稿件读写、版本快照、备份、包导入导出、面板内容。改动前先读完文件头部的注释（有大量「为什么这么写」） |
| `store/backup.rs` | 274 | 备份：staging → 哈希校验 → `fs::rename` 原子替换 |
| `store/package.rs` | 266 | 作品打包/解包（导出 zip、导入 zip） |
| `store/plugins.rs` | 85 | 插件目录（资源/主题包） |
| `mindmap.rs` | 1020 | 脑图解析与导出（zip / 文本 / 缩略图） |
| `docx.rs` | 930 | docx 生成：**所有正文文本必须走 `write_text()`**（内部 `xml_escape` + 控制字符过滤 + 换行拆 `<w:br/>`） |
| `pdf.rs` | 749 | PDF 生成：折行在 `wrap_paragraph()` 阶段统一收口（控制字符先映射为空格） |
| `ai.rs` | 759 | AI 配置读写（`ai.json`）+ 统一的 `chat()` 请求。配置写盘统一走 `persist()`，别再开第二条写路。**它是纯管道**：只转发 `messages`，上下文由前端拼好后交给它 |
| `service.rs` | 737 | 应用服务层：路由分发（含 1.8.3 的 `ai-context`）、AI 配置下发、导出、在文件夹中显示 |
| `import.rs` | 533 | 稿件导入（txt/md/docx）：卷章识别、容器单位折叠、分组 |
| `main.rs` | 345 | Tauri builder、窗口创建、命令注册、**关窗落盘握手** |
| `script.rs` | 274 | 剧本卡片解析 |
| `library.rs` | 214 | 作品库位置（`settings.json`） |
| `webview_fit.rs` | 79 | D160-3：WebView2 渲染区 1px 贴合修复。**注释里明确写了不要碰 `undecorated_resizing` 的 hit-test 子窗** |

### 3.2 前端（`src/`）

| 位置 | 职责 |
| --- | --- |
| `App.tsx` | 主窗壳：多标签、关窗落盘握手（`tw:before-quit` → `quit_after_flush`）、`ResizeFrame` 挂载 |
| `views/Writer.tsx` | 写作页骨架（最大的一屏：工具栏/侧栏/编辑器/状态栏） |
| `views/Bookshelf.tsx` | 书架 |
| `views/PanelWindow.tsx` / `views/MindMapWindow.tsx` | 独立面板窗 / 脑图窗（各自一个 root class） |
| `components/` 41 个 | 面板（大纲/角色/设定/灵感/资料库/校对/版本/AI 助手/起名）、弹窗（设置/导出/查找替换/预览） |
| `api/` 6 个 | `client.ts` 是 IPC 门面；`ai.ts` 脑图判定链路；`planning.ts` + `planningKeys.ts` 面板写盘（**按 key 增量提交**，见 §8） |
| `mindmap/` 9 个 | 脑图导入、节点文本、主题、simple-mind-map 类型声明 |
| `theme.ts` | **10 套主题的唯一真源**：id/名称/明暗/四槽 swatch/网格兜底色/纸面装饰种类 + 旧 id 迁移 |
| `styles.css` | 约 7,900 行：`@theme` 变量表（`:root` + 10 个 `[data-theme=...]` 块）+ 全部组件样式 |

---

## 4. 四道闸（发版前必须全绿）

| 闸 | 命令 | 当前值 |
| --- | --- | --- |
| Rust 单测 | `cd src-tauri; cargo test --quiet` | **154 passed / 0 failed / 1 ignored**（`store.rs` 里那条显式 ignore 由进程退出测试跑；1.8.3 加 5 条，1.8.4 加 1 条预算夹取用例） |
| 前端回归 | `node tests/run.mjs` | **35 + 10 assertions passed**（静态不变量 / 脑图判定链路 / planning 增量提交 / 关窗握手） |
| 类型 | `node node_modules/typescript/bin/tsc --noEmit` | 0 错误 |
| 主题一致性 | `node tests/check-theme-consistency.mjs` | 10 套 × 4 槽 + 10 条网格兜底 + 装饰 5 套，逐条相等 |

> **纪律**：写进 CHANGELOG 的测试数必须是 `cargo` 输出的原样一行，不手写、不推算（CHANGELOG 436 行有先例）。

### 4.1 真机 QA 脚本（不进门禁，按需跑）

**先看 `tests/README.md`**（1.8.2 新增的注册表）：哪些是回归、哪些是历史一次性、哪些会真的弹窗占桌面，都按前缀列了表。
`tests/` 下 138 个非点号文件（122 个 `.mjs` + 9 个 `.py` + 3 个 `.ts` + 1 个 `.sh` + 1 个 `.ps1` + 1 个 `.html` + 本 README），多数是「起真实 exe + CDP 驱动」的端到端验证，**会真的开窗口、占鼠标**。
公共库是 `tests/qa-160-lib.mjs`（`launchApp` / `mainConn` / `openSettings` / `pickTheme` / `seedProject` 等）。
另有 `node --test tests/*.test.mjs`（184 个用例，纯逻辑，不起窗口）——四道闸之外的一条，改数据层/解析层时值得跑。

- **本轮相关**：`qa-themes-170.mjs`（10 套逐套切换 + 双入口同步 + 持久化 + 旧 id 迁移）、`qa-color-picker.mjs`（取色器不越界）、`qa-resize-frame-181.mjs`（缩放热区）、`verify-resize-frame.ps1`（真机鼠标拖边缘）
- **历史一次性**：`diag-*` / `probe-*` 多数是当时的定位脚本，别当回归用（见 §7 P2）
- 跑法：`node tests/qa-themes-170.mjs (Resolve-Path 'src-tauri\target\release\TaleWeaver.exe').Path`——**显式传 exe 路径**，默认值还指向 1.6.0 的绿色包

---

## 5. 1.8.1 已做完的（9 个提交，已随 v1.8.1 发布）

| 提交 | 内容 |
| --- | --- |
| `bd0cb20` | 窗口缩放热区自绘 2px → 6px（`ResizeFrame`）+ 补 `start-resize-dragging` 权限 |
| `4ee018d` | 暖笺下线 → 紫藤（冷紫纸），装饰降至 5 套，旧 id 迁移 |
| `26bf3a4` | 终端改赛博朋克霓虹绿；极夜下线 → 护眼（浅 6 深 4） |
| `cd74a8d` | 取色器改应用内自绘（原生 `input[type=color]` 小窗飞窗口问题） |
| `669bb0b` | 四套深色主题重做：VS Code / 极光双色 / 月光银蓝 / 真 CRT |
| `7083190` | 纸面装饰加两套：青瓷冰裂（无缝 SVG 瓦片）+ 石墨网格点 |
| `673e602` | 纸面装饰层：宣纸帘纹 / 暖笺横线 / 终端扫描线 / 烛夜暖光 |
| `9ab15cb` | 主题重排：5 浅 5 深，每套一个气质 |
| `8b3acd8` + `ae4104c` | 十套配色公式化重排（后被 `9ab15cb` 取代）+ 对照截图入库 |

另有一批更早的功能修复（1.8.0 已发）：建作品半成品目录、带空格路径定位、`settings.json` 写坏丢库位置、
Alt+F4 带走草稿、UTF-16 脑图乱码、PDF 换行被吞、txt 导入卷变空章、docx 控制字符打不开、脑图判定不发请求。

### 5.1 1.8.2 做了什么（一次提交，已发布）

| 改动 | 落在哪 |
| --- | --- |
| 跨窗「去设置」真的能开设置了 | `App.tsx`（`listen("tw:open-settings")` + 请求序号）→ `Bookshelf` / `Writer` 消费；`SettingsModal` 导出 `SettingsTab` |
| 面板独立窗 / 脑图窗也能拖边缘缩放 | `PanelWindow.tsx` / `MindMapWindow.tsx` 各挂一个 `{!maximized && <ResizeFrame />}` |
| `tests/README.md` 注册表 | 四道闸、会占桌面的前缀清单、双隔离铁律、目录与命名约定 |
| 清掉 7 个点号临时脚本 | 保留 `.automark-entry.mjs` / `.scriptcard-entry.mjs`（单测入口桩，删了必挂） |

**没有主题 / 配色 / 装饰层改动，没有依赖升级**——1.8.2 就是收 1.8.1 的尾巴。

### 5.2 1.8.3 做了什么（已随 v1.8.3 发布）

主题只有一个：**AI 助手的上下文**。旧实现是前端 `useMemo` 平铺全书角色（只读 `bio`）+ 顶层设定 + 正文 `slice(0,3000)`；现在是后端按本章命中的上下文包。

| 改动 | 落在哪 |
| --- | --- |
| 新增写前上下文包（命中判定 / 祖先链 / 预算装箱） | `src-tauri/src/ai_context.rs`（598 行 + 5 条单测） |
| 新路由 `POST /projects/{id}/documents/{doc}/ai-context` | `service.rs`（返回 `{text, stats, blocks}`） |
| 正文口径只留一份 | `store.rs`：`paragraphs` 改 `pub(crate)`，`ai_context::doc_text` 复用它 |
| 前端只递最新稿 + 防抖 600ms | `Writer.tsx`（删 `useMemo` → `useEffect`）、`client.ts`（新增 `aiContext`） |
| 挂载改「叠加」不再顶掉底座 | `AiPanel.tsx`：`buildContext()` 先 context 再 mounted |
| 面板显示命中概况 | `AiPanel.tsx` 一行 `上下文 2/5 角色 · 6/11 设定 · 1116 字`（复用 `mibi-hint`，没加 CSS） |
| 独立面板窗有当前章时也走上下文包 | `PanelWindow.tsx`（没有当前章才退回全书正文） |

**没改 `ai.rs`**：它是纯管道，上下文是 AiPanel 拼进 system 的。「谁调 `chat()` 都带上下文」需要把注入挪进 `ai.rs`，属下一步（见 §7 P2 第 12 条）。

踩坑记一笔：`json!({ (expr): value })` 这种「表达式当 key」的写法在本项目里写进去的 key 读不回来（测试就死在这），要用 `serde_json::Map` 显式插。

### 5.3 1.8.4 做了什么（代码已到 1.8.4，安装包尚未打）

| 改动 | 落在哪 | 提交 |
| --- | --- | --- |
| 对话改流式：SSE 逐 `data:` 行解析 → `StreamEvent::{Delta, Done, Failed}` 事件 | `ai.rs::chat_stream` + `client.ts::aiChatStream`（`listen` 接事件、`aiChatCancel` 停止） | `7e59c50` |
| 会话按书落库（`ai_chats` 表，最近 30 条），不再用 localStorage | `store.rs` + `service.rs` + `AiPanel.tsx` | `5dc99c9` |
| 四个预设问题：点一下填进输入框（不直接发） | `AiPanel.tsx` 的 `PRESETS` | `bc4c7a8` |
| 资料合并撞 id 时换新 id、不覆盖用户条目 | `api/planning.ts` + `tests/planning-merge-184.test.mjs` | `bc4c7a8` |
| 写前上下文预算可在设置里调（2000–120000，null=默认 8000） | `AiConfig.context_budget` + `Options::from_budget` + 设置页「AI 接入」输入框 | `8fc2843` / `718f3aa` |
| **修 `details()` 排序不带卷序**（撞号后由随机 uuid 兜底 → 目录乱序、AI 上一章认错） | `store.rs::details()`：`coalesce(g.sort_order, MAX), d.sort_order, d.id` | `8fc2843` |

**1.8.4 里没做的**：面板窗口「选中正文 → 添加到对话」（跨窗选区投递要动编辑器选区事件 + 面板队列，留 1.8.5，见 §7 P2 第 15 条）。

那个排序 bug 值得记一笔：**是测试自己抖出来的**。`ai_context_route_assembles_hits_from_the_project` 连跑 5 次 3 次失败，插 probe 打印文档顺序才看清——`sort_order` 是卷内计数，不同卷撞号后靠随机 id 定序，于是 prev 有时落在空的「第一卷-第一章」上。修完连跑 5 次全绿。以后遇到「偶发」的用例，先怀疑 order by 有没有兜底键。

### 5.4 1.8.5 做了什么

| 改动 | 落在哪 | 提交 |
| --- | --- | --- |
| 正文右键「发给 AI 助手」：选中文本作为引用块填进输入框（≤2000 字），光标停在后面，不自动发送 | `EditorMenu.tsx` + `sync.ts` 的 `t:ask-ai` 广播 + `AiPanel.tsx` 监听 | `d7e1887` |
| 上下文摘要行可点开：逐块列字数 + 命中的角色名 / 设定路径 | `ai_context::Block.items` + `/ai-context` 路由 + `AiPanel.tsx` 的 `.mibi-ctx*` | `fef81c5` |
| 会话能改名、能搜（标题 + 消息正文） | `store::rename_ai_chat` + `PATCH /ai-chats/{chat}` + `AiPanel.tsx` 历史面板 | `1b7bc45` |
| 预设跟着章节位置换（首章 / 中间 / 末章） | `AiPanel.tsx` 的 `PHASE_PRESETS` + `chapterPhase` | `1b7bc45` |
| `tests/artifacts/` 不再入 git、CHANGELOG 按版本拆开 | `.gitignore` + `tests/README.md` + `CHANGELOG/<版本>.md`（22 个） | `2f8aca5` |

**1.8.5 里没做的**：把 `timeoutMs` 统一收口（一致性检查、命名助手、资料提取这几条长文本请求仍是不设超时或写死）。这件事跟 1.9 那批契约改动一起做更省事——要么给 `chat()` 加统一超时参数，要么在流式已经全覆盖之后直接弃用阻塞式调用。


---

## 6. 数据与协议要点（改之前先看这些）

- **AI 上下文包（1.8.3）**：唯一入口 `ai_context::for_document(project, document, live_text, opts)`；前端**不要**再自己拼角色/设定/正文，只把编辑器里没落盘的最新稿递过去（`POST …/ai-context` 的 `text`）。
  命中判定只在「本章正文 + 本章章纲」里做；角色带别名（`mention_names` 那条路），设定命中补祖先链（`雾港 › 灯塔区 › 塔基水道`）；预算默认 8000 字，装不下的块进 `stats.droppedBlocks`。
  上一章结尾的语义是**最多 3 段、≤800 字**（`tail_paragraphs`）——不是「取末尾 800 字」，否则短章等于整章重读。
- **作品数据**：`%USERPROFILE%\Documents\TaleWeaver\library.db`（SQLite）。作品正文、版本快照、面板内容都在里面；`.trash` 是删除暂存。
- **AI 配置**：同在 `Documents\TaleWeaver\ai.json`（**不在** Tauri 的 `config_dir`，`service.rs:74` 传的是库目录）。里面有明文 Key。
  当前这台机器上还留着 `ai.json.bak`（我做 BOM 事故修复时的备份）——**是残留，可以删**。
- **关窗握手**：`WindowEvent::CloseRequested` → `prevent_close()` → `emit("tw:before-quit")` → 前端落盘 → `invoke("quit_after_flush")`。
  `run.mjs` 有 6 条静态断言盯着这条链（少一环就会丢防抖里的草稿）。
- **面板写盘**：`planningKeys.ts` 只提交真变过的 key，避免「改角色盖掉别处刚写的大纲」。
- **脑图判定**：`api/ai.ts` 逐支路发请求（并发 2），`stopRef.current.stop` **必须 true/false 成对**（StrictMode 会跑「挂载→清理→再挂载」，只置 true 会让判定永久卡「已中断」，1.8.0 现场事故就是这么来的，`run.mjs` 有静态闸）。

---

## 7. 未完成清单

### P0 — 发版前必须做（已清空）

- **v1.8.1** 的三件事已完成：三处版本号 → CHANGELOG「未发布」段收敛成终稿 → Setup / portable / zip 三产物 + release note。
- **v1.8.2** 的三件事已完成：版本号 → 新增 `## 1.8.2` 段 → 三产物 + release note（剔除了标「维护者信息」的段落）。
- **v1.8.3** 的三件事已完成：三处版本号 → `## 1.8.3` 段 → 三产物 + `RELEASE-NOTES-1.8.3.md`（剔除了标「维护者信息」那段）；1.8.2 的产物已挪进 `..\taleweaver-release-archive\`，`release/` 下只留最新一版。
- **v1.8.4** 的产物已打齐：Setup / portable / zip + `RELEASE-NOTES-1.8.4.md`，1.8.3 的产物在 `..\taleweaver-release-archive\`。exe 冒烟过（页脚 `v1.8.4`，设置 → AI 接入 有预算输入框）。
- **v1.8.5** 的四条 A 组 + 三条维护者向已完成，产物打齐（Setup / portable / zip + `RELEASE-NOTES-1.8.5.md`），1.8.4 及更早的产物在 `..\taleweaver-release-archive\`。四道闸全绿（`cargo test` 154 passed / 1 ignored）。
- **原 1.9.0 的范围已经拆掉了**：S1/S2 随 1.8.5 内发完（提交 `fc50349` + `13fb3c1`），S1 五处长文本请求补 `timeoutMs`、S2 新增 `POST /projects/{id}/documents/{doc}/ai-chat`（加法，旧 `/ai/chat` 未动）、S3 复核后**改判不做**（`judged` 只是 `source==="ai"` 的别名，删旁路会丢「回落过 vs 必须手填」）。
- **1.8.5 的实机冒烟已补齐**（用 WebView2 远程调试驱动，见下）；`PLAN-1.8.7.md` 的 S0 待办可以划掉。
- **记住这条验证通道**：`$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9222'` 启动 exe，然后用 `node cdp.mjs "<js>"` 连 `http://127.0.0.1:9222/json` 的 page target 执行任意 JS（`Runtime.evaluate`）。比像素点击可靠得多——窗口右栏在截图里常被判成"没渲染"，实际 `document.querySelector('.icon-rail').getBoundingClientRect()` 一直在右边 64px 处。
- 下一个版本照 §2.3 的顺序走。**前提永远是四道闸先绿**，CHANGELOG 里的测试数粘贴 cargo/node 原样行，不推算。
- **1.8.7 已发布**：`source`/`touched` 漂移已收口 —— 走 `stampNode` / `stampJudged`（`src/mindmap/convert/model.ts`）一个闸门，五处手写赋值全部改道，`tests/stampNode.e2e.ts` 锁住四条语义。`PLAN-1.8.7.md` 的事项已全部落地，下一版范围待定。

### P1 — 明确接受「本版不修」的已知限制（原四条，第 6 条已在 1.8.2 修掉）

4. **`MapNode` 的「是否已判定」——2026-12-11 复核后改判：已有三态，不用加 `judged`**。
   `source="ai"` = AI 判成功；`source="rule" + fellBack` = 回落规则（能用但靠猜）；`source="rule" + needsManual` = 必须用户指定；
   预览行分别有 `AI` / `本分支已回落规则` / `AI 未判出，请手动指定` 角标（`MindMapConvertDialog.tsx:869-879`）。
   加 `judged` 只是给 `source` 做别名，删旁路反而会把后两种状态压成一种、让确认页数不到 `needsManual`。
   **真正缺口**：`touched` 与 `source` 会漂（手改后 `source` 仍是 `ai`，`AI` 角标替用户改过的节点背书），属 1.9.1，先写测试复现再动。
5. **`saveMindMaps` 对整数组键的覆盖风险**。两个脑图窗同时开着、且一方恰在另一方落盘的毫秒窗口内新建脑图 → 覆盖。
   根治要改 `planning.ts` 的合并逻辑做按 id 合并，但那是核心写盘路径，收益 < 风险。
6. ~~**`tw:open-settings` 在主窗没有监听者**~~ → **已在 1.8.2 修掉**：主窗 `listen` 该事件并带请求序号，
   只交给当前可见的容器开设置（`SettingsModal` 的 `initialTab` 落到「AI 接入」）。见 CHANGELOG 1.8.2 第一段。
7. **老图（1.8.0 之前）无法恢复超长原文**。20 字截断是沿用蓝本的旧约束，`_fullText` 只在 1.8.0 之后才写盘。
   数据从来没存在过 → **没有迁移可做**，写迁移脚本只会白跑。

### P2 — 技术债（不影响功能，但会拖慢后来人）

8. ~~**缩放热区只覆盖主窗**~~ → **已在 1.8.2 补上**：`PanelWindow.tsx` / `MindMapWindow.tsx` 各挂一个 `{!maximized && <ResizeFrame />}`（同主窗，最大化时不渲染）。
9. ~~**`tests/` 缺注册表**~~ → **已在 1.8.2 补**：`tests/README.md`（前缀分类表 + 会占桌面的清单 + 双隔离铁律 + 目录与命名约定）。
10. ~~**仓库体积**：`tests/artifacts` 已入库 296 个文件 / **19.6 MB**（`ae4104c` 有意入库做证据）。~~ → **已在 1.8.5 处理**：`tests/artifacts/` 整目录从索引移除并写进 `.gitignore`；**磁盘文件一个没删**（304 个 / 19.6 MB 还在本地），旧提交里的 blob 也不重写历史。理由：这些截图只在当时有价值，事后没人翻，却跟着每次 clone 下发。以后 QA 产物默认不入库，复现就跑对应脚本重新生成。
11. ~~**CHANGELOG 98 KB 单文件**，历史里留有被取代的中间稿（如「上一版：九套按本项目设计语言统一（公式版，已被取代）」）。~~ → **已在 1.8.5 拆分**：`CHANGELOG.md` 只保留最近两版 + 一张版本索引表，1.8.3 及更早整段逐字搬到 `CHANGELOG/<版本>.md`（22 个文件）。那些「已被取代」的中间稿原样留着——它们记的是当时的判断过程。
12. ~~**`tests/` 下还躺着一批点号开头的临时脚本**~~ → **已在 1.8.2 清掉 7 个**。
    保留 `.automark-entry.mjs` 和 `.scriptcard-entry.mjs`：这两个是单测的打包入口桩（`automark.test.mjs:35` / `scriptcard.test.mjs:26` 引用），删了单测必挂。
    以后一次性脚本用 `diag-` / `probe-` 前缀，别用点号（点号文件在资源管理器里默认隐藏，也不进 glob）。
15. **上下文注入还停在「前端递 system」这一层**（1.8.3 遗留）。`ai.rs::chat()` 仍是纯管道，`ai_context` 只被 `Writer` / `PanelWindow` 主动调用；
    这意味着一日后端自己发起的请求（批量、定时、其他窗）不会自动带上下文。根治是把 `for_document` 的调用收进 `ai.rs`，但那要先给 `chat()` 加「作品 + 章节」参数，属契约变更。
16. ~~**上下文包没有「用户可调」的口子**~~ → **已在 1.8.4 补**：`ai.json` 的 `contextBudget`（设置页「AI 接入」模型列表下方一个数字框，留空回默认 8000，后端夹到 2000–120000）。
    角色上限 8 / 设定上限 10 仍写死在 `Options::default()`——这两个没给口子是有意的：它们是「一份上下文里塞几个人物」的密度参数，用户很难判断调大到底变好还是变贵。
17. **`ai_context` 没有做 token 级记账**：按字符数装箱，中英混排时与模型的真实 token 有偏差（当前量级 <5%，还没到需要精算的时候）。

### P3 — 产品向（用户提过、还没做）

13. **主题装饰还有两个候选**：溟夜「星点」（2px 点阵，随滚动像星图）、瓷白「釉光」（极浅径向高光）。
    极光带已随极夜一起下线，别再复活。
14. **取色器只接在设置页**（`ColorField`）。正文高亮的颜色选择器还是老路径，可以统一到同一套自绘弹层。

---

## 8. 别随手改的决定（改之前先读 CHANGELOG 对应段落）

| 决定 | 原因 |
| --- | --- |
| 窗口 `decorations:false` + **`shadow:false`** + `transparent:true` | `shadow:true` 时 Windows 只允许上边缘缩放，四边缩放会废（用户 2026-12-09 拍板） |
| `webview_fit.rs` 按物理像素贴合、描边 `inset: 0 1px 1px 0` | WebView2 渲染子窗比窗口宽高各多 1px（「物理→逻辑→物理」取整），不贴合会露 1px 白边 |
| 主题变量全是**手调 hex**，不做色相/明度算法缩放 | `theme.ts` 文件头写了纪律：算法缩放会把「紫藤」调成「瓷白」 |
| 主题只改配色，不改正文排版参数 | 换肤不该动用户的字号/行高/栏宽 |
| 所有 docx 文本走 `write_text()`、PDF 折行走 `wrap_paragraph()` | 粘贴自 Word/PDF 的 `U+000B` 等控制字符会让 docx「文件已损坏」、PDF 出方块 |
| planning 面板按 key 增量提交 | 整对象提交会在多窗口并发时互相盖掉 |
| AI 配置只有 `persist()` 一个写入口 | 之前设置页吞错「点了没反应」，`ai.rs:107` 那条环境变量分支曾绕过统一原语 |
| AI 上下文由 Rust 组装（`ai_context::for_document`），前端只递最新稿 | 前端拿不到设定父链、角色别名、上一章顺序这些东西，自己拼必然漏（1.8.3 之前就是「只读 bio + 只取顶层 + 3000 字截断」）；命中判定和预算记账必须贴着数据做 |

---

## 9. 这台机器上踩过的坑（照抄结论就行）

1. **PowerShell 读写中文源码会乱码**。`Get-Content` / `Set-Content` 对 UTF-8 无 BOM 的中文文件会变成 `閫夋嫨`。
   一律用编辑器 / 写文件工具，或 Node 脚本读写（`readFileSync(p,'utf8')`）。
2. **`node -e "…"` 在 pwsh 里会被引号吃掉**，报 `SyntaxError: Invalid or unexpected token`。写成 `tests/.xxx.mjs` 再跑。
3. **`.ps1` 里别写中文注释**：那台机器的 PowerShell 5.1 按 GBK 读脚本，中文会把后面的换行一起吃掉，脚本直接语法错。
4. **`Copy-Item` 覆盖 exe 会保留旧 mtime** → cargo 认为没变、跳过重链，跑出来还是旧逻辑（排查半小时才发现）。
5. **编译前杀 `TaleWeaver` 进程**，否则 `os error 5`。
6. **QA 脚本会起真实实例**：`launchApp` 已用独立 profile，但同一时间别开两个；跑完记得 `inst.app.kill()`。
7. **CDP 截图脚本不会自己退出**：`conn` 的 WebSocket 还开着，node 事件循环不空。结尾显式 `process.exit(0)`。
8. **`cargo test --quiet *> $log`** 这种写法里 `$LASTEXITCODE` 才是真退出码；管道到 `Select-Object -Last` 会吞掉。
9. **`ai.json` 曾被 `Set-Content` 写成 UTF-8 BOM**，`serde_json` 解析失败 → 整份配置被判损坏。现在 `ai.rs` 已能剥 BOM，但别再用 pwsh 写它。
10. **`cargo test 2>&1 | Select-String …` 之后的 `$LASTEXITCODE` 会假报 1**（管道吞掉），要判红绿就单独一次 `cargo test` 再取 `$LASTEXITCODE`。
11. **`Select-String -Pattern ([regex]::Escape($x)) -SimpleMatch` 会假报「0 引用」**：`-SimpleMatch` 把反斜杠当字面量，两个参数叠用就再也匹配不上。查引用改用 `Get-ChildItem -Recurse | Select-String -SimpleMatch '<原样串>'`，别套 Escape。
12. **点号开头的文件在 glob 里经常不出现**：`tests/*.mjs` 匹配不到 `.foo.mjs`，清理临时脚本时别以为「没被引用」——先看 `tests/*.test.mjs` 里有没有动态 import（`.automark-entry.mjs` 就是这么被留住的）。

---

## 10. 接手第一天的建议顺序

1. 跑一遍 §4 四道闸，确认在这台机器上是绿的（约 2 分钟）。
2. `cargo build --release` 起一次，手动点：换主题（10 套）、拖窗口边缘、开脑图窗、导出 docx 打开看有没有损坏。
3. 读 `CHANGELOG.md` 最近 300 行——**这个仓库的设计理由全写在 CHANGELOG 里**，比任何注释都全。
4. §7 的 P0 已经清空；要发下一个版本就照 §2.3 走（版本号三处 → CHANGELOG 新段 → tauri build → 三产物 → 归档）。
5. 想继续改进的话，P1 剩三条，按风险从低到高：`MapNode.judged`（中，要改契约，记 1.9）→ `saveMindMaps` 按 id 合并（高，核心写盘路径）；`_fullText` 那条不用碰（数据从来没存在过，没有迁移可做）。
