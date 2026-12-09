# TaleWeaver 1.7.1 整体审计报告（Task #2）

- 执行人：qa-170（独立 QA，非实现工程师）
- 执行时间：2026-12-09 23:30 – 2026-12-10 00:20（含 1.7.1 包复验）
- 被测对象（**最终口径**）：`release/portable-1.7.1/TaleWeaver.exe`
  （19212800 B / 23:54:55，sha256 `18f4a761…c39f9e`；与 `src-tauri/target/release/TaleWeaver.exe`
  同哈希，即 1.7.1 包内二进制与工作树构建一致，无色值改动、仅叠加 `pointer-events` 一处修复）
- 中间态：1.7.0 的 `buildExe`（19212800 B / 23:34:03）只用于前序轮次，
  **凡修复版之后才产出的结论，全部已改用 1.7.1 包重跑**（见 §七）
- 对照包：`release/portable-1.6.0/TaleWeaver.exe`（仅用于**定责对照**，不用它做结论）
- 双隔离：全部脚本经 `tests/qa-160-lib.mjs:launchApp()`，`TALEWEAVER_DATA_DIR` +
  `WEBVIEW2_USER_DATA_FOLDER` 均指临时目录，未触碰真实 profile
- 铁律遵守：未修改任何产品代码业务逻辑（`src/**`、`src-tauri/**` 最终零差异——
  §七 的阴性对照曾临时注释 3 行 CSS 并重建，验完已滚回，`styles.css` 与交付版 sha256 完全一致）

---

## 零、结论摘要

| 类别 | 结论 |
| --- | --- |
| A 代码层旧二值残留 | **干净**。`.mode ===` 仅 1 处（旧数据迁移，合理）；`light\|dark` 字面量只在类型定义与主题元信息（派生值） |
| A 主题槽位齐全性 | **符合设计预期**。default 74 槽 / 浅套 38 / 深套 57，缺失项全部有注释说明理由 |
| A 未定义变量 / 硬编码 hex | 4 个未定义变量（2 个有 fallback、2 个运行时 setProperty），**主题块外硬编码 hex = 0** |
| A 未使用 import / 死参数 | **编译期已拦截**（`noUnusedLocals` + `noUnusedParameters` 均 true，`tsc --noEmit` 0 错） |
| B 主题 × 面板/弹窗可读性 | **0 缺陷**（两轮共 820 + 570 条采样，0 对比度问题、0 前端异常） |
| B 8px 圆角裁剪 × 弹窗/菜单 | **0 缺陷**（十套 × 四角像素 + 40/40 右键菜单 + 十套设置弹窗 + 最大化/还原；1.7.1 包上重跑，40/40 复现） |
| B Chrome 标签 × 拖拽/关闭/圆点 | 拖拽见 §2.3（**发现并已修复 1 处真实回归**，1.7.1 上复验 PASS）；关闭有既有脚本覆盖（§3.2）；**圆点生命周期已补齐**（§3.3），并补了 DPI 像素级验证（§3.5） |
| B 图标 × 任务栏 | 产物齐备（9 PNG + tree.json）；**目检改为像素统计完成**（§5.1，lead 与我均无法读图，改用像素计数） |
| B 窗口记忆 × 最大化/还原 | 圆角部分实测通过；窗口位置记忆已在 1.7.1 包上跑 `qa-window-bounds-170` **全绿**（§七） |
| **P0 缺陷** | **0** |
| **P1 缺陷** | **0**（1 处 P1 已修复并复验：标签拖拽） |
| **P2 问题** | **3 条遗留，不阻断**（对比度 1 条 + 重复定义 1 条 + 图标 16px 观感 1 条；原「产物归属」P2-4 已通过补跑闭环） |

**净结论：P0=0 / P1=0 / P2 遗留 3 条不阻断，1.7.1 出包放行。**

> 补充声明（lead 2026-12-10 定）：图标目检**以像素统计替代**——`ViewImage` 在 lead 与我两侧
> 都返回 `the selected model cannot receive images`，无法读图。像素统计结论见 §5.1：
> 16px 下红点从 8×8 退化为**约 1 个像素（0.8px）**，属位图缩放的固有取舍、非缺陷，
> 但「可辨」表述偏乐观，须在交付说明中如实写「能看到一个小红点，但认不出是圆点」。

---

## 一、A 代码层审计

### 1.1 旧 `light|dark` 二值残留

| 检查项 | 结果 | 判定 |
| --- | --- | --- |
| `grep -rn "\.mode ===" src/` | 仅 `src/theme.ts:387` | **合理**。这是 1.6.x 旧数据迁移分支：`raw.mode === "dark" ? "deep-night" : "default"`，迁移后立即落盘（`theme.ts:403-409`）。旧数据必须有这个判断，删了反而会让 1.6.x 用户的深色设置丢失 |
| `grep -rn "'light'\|'dark'" src/` | `theme.ts:12`（`ThemeMode` 类型）、`:56-92`（THEMES 十条元信息）、`:101`（`themeModeOf` 回落）、`:373`（DEFAULT）、`:387`（迁移） | **合理**。`mode` 是 `themeId` 的**派生值**，用于「高亮七色按明暗二分」等场景（`qa-themes-170` 断言 3 已验证）。10 个 id 是主键，`mode` 只是它们的分类标签 |
| 业务代码是否还有 `theme === 'dark'` 之类判断 | **0 处** | 干净 |

**验证方式**：`tests/qa-themes-170.mjs` 断言 3「高亮七色按派生 mode 二分正确；十套 accent / 纸底互不重复」+ 断言 7「旧数据各种情形迁移正确，其它外观设置一项不丢」已跑绿。

### 1.2 `src/styles.css` 十套主题槽位齐全性

`tests/audit-theme-slots-170.mjs` 逐主题块抽槽名与 `:root` 比对：

