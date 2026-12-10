# tests/ 导航

这个目录不是标准的测试树（仓库里没有 vitest / jest，也没打算装）。里面混着三样东西：

1. **门禁脚本** —— 每次改代码、每次发版都要跑绿的那四道闸；
2. **一次性验证脚本** —— 某个版本特定问题（拖拽、缝隙、滚动条、黑白配色…）留下的取证工具，能重跑，但没人保证它现在还绿；
3. **公共库** —— 上面两类脚本共用的起窗口 / 断言 / 截图基础设施。

动手之前先看这一页，别把「一次性诊断」当门禁，也别把「门禁」当可以改的临时脚本。

---

## 1. 发版前必跑的四道闸

命令里的 `& $node` 指 Node 全路径（PATH 里没有 node / npm，见 HANDOVER §2.1）。
四条都不启窗口、不碰桌面，纯算。

| # | 命令 | 跑什么 | 期望 |
|---|---|---|---|
| 1 | `cd src-tauri; cargo test --quiet` | Rust 单测（store / 落盘 / 迁移 / 关窗握手） | `137 passed; 0 failed; 1 ignored` |
| 2 | `& $node tests\run.mjs` | 静态不变量 + 两个 e2e 行为 spec（见下） | `all front-end checks passed` |
| 3 | `& $node node_modules\typescript\bin\tsc --noEmit` | 类型 | 0 错误 |
| 4 | `& $node tests\check-theme-consistency.mjs` | 十套主题的槽位 / 网格兜底 / 装饰齐全性 | 逐条相等 |

`run.mjs` 内部两步（改它之前先读文件头的注释，写得很细）：

- **静态不变量**：按源码正则钉住几条不能退化的接线——`stopRef.current.stop` 置 true 必须有复位、
  剧本四类的 `blocked` 相、`SettingsModal` 不许 `.catch(() => {})` 吞掉 AI 配置写入错误、
  关窗落盘握手（`prevent_close` → `emit(tw:before-quit)` → `quit_after_flush`）两端都在。
- **行为 spec**：`convertJudge.e2e.ts`（脑图判定链路）与 `planningKeys.e2e.ts`（planning 增量提交），
  各自用 esbuild 打成 ESM 后 import 运行，`stubClient.ts` 只在需要时顶掉 `src/api/client`。

第 4 条上的 184 个纯函数单测不在四道闸里，但改数据层时强烈建议顺手跑：

```powershell
& $node --test tests\*.test.mjs   # 184 tests / 0 fail
```

它们覆盖 automark（自动高亮）、scriptcard、roster、diff-inline、errors、outline-stable、
convert-apply、convert-judge、mindmap-import。

---

## 2. 点号开头的两个文件：**测试入口桩，不是临时脚本，别删**

| 文件 | 作用 |
|---|---|
| `.automark-entry.mjs` | 把 `src/automark` 与它同源的 `writingSettings` 一起导出。`automark.ts` 自己不再导出设置模块，直接 import 会拿到**另一份模块实例**，单测里改的设置产品侧读不到。 |
| `.scriptcard-entry.mjs` | `src/scriptcard` 的打包入口（该模块不依赖 DOM / localStorage，可直接打成 node 可跑的 ESM）。 |

引用方：`automark.test.mjs:35`、`scriptcard.test.mjs:26`。删掉会让单测在 esbuild 阶段直接报找不到入口。

---

## 3. 会起真窗口的脚本（占桌面、要 build 产物）

**跑的时候桌面上会真的弹出 TaleWeaver 窗口**，别在录屏 / 演示 / 远程会议时跑。
它们都需要一个已经 build 出来的 exe：`src-tauri\target\release\TaleWeaver.exe`
（或 `release\portable-<版本>\TaleWeaver.exe`）。

| 前缀 | 数量 | 是什么 |
|---|---|---|
| `qa-*` | 54 | 每版的验收脚本（`qa-172-scrollbar-independent.mjs`、`qa-180-mindmap.mjs`、`qa-themes-170.mjs`…），一条命令验一项用户可见行为 |
| `diag-*` | 39 | 现场问题的取证/诊断（tab 拖拽、接缝、滚动条、空白主页、缩放框…），结论多半已经进代码注释 |
| `probe-*` | 4 | 探针：把「IPC 抛错：Object」这类含糊报错变成可判读的原因 |
| `verify-*` | 7 | 交付物与数据语义核验（作品包内容、planning 合并、脑图提示语、变异体是否真的被杀死） |
| `shot-*` | 2 | 出对比样张（应用图标、标签接缝 A/B），本身不修改源码 |
| `desktop-smoke.mjs` | 1 | 桌面冒烟：引导 → 书架 → 写作窗全流程 |