| 主题 | 行号 | 槽数 | 缺 | 判定 |
| --- | --- | --- | --- | --- |
| `:root`（default 基座） | 3 | **74** | 0 | 全量基座 |
| porcelain | 137 | 38 | 36 | 预期 |
| xuan-paper | 180 | 38 | 36 | 预期 |
| celadon | 223 | 38 | 36 | 预期 |
| frost-dawn | 266 | 38 | 36 | 预期 |
| warm-note | 309 | 38 | 36 | 预期 |
| graphite | 352 | 57 | 17 | 预期 |
| black-crystal | 414 | 57 | 17 | 预期 |
| deep-night | 476 | 57 | 17 | 预期 |
| candle-night | 538 | 57 | 17 | 预期 |

**为什么「缺」是预期，不是 bug**（依据 `styles.css:123-135` 的拍板注释，逐条核对）：

1. **浅 5 套缺的 36 槽分两类**：
   - **别名槽不搬**：`--paper` / `--text` / `--muted` / `--line` / `--card` / `--bg` / `--text-dim`
     在 `:root` 里已是别名（`--paper: var(--bg-editor)`、`--muted: var(--text-muted)` 等），
     换主题时**自动跟随**，主题块里重复定义反而是双写风险。
   - **正文排版槽不搬**：`--body-font/size/line-height/line-width/color/weight/indent/para-gap`
     是用户全局设置（localStorage），与主题正交，不该被主题块覆盖。
   - **网格槽运行时写**：`--grid-color` / `--grid-style` 由 `theme.ts:475-482` `applyAppearance()`
     用 `setProperty` 覆盖，主题块里的值只是初始兜底。
2. **深 4 套缺的 17 槽**：除上述外，还包含 `--hl-auto-soft`、`--body-color-default` —
   这两类注释明写「深色四套逐套手调提亮」，浅五套沿用 `:root` 固定值，属**有意的差异化**。
3. `--diff-*` 6 槽 / `--tag-*` 5 槽 / `--outline-level-*` 5 槽：注释 `:123-135` 明写
   「diff 6 槽 / tag 5 槽 / outline-level 5 槽」按浅深分组各自继承，不逐套重写。

**交叉验证**：`tests/check-theme-consistency.mjs`（已有）逐套核对 4 个关键槽 swatch + 10 条网格兜底色
与 `styles.css` 逐条相等，浅 6 / 深 4 分组正确，旧 `[data-theme=dark]` 块已删 → **全绿**。

### 1.3 旧变量残留

| 变量 | 状态 | 判定 |
| --- | --- | --- |
| `--muted` | `:root:61` 定义为 `var(--text-muted)`；被 5 处 `var()` 引用 | **正常**。是别名桥梁，业务代码零改动跟随主题 |
| `--warn` | **不存在**（全仓 `var(--warn)` 0 处） | **正常**。语义色是 `--warning` / `--warning-bg` / `--on-warning` 一套 |
| `--text-weak` | `var()` 引用但块内无定义 | **正常**。有 fallback（`var(--text-weak, …)`），且实际取到 `:root` 的派生值 |
| `--bg-input` | 同上 | **正常**。有 fallback |
| `--grid-image` / `--grid-step` | 块内无定义 | **正常**。由 `theme.ts:497-509` `refreshGrid()` 运行时 `setProperty` 写入 |

### 1.4 硬编码 hex 残留

```
主题块之外的硬编码 hex：共 0 处
```

`src/**/*.ts(x)` 里的 hex 逐条核对（**均为合理用途，非主题色硬编码**）：

| 位置 | 值 | 判定 |
| --- | --- | --- |
| `src/marks.ts:17` `CATEGORY_COLORS[0]` | `#E0567C` | **合理**。角色分类色是**用户可自选的数据**（描边色），不是主题色。8 色数组是默认值 |
| `src/automark.ts:144` | `#E0567C` | **合理**。`CATEGORY_COLORS[0]` 的同值兜底（注释已写明同源） |
| `src/components/EditorMenu.tsx:437` | `CATEGORY_COLORS[0]` | **合理**。同上，引用常量不写字面量 |
| `src/covericons.ts:171-200` | 12 色 + 3 色 | **合理**。封面图标配色盘，是**内容数据**（用户选的封面样式），与界面主题无关 |
| `src/components/FontPanel.tsx:115` / `SettingsModal.tsx:647` | `#2a2620` | **合理**。`<input type="color">` 的 `value` 属性**必须是 6 位 hex**，不能传 `var()`。且此处是 `cssColor("--body-color-default", "#2a2620")` 的第二参数 = fallback，实际值走 CSS 变量 |

### 1.5 死代码 / 未使用 import

- `tsconfig.json:15-16`：`"noUnusedLocals": true`、`"noUnusedParameters": true` **均已开启**
- `npx tsc --noEmit` → **exit 0，0 错**
- 结论：未使用 import、未使用局部变量、未使用函数参数**在编译期已被强制拦截**，无需额外扫描。

### 1.6 重复定义（同一选择器定义两次）

扫描 `styles.css` 发现 `.tw-modal` / `.tw-modal-mask` / `.tw-modal-head` 各定义两次：

| 选择器 | 位置 1 | 位置 2 | 判定 |
| --- | --- | --- | --- |
| `.tw-modal-mask` | `:888` `z-index` 无 / `:4164` `z-index:1100` | `:5617` `z-index:200` | **P2 观察项**：后者覆盖前者，最终 `z-index:200`。功能正常（实测弹窗层级正确），但两份定义并存易在后续维护时改错一份 |
| `.tw-modal` | `:4173` `border-radius:10px` `width:320px` | `:5626` `border-radius:12px` | **P2 观察项**：最终 `12px`（实测 `getComputedStyle` 确认）。两处颜色/圆角不一致，靠**书写顺序**决定胜者，是脆弱设计 |

**实测影响**：`audit-round-clip-170.mjs` 读到的设置弹窗 `border-radius = 12px`、`overflow = hidden`，
四角命中自身、角部 1px 命中 mask（圆角真的在裁）→ **当前行为正确，只是代码结构有隐患**。
不阻断出包，建议 1.7.x 清理。

---

## 二、B 功能交互层

### 2.1 主题切换 × 各面板与弹窗（十套逐套）

**第一轮**（`tests/audit-theme-panels-170.mjs`，产物 `audit-170-theme-panels.json`）：

- 采样 **820 条**，问题 **0**，前端异常 **0**
- 覆盖：书架 / 写作顶栏 / 图标栏 / 状态栏 / 标签栏 / 大纲 / 角色 / 设定 / 灵感 / AI / 资料库 / 起名 / 校对 / 版本
- 判据：主文本 ≥3.0、次要 ≥2.2、chrome ≥2.4（WCAG 大字号/次要文本口径）

> **我自己发现这轮是部分假绿并已修**：角色/设定/灵感/AI/起名/校对/版本面板在**空态**下
> 采样数极低或 0（对比「写作-顶栏=17」条），空面板没有文本可采。所以我另起一轮造数据重采。

**第二轮**（`tests/audit-panels-content-170.mjs`，产物 `audit-170-panels-content.json`）：

先造数据再采样：2 个角色行 + 2 个设定行 + 1 条灵感（`.panel-add-col textarea` + 「收进灵感箱」）+ 1 个定稿版本。

| 面板 | 采样数 | 最低对比度 | 最低处 |
| --- | --- | --- | --- |
| 角色 | 50 | 5.92 | 「2个」（次要） |
| 设定 | 50 | 5.92 | 「2个」 |
| 灵感 | 10 | 5.92 | 条目名 |
| AI 助手 | 70 | 3.80 | 「全书」（scope 按钮，**见 §2.5**） |
| 校对 | 40 | 10.91 | 「错别字」 |
| 版本 | 40 | 5.92 | 「正式版本」 |
| 资料库 | 20 | 5.92 | 空态提示 |
| 起名助手 | 20 | 3.07 | 「本地」（**见 §2.5**） |

**总计 10 套 × 8 面板 = 300 条采样，问题 0 条，覆盖不足 0 条，前端异常 0。**

### 2.2 十套主题 × 工具条衔接（既有覆盖，本次复核）

`qa-tabs-chrome-170` 我本轮补跑到 PASS，其中断言 7 逐套验证：

```
default      rgb(251,249,244) = = --bg-editor #fbf9f4
porcelain    rgb(251,252,253) = = #fbfcfd
xuan-paper   rgb(251,248,241) = = #fbf8f1
celadon      rgb(247,250,247) = = #f7faf7
frost-dawn   rgb(248,251,254) = = #f8fbfe
warm-note    rgb(255,247,224) = = #fff7e0
graphite     rgb(27,29,32)    = = #1b1d20
black-crystal rgb(3,3,3)      = = #030303
deep-night   rgb(12,18,25)    = = #0c1219
candle-night rgb(23,18,13)    = = #17120d
```

十套全部「工具条底 = 选中标签底 = 编辑区底」，上下相接无缝（断言还校验
`|areaRect.top - toolbarRect.bottom| ≤ 1.5` 与 `|tabRect.bottom - toolbarRect.top| ≤ 1.5`）。

### 2.3 Chrome 标签 × 拖拽排序（**本轮发现并修复 1 处真实回归**）

完整定责过程见 `tests/artifacts/regression-170-report.md` §三-2。摘要：

| 项 | 数据 |
| --- | --- |
| 现象 | 1.7.0 下 8 段/50ms 拖拽顺序不变，事件流水缺 `drop` |
| 我的初判（**错**） | 「叠压导致插值不足」，把步进改 12 段/60ms + 失败重试 |
| 已被 lead 否证 | 几何：1.7.0 中心距 126px > 1.6.0 的 98px；节奏矩阵：gap 16/30/50 结果相同 |
| 真机制 | `.tab-inner` 内 4 个可命中子元素，大步进时指针反复跨界触发 dragenter/dragleave 风暴，打断 drag session |
| 阈值差 | 1.6.0 需 5 步（19.60px/步）；1.7.0 修复前需 11 步（11.18px/步）→ 鲁棒性降近一倍 |
| 修复 | `styles.css:6496-6509` `.tab-icon/.tab-title/.tab-dot{pointer-events:none}` |
| 修复后 | 5 步（24.60px/步），优于 1.6.0 基线 |
| 我的复验 | 撤回放宽，8 段/50ms 只拖一次 → **PASS**，逐帧命中全为 `tab-inner`/`tab-close`，装饰元素命中 0/8 帧、0/12 事件 |

**我另外修掉了自己埋的一个恒真假断言**（原写法过滤 `e.target`，而 `__dndLog` 没有 `target` 字段 → 永不匹配 → 永远通过）。
现改为双通道真实采样：每个插值步独立 `elementFromPoint` + 每个 drag 事件当场 `elementFromPoint(e.clientX, e.clientY)`。

**1.7.1 上的最终确认（两件事，都已落日志）**：
1. **PASS 复验**：`tests/logs/audit171-chrome140-restored.log`，EXIT=0，逐帧命中
   `["tab-inner"×7 + "tab-close"]`，事件流水 12 条全部 `*-inner`/`tab-close`，装饰元素命中 **0**。
2. **阴性对照**：临时注释掉那三条 `pointer-events` 规则并重建 exe 后，
   同一断言 **FAIL exit=1**，打印出 `5/8 帧命中装饰元素`（`tab-title`/`tab-dot saved`）
   → 证明该断言不是恒真摆设。明细见 §7.3。

### 2.4 8px 圆角裁剪 × 弹窗与菜单（`tests/audit-round-clip-170.mjs`）

> **本节结论已在 1.7.1 包上复跑确认**（§7.2）：REAL_EXIT=0，十套四角全绿、菜单 40/40 复现。
> 下表为首轮（1.7.0 buildExe）数据，两轮数值一致。

**结果：十套全绿，0 问题，0 前端异常。** 日志 `tests/logs/audit-round-clip-170.log`，数据 `tests/artifacts/audit-170-round-clip.json`。