**exe 路径请显式传**：`& $node tests\qa-themes-170.mjs (Resolve-Path 'src-tauri\target\release\TaleWeaver.exe').Path`。
很多脚本里写死的默认值还指向 1.6.0 / 1.7.x 的绿色包，不传参数就会拿旧 exe 跑出「假绿」。

**双隔离铁律**（HANDOVER §9.1）：脚本必须同时设 `TALEWEAVER_DATA_DIR`（临时作品库 + 配置）
与 `WEBVIEW2_USER_DATA_FOLDER`（临时 WebView2 profile），缺一个就会写进用户真实的库和配置。
`qa-160-lib.mjs` 的 `launchApp` 已经按这条实现，新脚本一律走它，别自己 `spawn`。

**批跑**：`bash tests/run-reg-batch.sh <批次名> <脚本> <脚本> …`，每脚本单独日志到 `tests/logs/`，
单条超时 300s 记 TIMEOUT 但不阻断整批。注意脚本里的 `EXE_ABS` 是硬编码的绝对路径，换机器要改。

---

## 4. 公共库（不要当脚本直接跑）

| 文件 | 作用 |
|---|---|
| `qa-160-lib.mjs` | 起 exe（双隔离）+ 连 CDP + `readyApp` / `until` / 断言 + 产物目录 |
| `win32-screen.mjs` | OS 层窗口取证：屏幕直抓（`CopyFromScreen`）。WebView 自己的截图看不到「渲染子窗比窗口客户区大 1px」这类缺边，会假绿 |
| `stubClient.ts` | 顶掉 `src/api/client`，只在 `run.mjs` 的 e2e spec 里用 |

---

## 5. 一次性工具（跑完就该躺在历史里）

| 文件 | 用途 | 什么时候跑 |
|---|---|---|
| `gen-crackle-tile.mjs` | 生成「青瓷冰裂纹」无缝 SVG data URI | 改瓦片尺寸 / 浓淡 / 裂纹密度时跑一次，输出**手工粘回** `styles.css` 的 `:root[data-theme="celadon"]` |
| `mutation-*.py` | 变异测试：逐个植入变异 → `cargo test --lib` 必须变红 → `try/finally` 恢复并校验 md5 | 改守卫逻辑后，想确认单测真的能抓住退化 |
| `audit-*.mjs` / `audit-*.py` | 静态审计：主题槽位全集、硬编码色残留、产物包内容真实性 | 主题大改 / 发版后抽查 |

---

## 6. 目录约定

| 路径 | 说明 |
|---|---|
| `.out/` | `run.mjs` 的 esbuild 产物，可随时删，下次跑自动重建 |
| `fixtures/` | 夹具（如 `mindmap-qa-independent`，脑图解析脚本的输入） |
| `artifacts/`、`logs/`、`s11-*` | QA 跑出来的截图 / 日志 / 中间产物，随时可删 |

**命名规矩**：新的验证脚本用 `qa-` / `diag-` / `probe-` 前缀，别用点号开头——
点号文件在 Windows 资源管理器里默认被藏起来，也不进 `tests/*.mjs` 这类 glob，
下一个接手的人根本不知道它存在。（1.8.2 已经把历史上那批 `.dbg-` / `.probe-` / `.shot-` /
`.verify-` 临时脚本清掉了，只剩上面 §2 那两个被引用的入口桩。）

版本号后缀（`-170` / `-180` / `-181`）表示这段取证属于哪个版本；它只是历史标记，
不代表脚本只能验那个版本——但默认 exe 路径常常是那个版本的，所以还是要显式传。

## artifacts/ 不进 git（1.8.5）

`tests/artifacts/` 是各处 QA 脚本跑的截图与 JSON 报告，304 个文件 / 19.6 MB。它们只在**当时**有价值（看那一版的像素），事后没人翻，却跟着每次 clone 一起下发。1.8.5 起从索引里移除并在 `.gitignore` 里忽略：**文件仍留在本地磁盘上**，谁要复现某次审计就跑对应脚本重新生成。