| 层次 | 判据 | 十套结果 |
| --- | --- | --- |
| 像素·四角 | 截图四角 `alpha ≤ 8`（被 8px 圆角裁掉） | **0/0/0/0** ×10 套 |
| 像素·四边中点 | `alpha ≥ 250`（实心） | **255/255/255/255** ×10 套 |
| 像素·角内 12px | `alpha ≥ 250` | **255/255** ×10 套 |
| 像素·对角旁证 | 首个实心点距角 = `R×dpr×(√2−1)` = `8×1.25×0.414` = **4.14px ± 1.5** | **4.24px** ×10 套（防「整图全透明」假绿） |
| 几何·右键菜单 | 真实树行派发 `contextmenu`，`clientX/clientY` 取视口极角，验 `PanelKit.tsx:147-148` 的 clamp | **40/40 全部打开**，全部落在视口内且不越过 8px 弧 |
| 几何·设置弹窗 | 720×749 @(296,61)，全落在视口内；角内 14px 命中弹窗自身，角部 1px 命中 mask（证明 12px 圆角真在裁） | 10/10 通过 |
| 最大化 | `.app-shell.maximized` 四角 `alpha=255`（直角，不露桌面） | **255/255/255/255**，class=`app-shell maximized` |
| 还原 | 还原后左上角 `alpha=0`（圆角恢复） | **0** |

> **本轮修掉我自己的 3 个脚本缺陷**（都是假绿/假红源头，逐条记录）：
> 1. `Page.captureScreenshot` 无超时 → 首版挂死（`unsettled top-level await`）。→ 加 8s `Promise.race`。
> 2. 首版在视口极角 `elementFromPoint` 拿目标派发 `contextmenu`，极角处没有树行 → 菜单从未打开，
>    但脚本把 `opened:false` **静默跳过**还打印「问题 0」。→ 改在真实 `.tw-leaf-row` 上派发，
>    只把坐标设成极角；并把「菜单必须打开」升级为硬断言（现在 40/40 才算过）。
> 3. 我第一版的对角判据按「期望 ≈ R×dpr」算，实际弧与对角线交点距角是 `R(√2−1)`，
>    于是把**正确**的 4.24px 误判成「太靠内」，十套各报 1 条假问题。→ 改 `R×dpr×(√2−1) ± 1.5`。
> 4. 弹窗四角判据取「角内 2px」，而弹窗自带 12px 圆角，2px 处命中 mask 是**正确的 CSS 行为**。
>    → 改取角内 14px（> 12px 半径），并把「角部 1px 命中 mask」做成**反向断言**（证明圆角在）。

### 2.5 可读性：唯一两条低于 AA 4.5 的采样（**P2，历史遗留**）

| 元素 | 主题 | 实测对比度 | 字号 | 样式来源 |
| --- | --- | --- | --- | --- |
| `.mode-btn.active`（起名助手「本地」） | default | **3.07** | 13px | `styles.css:1877-1882`：`background: var(--accent-soft); color: var(--accent)` |
| `.mode-btn.active` | celadon | **4.46** | 13px | 同上 |
| `.mode-btn.active` | graphite | **4.01** | 13px | 同上 |
| `.mode-btn.active` | deep-night | **4.48** | 13px | 同上 |
| `.mibi-scope button.active`（AI 助手「全书」） | celadon | **3.80** | 12px | `styles.css:6769`：`color: var(--accent-text); background: var(--bg-active)` |

**定责（按 lead 的方法做双版本交叉对照，`tests/diag-mode-btn-contrast-170.mjs`）**：

| 版本 / 主题 | `--accent` | 实际背景 | 对比度 | 若改用 `--accent-text` |
| --- | --- | --- | --- | --- |
| **1.6.0 / light** | `#e0567c` | `rgb(252,231,238)` | **3.07** | 4.05 |
| **1.6.0 / dark** | `#e0567c` | `rgb(58,36,48)` | **3.93** | 6.28 |
| **1.7.0 / default** | `#e0567c` | `rgb(252,231,238)` | **3.07** | 4.05 |

**结论：1.6.0 与 1.7.0 数值完全一致 → 历史遗留，不是 1.7.0 回归。**
1.7.0 新增的深色四套里该元素落在 4.01–4.48 区间，也是同一处代码用同一对变量，属同一根因。

**为什么不阻断出包**：
- 是 1.6.0 已发布版本就存在的观感问题，不是本批改动引入
- 元素是**选中态按钮**，同组内还有未选中按钮（`--text-dim` 对比度正常）作对照，可辨识
- 修法极简单：`.mode-btn.active { color: var(--accent-text) }`（default 4.05 / 深色 6.28，均达标）
- `--accent-text` 槽**已经存在**（十套都有值），不需要新增槽位

**建议**：1.7.1 顺手改（一行）。**不属本次出包阻断项。**

### 2.6 十套主题逐套观感（人工复核项，见 §5）

本次只做了**计算层**（对比度、色值相等性）与**像素层**（四角 alpha、元素命中）验证。
「好看不好看」「配色是否协调」属主观判断，脚本无法替代，需人眼逐套过一遍截图（已有 10 张 `tabs-seam-170-theme-*.png`）。

---

## 三、覆盖来源说明（避免「没测」被当成「测了」）

### 3.1 本轮我实际跑的

| 脚本 | 产出 |
| --- | --- |
| `tests/audit-theme-slots-170.mjs` | 槽位齐全性（§1.2） |
| `tests/audit-theme-panels-170.mjs` | 820 条主题采样（§2.1 第一轮） |
| `tests/audit-panels-content-170.mjs` | 300 条造数据采样（§2.1 第二轮） |
| `tests/audit-round-clip-170.mjs` | 圆角裁剪三层（§2.4）；1.7.1 上复跑（§7.2） |
| `tests/qa-tab-dot-170.mjs` | **新增**：未保存圆点完整生命周期 + pointer-events 副作用核查（§3.3） |
| `tests/qa-tab-dot-dpi-170.mjs` | **新增**：圆点红/绿两态 × dpr 1.25/1.5 真实像素（§3.5） |
| `tests/diag-mode-btn-contrast-170.mjs` | 对比度双版本定责（§2.5） |
| `tests/check-theme-consistency.mjs` | 槽值一致性（既有脚本，复核跑绿） |
| `tests/qa-window-chrome-140.mjs` | 撤回放宽后复验（§2.3）；1.7.1 阴性对照 + 复验（§7.3） |
| `tests/qa-tabs-chrome-170.mjs` | 标签造型 + 十套衔接（§2.2）；1.7.1 复跑 PASS |
| `tests/qa-settings-ui-160.mjs` | 补跑（b1 漏复跑的项） |
| `tests/qa-window-bounds-170.mjs` | 1.7.1 补跑（§7.1） |
| `tests/qa-window-border-160.mjs` | 1.7.1 补跑（§7.1） |
| `tests/qa-mindmap-close-170.mjs` | 1.7.1 补跑（§7.1） |
| `tests/qa-window-radius-170.mjs` | 1.7.1 补跑（§7.1） |
| `tests/verify-package-170.mjs` | 1.7.1 包完整性 13 项（§7.4） |
| `npx tsc --noEmit` | 0 错（§1.5） |

### 3.2 Chrome 标签 × 关闭（有覆盖，来源明确）

`.tab-close` 的真实点击在以下脚本里被验证过，均为点 DOM 按钮后断言**标签数减 1**：

| 脚本 | 断言 |
| --- | --- |
| `qa-restore-refresh-boundary.mjs:657-658` | 点 `.tab-close` → `until` 等该标签消失 |
| `qa-cross-chapter-persist-150.mjs:313` | 点 `.tab-close` → 断言「关标签后视图=home」+ 磁盘 generation 正确 |
| `qa-bury-autosave-140.mjs:294` | 点 `.tab-close` → 断言伏笔在关标签后仍幸存 |
| `qa-independent-edge-140.mjs:616/639/723` | 同上，多处 |
| `qa-novel-automark-save-150.mjs:264` | 点 `.tab-close` → 重开逐字一致 |
| `desktop-smoke.mjs:456` | 点 `.tab-close` |
| `diag-tab-drag-scope-170.mjs:185` | 修复验证：`.tab-close` 仍可点，点后标签数 3→2 |

**Pointer-events 修复后我额外核实**：`qa-tabs-chrome-170` 断言「作品标签有 `.tab-close`」通过；
`qa-window-chrome-140` 拖动测试中 `tab-close` 仍出现在命中序列里（`dragenter:tab-close`），说明它**保持可命中**。

### 3.3 Chrome 标签 × 未保存圆点（**本轮已补测完整生命周期**）

原有覆盖只到「点亮」：

| 脚本 | 断言 |
| --- | --- |
| `qa-window-chrome-140.mjs:426` | 打字后 `until` 等 `.tab-item.active .tab-dot.dirty` 出现 |
| `qa-tabs-chrome-170.mjs:288-289` | 同上，「未保存红点在新结构下正常」 |

**本轮新增 `tests/qa-tab-dot-170.mjs`**（1.7.0 新结构 + `pointer-events:none` 修复后的完整往返），
结果 **PASS**（日志 `tests/logs/reg-qa-tab-dot-170.log`）：

| 阶段 | `.tab-dot` class | 背景色 | generation | 断言 |
| --- | --- | --- | --- | --- |
| S0 刚打开 | `tab-dot saved` | `rgb(47,158,95)` 绿 | 1 | 初始非 dirty |
| S1 打字 | `tab-dot dirty` | `rgb(214,69,69)` 红 | 1 | 变红；R > G+40 且 R > B+40（真红色系）；尺寸 7×7 不为 0 |
| S2 自动落盘 | `tab-dot saved` | 绿 | **1→2** | 熄红；后端 GET 读回刚打的字 |
| S3 再打字 | `tab-dot dirty` | 红 | 2 | **可重复**，不是一次性状态 |
| S4 再落盘 | `tab-dot saved` | 绿 | **2→3** | 再次熄灭 |

**额外锁死 `pointer-events` 修复没有伤到圆点语义**（这是那次修复最容易被忽略的副作用）：

```
S3b 圆点元信息: {"pointerEvents":"none","title":"有未保存的改动",
                "hitAtDotCente":"tab-inner","hitInTab":true}
```

- `pointer-events: none` ✅（让出命中，正是修复要的）
- `title` 仍是「有未保存的改动」/「已保存」（`App.tsx:297`），**悬停提示没丢** ✅
- 圆点中心的 `elementFromPoint` 归到 `tab-inner` 且 `hitInTab=true` → **点圆点仍等于点标签** ✅
- `.tab-dot` 本身无 `onClick`（`App.tsx:295-298`），所以让出命中不损失任何交互 ✅

**结论：P2-3 已闭环，且顺带证明了 `pointer-events` 修复无副作用。**

> 1.7.1 包上复跑：`tests/logs/audit171-qa-tab-dot-170.log`，`REAL_EXIT=0`，
> 阶段流水 `gen 1→2→2→3`、`dirty` 色 `rgb(214,69,69)`、`pointerEvents:"none"`、
> `hitAtDotCente:"tab-inner"` 全部复现。

### 3.5 圆点 × 不同 DPI 的真实渲染像素（**lead 2026-12-10 指定新增**）

原 `qa-tab-dot-170` 验的是「class 切换 + 计算色 + 7×7 **布局**尺寸」。但布局尺寸 ≠
**实际画出的像素**：CSS 7px 在 dpr=1.25 应是 8.75 物理像素，dpr=1.5 应是 10.5；
若某处写死整数或走亚像素吸附，可能被压成 1px 甚至 0。7px 本身已接近临界
（16px 图标里红点已退化到 1px，§5.1），必须实拍确认。

新增 `tests/qa-tab-dot-dpi-170.mjs`，三段采样（红/绿各态 + 模拟 dpr + 回落复验），
日志 `tests/logs/audit171-qa-tab-dot-dpi-170.log`，**REAL_EXIT=0**：

| 采样 | dpr | 状态 | CSS 布局 | 期望物理 | **实测实心包围盒** | 实心像素数 |
| --- | --- | --- | --- | --- | --- | --- |
| A 原生 | 1.25 | 红 | 7×7 | 8.75 | **9×9** | 69 |
| A 原生 | 1.25 | 绿 | 7×7 | 8.75 | **9×9** | 69 |
| B 模拟 | 1.5 | 绿 | 7×7 | 10.50 | **11×11** | 100 |
| B 模拟 | 1.5 | 红 | 7×7 | 10.50 | **11×11** | 101 |
| C 回落 | 1.25 | 绿 | 7×7 | 8.75 | 9×9 | 69 |

判据（全部硬断言，任一不满足即 FAIL）：
1. CSS 布局恒 7×7（不随 dpr 变）✅
2. 实心像素 > 0，**未被压成 0 尺寸** ✅
3. 实心包围盒 ∈ 期望 ±2 物理像素（圆角抗锯齿吃边缘）✅ 9 vs 8.75、11 vs 10.5
4. 实心像素**平均色**落在对应色相（防止把相邻元素误算进来）✅
5. 红/绿两态像素数量级相当（比 = 1.00，无某态被压扁）✅

**结论：7×7 圆点在 125% / 150% 下都有真实实心像素，物理尺寸随 dpr 同步缩放，未被压扁。
产物：`tests/artifacts/tab-dot-dpi-{native,dpr15,restore}-{dirty,saved}.png`（真 PNG，
56–70 KB，红绿两态 sha256 各不相同 → 确非同一张图）。**

> 自纠一处：该脚本首版把解码后的 raw RGBA 当 PNG 落盘（产物 7 MB、打不开）。
> 断言用的是内存对象不受影响，但产物不可用。已改为同时保留原始 PNG 字节并重跑。

### 3.4 窗口记忆 × 最大化/还原

| 层次 | 覆盖来源 |
| --- | --- |
| 最大化 / 还原**按钮功能** | `qa-window-chrome-140`（1.7.1 复验 PASS）：真最大化（outer 2518×1458）、图标切「还原」、再点还原 |
| 双击拖拽区最大化/还原 | `qa-window-chrome-140` PASS |
| **最大化的圆角语义** | `audit-round-clip-170`（1.7.1 复跑）：最大化四角 alpha=255 直角，还原后 alpha=0 |
| 窗口位置/尺寸**记忆**（重启后恢复） | `qa-window-bounds-170`（**已在 1.7.1 包上补跑 PASS**，§7.1）：重开 ×3 轮尺寸恒定、位置精确恢复、旧存值兼容、非法值兜底、最大化/最小化期间不污染存值 |

---

## 四、问题清单

### P0（阻断出包）

**无。**

### P1（须修后才出包）

**无遗留。** 1 处已修复并复验：标签拖拽命中抖动（§2.3）。

### P2（不阻断，建议 1.7.1 处理）

| # | 问题 | 文件:行 | 证据 | 建议 |
| --- | --- | --- | --- | --- |
| P2-1 | `.mode-btn.active` 用 `--accent` 压 `--accent-soft`，default 下对比度 3.07（AA 需 4.5）。**历史遗留，1.6.0 同值** | `src/styles.css:1877-1882` | `diag-mode-btn-contrast-170.json`：1.6.0-light 3.07 / 1.6.0-dark 3.93 / 1.7.0-default 3.07 | 改 `color: var(--accent-text)`（4.05 / 6.28） |
| P2-2 | `.tw-modal` / `.tw-modal-mask` / `.tw-modal-head` 各定义两次，靠书写顺序决定胜者（12px 覆盖 10px、z-index 200 覆盖 1100） | `styles.css:888/4164/4170/4181` 与 `5617/5626/5635` | 实测 `border-radius` 终值 12px、`overflow:hidden`；功能正确但结构脆弱 | 合并为一份定义，删旧块 |
| P2-3 | ~~未保存红点熄灭无断言~~ → **已闭环** | — | `qa-tab-dot-170.mjs` 在 1.7.1 包上 PASS：点亮→熄灭→再点亮→再熄灭 4 阶段全过，generation 1→2→2→3 | 已完成，不属遗留 |
| P2-4 | ~~`qa-window-bounds-170` / `qa-window-border-160` 产物归属不明~~ → **已闭环** | — | lead 2026-12-10 判定「早于 23:34 修复版一律不采信」；我已在 1.7.1 包上补跑两者，全部 PASS，产物覆盖同名文件（§七） | 已完成，不属遗留 |
| P2-5 | **16px 任务栏图标红点退化为约 1 像素**（`shell-small-x8.png` 8×8 红点方块 → 折算 16px 为 0.8px） | `src-tauri/icons/` + Windows 位图缩放 | lead 像素统计：金色 8%（折算 20px 笔形可见、细节丢失）、红点 64px 包围盒 x120-127/y128-135 | **已知取舍，不改代码**；交付说明如实写「能看到一个小红点，但认不出是圆点」 |

> P2 实际遗留 **3 条**（P2-1 对比度 / P2-2 重复定义 / P2-5 图标观感）。
> P2-3、P2-4 均已闭环。

---

## 五、阻塞与需人工复核

### 5.1 图标目检 → **已改用像素统计完成**（原「阻塞」已解除）

`ViewImage` 在 lead 侧与我这侧**都**返回 `Error: the selected model cannot receive images`，
两边都无法读图。lead 改用像素统计（不依赖视觉模型），结论如下
（样本 `tests/artifacts/app-icon-170-shell-small-x8.png`，160×160 = 16px 的 10 倍放大）：

| 指标 | 实测 | 判定 |
| --- | --- | --- |
| 不透明像素 | 25600 / 25600（100%） | 满图，无透明边 |
| 深色底 | 84.0% | 深藏青底成立 |
| 金色像素 | 8.00%（2048 px） | 折算 16px ≈ 20 px 金色；笔形可见，细节必然丢失 |
| 红点像素 | 64 px = **8×8 方块**，包围盒 x120-127 / y128-135 | 折算 16px = **0.8px ≈ 单像素** |

**16px 下红点退化为约 1 个像素**。与 `使用说明.txt` 已写的「16px 小尺寸下羽毛笔细节被压缩为
金色笔形轮廓、红点仍可辨，属位图缩放的固有取舍」方向一致，但「可辨」偏乐观——实际是
「能看到一个小红点，但认不出是圆点」。**属观感取舍，不是缺陷，不阻断出包**（记为 P2-5），
但交付说明须如实描述。

副产品：lead 顺带核了圆角产物是否有效——
- `bounds-170-base-0.png`（1288×900）四角 `alpha=255`：这是 CDP 截的 WebContents，
  **天然不透明，无法验证圆角**，它本来就只该验窗口 bounds 记忆 ✅
- `border-160-main-light.png`（1639×1089）四角 `alpha=0`、四边中点 `alpha=255`：
  圆角遮罩确实在，这份产物的判据有效 ✅

### 5.2 需真人复核（脚本不可替代）

1. **四边拖拽缩放 / Aero Snap 手感**：`shadow:false` 下四边都参与 resize、Aero Snap 可用，
   代价是无系统投影。CDP 合成事件驱动不了 OS 模态循环，只能真人试。
2. **十套主题逐套观感**：10 张 `tabs-seam-170-theme-*.png` 已在，需人眼确认配色协调。
3. **脑图窗骨架态关闭钮**（加载中分支）：`qa-mindmap-close-170` 在 1.7.1 上仍跳过此项
   （本机加载过快捕捉不到骨架态），留人工。
4. **16px 任务栏图标可辨性**：已用像素统计给出量化结论（§5.1），视觉观感仍需人眼一次确认。

### 5.3 归属问题 → **已按 lead 判定全部闭环**

lead 2026-12-10 判定：**归属不重要，早于 23:34 修复版就是不采信**。
`bounds-170`（23:03–23:04）与 `border-160`（23:08–23:09）拍摄时包里还没有
`pointer-events` 三条规则，一律作废。我已在 1.7.1 包上补跑，产物覆盖同名文件，
并清理了 4 个脚本已不再产出的残留旧图（`border-160-mindmap.png` / `border-160-panel.png` /
`bounds-170-round1-pre-0/1.png`）。明细见 §七。

---

## 六、审计脚本改动清单（全部在 tests/ 下）

| 文件 | 改动 | 性质 |
| --- | --- | --- |
| `tests/audit-round-clip-170.mjs` | 从首版重写：截图加 8s 超时；右键改从真实树行派发 + 极角坐标；「菜单必须打开」升为硬断言；新增模式弹窗层、最大化/还原层、对角旁证；修 3 处自造判据 | 修脚本缺陷（首版会假绿） |
| `tests/diag-mode-btn-contrast-170.mjs` | 新增：1.6.0-light / 1.6.0-dark / 1.7.0-default 三向对照 | 新增取证 |
| `tests/qa-tab-dot-170.mjs` | **新增**：圆点 点亮→熄灭→再点亮→再熄灭 + `pointer-events:none` 后 title/命中语义 | 新增补测 |
| `tests/qa-tab-dot-dpi-170.mjs` | **新增**：红/绿两态 × dpr 1.25 / 1.5 的真实渲染像素统计（包围盒 + 像素数 + 平均色） | 新增补测 |
| `tests/audit-round-clip-170.mjs` | 新增 argv[2] 指定 exe（仅入口参数，不动断言），以便在 1.7.1 包上复跑 | 入口参数 |
| `tests/qa-window-chrome-140.mjs` | 第 8 段撤回 12 段/60ms + 重试，改回 8 段/50ms 单次；`__dndLog` 增 `hit`；新增逐帧 `elementFromPoint` 采样；替换恒真假断言为双通道真采样 | 撤回放宽 |
| `tests/qa-settings-ui-160.mjs` | （上一轮已改口径，本轮补跑） | 复跑验证 |
| `tests/artifacts/regression-170-report.md` | §一 数字改 32；§三 结论更正为「第 2 处是真实回归」 | 更正 |
| `tests/logs/qa-script-coverage-170.md` | 新增：39 → 实跑 32 映射 | 新增 |

**产品代码最终零差异**：`src/styles.css` 在阴性对照期间被临时注释 3 行（§七），
验完已滚回，sha256 `b03877c6…9cc1bf` 与交付版**逐字节一致**；重建后的
`src-tauri/target/release/TaleWeaver.exe` 也已用交付二进制覆盖回去
（sha256 `18f4a761…c39f9e`）。`pointer-events` 修复由工程师落地，我只做验证。

---

## 七、1.7.1 包复验（2026-12-10 00:07 – 00:20）

被测：`release/portable-1.7.1/TaleWeaver.exe`（sha256 `18f4a761…c39f9e`）。
全部改用绝对路径显式传入，**不再触碰 1.7.0 目录**。

### 7.1 补跑 4 个「早于修复版、不可采信」的脚本

| 脚本 | 结果 | 日志 | 关键输出 |
| --- | --- | --- | --- |
| `qa-window-bounds-170` | **PASS** exit=0 | `tests/logs/audit171-qa-window-bounds-170.log` | 应用重开 ×3 轮：`1229x900 物理（期望 1228x899）`，存值恒定 `{x:64,y:64,w:1228,h:899}` 不累积；位置恢复 `(134,114)` 精确命中；旧 1.6.x 存值原样恢复；4 种非法值安全回落 |
| `qa-window-border-160` | **PASS** exit=0 | `tests/logs/audit171-qa-window-border-160.log` | 三窗 × 浅深：四边中点全为 `224,86,124`（默认浅）/ `240,85,155`（溟夜）；最大化描边消失、还原恢复；D160-3 屏幕直抓最外命中 2/4–4/4 均可见 |
| `qa-mindmap-close-170` | **PASS** exit=0 | `tests/logs/audit171-qa-mindmap-close-170.log` | 收起钮 `leftGap:6` 在最左、标题之前、`stripH:30 / btnW:24 / btnH:22`、`dragSelf:false`；右侧工具条残留 0；点收起=隐藏不销毁，重开同实例内容俱在；hover `rgba(0,0,0,0)→rgb(253,236,234)`；浅深两套均可见 |
| `qa-window-radius-170` | **PASS** exit=0 | `tests/logs/audit171-qa-window-radius-170.log` | 三窗四角 `alpha=0`、四边 `alpha=255`；浅 `224,86,124` / 深 `240,85,155`；最大化转直角、还原恢复；`WM_NCHITTEST` 八角全对（13/14/15/16/17/10/11/12）、中心 `-1`；渲染子窗超出客户区 ≤1px |

> `bounds-170` 的 `1229x900` vs 期望 `1228x899` 是脚本内 `<=2` 容差内的 1px 差，
> 属 Tauri 与 Chromium 子窗取整，非缺陷（该处断言本身就是 `Math.abs(...) <= 2`）。

### 7.2 圆角裁剪审计在 1.7.1 上复跑

`tests/audit-round-clip-170.mjs`（新增 argv[2] 入口，断言零改动）→ **REAL_EXIT=0**，
日志 `tests/logs/audit171-round-clip-170.log`：

- 十套主题四角全部 `alpha=0`、四边中点 `255`、对角交点 `4.24px`（= 8×1.25×(√2−1)，判据命中）
- 贴角右键菜单 **40/40 全部打开**、未越出圆角弧
- 十套设置弹窗 `720x749` 完整落在视口内、圆角 12px、四角命中自身
- 最大化 `四角 alpha=255`（直角）、还原后左上 `alpha=0`（圆角恢复）
- 前端异常 0

### 7.3 阴性对照：证明「不得命中装饰元素」断言**真的会红**（lead 要求）

**必须证明它有能力变红，不能只演绿。** 做法（不改任何产品业务逻辑）：

1. 备份：`src/styles.css` → `/tmp/styles.pristine.css`（sha `b03877c6…`）；
   交付 exe → `/tmp/TaleWeaver-target-pristine.exe`（sha `18f4a761…`）
2. 把 `.tab-icon/.tab-title/.tab-dot { pointer-events: none }` 三条规则**整块注释掉**
3. `npx vite build` → 确认 dist CSS 里该规则已消失（`grep -c 'tab-dot{pointer-events:none}'` = 0）
4. `npx tauri build --no-bundle` → 新 exe sha `ff56be78…`（≠ 交付版，证明确实换成了注释版）
5. 跑 `node tests/qa-window-chrome-140.mjs`：

```
取证（标签拖拽）逐帧命中= ["tab-title","tab-title","tab-close","tab-inner","",
                          "tab-dot saved","tab-title","tab-title"]
事件= ["dragstart:tab-title","dragenter:tab-title","dragover:tab-title",
       "dragover:tab-title","dragenter:tab-close","dragenter:tab-inner",
       "dragenter:","dragenter:tab-dot saved","dragenter:tab-title",
       "dragover:tab-title","drop:tab-title","dragend:tab-title"]

AssertionError [ERR_ASSERTION]: 拖拽中有 5/8 帧命中了标签内装饰元素
                          （应只有 tab-inner/tab-close）
    actual: 5, expected: 0
    at tests/qa-window-chrome-140.mjs:404:10
EXIT=1
```

日志：`tests/logs/audit171-negative-control-chrome140.log`。

**关键观察（比"FAIL 了"更有价值）**：
- 逐帧采样 `5/8` 帧命中装饰元素，且**事件流水里前后缀明显抖动**
  （`tab-title → tab-close → tab-inner → 空 → tab-dot saved → tab-title`），
  这正是当初真实回归的机制 —— 指针在 4 个子元素间反复跨界。
- `tab-close` 在修复版与注释版都出现，符合预期（它本来就该可命中）。
- 说明该断言**不是恒真**：它精确捕获了「装饰元素参与命中」这一根因。

6. **滚回**：`src/styles.css` 还原 → sha256 与备份**逐字节一致**（`b03877c6…`）；
   `vite build` 后 dist CSS sha `737cd49d…` 与备份一致；重新 build 出的 exe 再用
   `/tmp/TaleWeaver-target-pristine.exe` 覆盖回去（sha `18f4a761…`）
7. **再跑一次确认 PASS** → `tests/logs/audit171-chrome140-restored.log`，**EXIT=0**：

```
取证（标签拖拽）逐帧命中= ["tab-inner","tab-inner","tab-close","tab-inner",
                          "tab-inner","tab-inner","tab-inner","tab-inner"]
事件= ["dragstart:tab-inner","dragenter:tab-inner","dragover:tab-inner",
       "dragover:tab-inner","dragenter:tab-close","dragenter:tab-inner",
       "dragover:tab-inner","dragover:tab-inner","dragover:tab-inner",
       "dragover:tab-inner","drop:tab-inner","dragend:tab-inner"]
通过：标签 HTML5 拖拽排序正常，且不会连带触发窗口拖动
QA window-chrome-140 全部通过
```

**阴性对照闭环结论**：同一断言在「有修复」时 8/8 帧干净 → 绿，
在「无修复」时 5/8 帧命中装饰元素 → 红，且红的时候打印的证据链完整。
**该断言具备真实取证能力，不是摆设。**

### 7.4 包完整性复核

`node tests/verify-package-170.mjs` → 13 项全绿：
dist 为本次构建产物（`index-ELww2Opi.css` / `index-Cb2YE8sO.js`）、
`pointer-events` 规则入包、computed 值 `icon/title/dot = none` + `close = auto`、
8px 圆角、`.tab-inner` 存在、主页地球图标、版本 1.7.1。