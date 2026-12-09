# qa-*.mjs「39 → 实跑 N」口径清单（qa-170，2026-12-10 00:25 定稿）

统计来源：`tests/logs/reg-summary-b*.log` 的 `##########` 段、`tests/logs/reg-batch1.log`、
`tests/logs/reg-qa-*.log`、`tests/logs/audit171-*.log`。逐文件机械核对，未凭记忆。

## 一、总数拆解（定稿口径）

### 1.1 lead 提问时的「39」是哪个快照

lead 的「39」对应 **2026-12-09 23:58 的文件快照**：

| 项 | 数 | 说明 |
| --- | --- | --- |
| `tests/qa-*.mjs` 文件 | **39** | 该时点 `ls tests/qa-*.mjs \| wc -l` |
| 其中公共库（非用例） | **1** | `qa-160-lib.mjs`（只导出 launchApp/mainConn/pickTheme 等，无被测断言） |
| **用例** | **38** | 39 − 1 |

### 1.2 现在的实际文件数（已 +2）

| 项 | 数 | 说明 |
| --- | --- | --- |
| `tests/qa-*.mjs` 文件 | **41** | 39 + 本轮 Task #2 新增的 2 个 |
| 其中公共库 | **1** | `qa-160-lib.mjs` |
| **用例** | **40** | 41 − 1 |
| 有执行痕迹 | **38** | 见 §二 |
| 仍无执行痕迹 | **2** | `qa-themes-170` / `qa-undo-half-140`，见 §三 |
| **覆盖率** | **38 / 40 = 95.0%** | 原第一轮为 32/38 = 84.2% |

本轮新增的 2 个（均已在 1.7.1 包上跑 PASS）：

| 脚本 | 用途 |
| --- | --- |
| `tests/qa-tab-dot-170.mjs` | 未保存圆点完整生命周期（点亮→熄灭→再点亮→再熄灭）+ `pointer-events` 副作用 |
| `tests/qa-tab-dot-dpi-170.mjs` | 圆点红/绿两态 × dpr 1.25 / 1.5 的真实渲染像素（包围盒 + 像素数 + 平均色） |

> **出包报告建议按「41 文件 / 40 用例 / 实跑 38」写**，并注明其中 2 个为本轮新增。
> 若沿用 lead 的 39 口径，则写「39 文件 / 38 用例 / 实跑 38（36 原有 + 2 新增）」。

## 二、执行记录（机械核对结果）

### 2.1 第一轮（b1–b9，2026-12-09 23:05–23:26）

`reg-summary-b*.log` 里 `##########` 段合计 **30 条**，不是 lead 原先统计的 29：

| 批次 | 条数 | 明细 |
| --- | --- | --- |
| b2 | 4 | audit-followup / automark-live / b3b5-verify / bury-autosave |
| b3 | 4 | cross-chapter-persist / diff-inline / foreshadow-recover / gc-package |
| b4 | 4 | ime-reachability / independent-edge / malformed-doc / novel-automark-save |
| b5 | 4 | outline-graph / panel-header / reddot-package-assets / restore-race-diagnostic |
| b6 | 4 | restore-refresh-boundary / roster-dnd / script-marks / settings-sample |
| b7 | 4 | storyboard-export / storyboard-formats / switch-boundary / switch-chapter-lostwrite |
| b8 | 2 | trusted-key-reachability / window-chrome-140（第 1 次 FAIL） |
| b8b | 1 | window-chrome-140（第 2 次 FAIL） |
| b8c | 1 | window-chrome-140（第 3 次 FAIL） |
| b8d | 1 | window-chrome-140（第 4 次 PASS） |
| b9 | 1 | legacy-goal-compat |
| **小计** | **30** | |

另有两处不在 `reg-summary-*` 里：
- `reg-batch1.log`：3 条（`qa-settings-ui-160` / `qa-help-toggle-160` / `qa-ui-misc-160`）
- `reg-qa-ai-fresh-160.log`：1 条（`qa-ai-fresh-160`，单跑）

**第一轮总执行记录 34 条，去重后 32 个不同脚本**
（差异来自 `qa-window-chrome-140` 跑了 4 次）。

### 2.2 第二轮（2026-12-10 00:07–00:20，1.7.1 包补跑）

全部跑在 `release/portable-1.7.1/TaleWeaver.exe`（sha256 `18f4a761…c39f9e`）上：

| 脚本 | 日志 | 结果 |
| --- | --- | --- |
| `qa-window-bounds-170` | `audit171-qa-window-bounds-170.log` | PASS exit=0 |
| `qa-window-border-160` | `audit171-qa-window-border-160.log` | PASS exit=0 |
| `qa-mindmap-close-170` | `audit171-qa-mindmap-close-170.log` | PASS exit=0 |
| `qa-window-radius-170` | `audit171-qa-window-radius-170.log` | PASS exit=0 |
| `qa-tab-dot-170`（新增） | `audit171-qa-tab-dot-170.log` | PASS exit=0 |
| `qa-tab-dot-dpi-170`（新增） | `audit171-qa-tab-dot-dpi-170.log` | PASS REAL_EXIT=0 |
| `qa-tabs-chrome-170`（复跑） | `audit171-qa-tabs-chrome-170.log` | PASS exit=0 |

另跑审计脚本（非 `qa-*` 命名，不计入 40）：

| 脚本 | 日志 | 结果 |
| --- | --- | --- |
| `audit-round-clip-170` | `audit171-round-clip-170.log` | PASS REAL_EXIT=0（十套 × 四角 + 菜单 40/40 + 弹窗 + 最大化） |
| `verify-package-170` | — | 13 项全绿 |

**+4 个原「采信基线」脚本纳入实跑**（bounds / border / mindmap-close / radius），
**+2 个新增脚本**，合计实跑 32 → 34（原 38 用例口径）→ **38（新 40 用例口径）**。

### 2.3 阴性对照（不计入通过数，仅证明断言能力）

| 对象 | 日志 | 结果 |
| --- | --- | --- |
| `qa-window-chrome-140`（临时注释 pointer-events 三条规则后重建） | `audit171-negative-control-chrome140.log` | **FAIL exit=1**（5/8 帧命中装饰元素）✅ 预期红 |
| `qa-window-chrome-140`（滚回后） | `audit171-chrome140-restored.log` | PASS exit=0 |

## 三、2 个仍无执行痕迹的脚本

| 脚本 | 归属判断 | 处置 |
| --- | --- | --- |
| `qa-themes-170` | lead 基线。产物 `tabs-seam-170-theme-*.png` 等 11 张，时间 21:4x | **采信 lead 基线**。且其核心断言（十套主题 × 工具条衔接 `= --bg-editor`）已被 `qa-tabs-chrome-170` 断言 7 完整覆盖，并在 1.7.1 上复跑 PASS → **实质已被覆盖** |
| `qa-undo-half-140` | lead 基线。产物 `undo-half-140-u1/u3/u4-*.png` 存在 | **采信 lead 基线**。该脚本验撤销半操作（1.4.0 特性），与本轮 1.7.1 改动（CSS `pointer-events`）零交集，风险可控 |

> 结论：40 个用例中 **38 个本轮实跑全 PASS**，剩 2 个采信 lead 基线且风险可控
> （其一已被其它脚本实质覆盖）。**无「未测却被当成测了」的黑洞。**

## 四、我上一版报告写「28」的真实构成与偏差（已更正）

`tests/artifacts/regression-170-report.md` §二 的 28 行 = b2–b9 去重后的 27 个 + `qa-ai-fresh-160`。

**正确表述（定稿，按 lead 的 39 快照口径）**：38 个用例 → 第一轮实跑 32 → 第二轮补跑后 **38 全 PASS**。

**我上一版的两个表述错误，已更正：**

1. **「28 项全部 PASS」低估了实跑数**。第一轮实际实跑 32 个，被漏计的是
   `qa-settings-ui-160` / `qa-help-toggle-160` / `qa-ui-misc-160`（在 `reg-batch1.log`）
   和 `qa-tabs-chrome-170`（23:5x 补跑）。这三个 b1 脚本当时被我当成「lead 已跑基线」
   而没有计入自己的清单，但它们其实是我跑的（b1 是我触发的一轮）。

2. **`qa-settings-ui-160` 有一条我漏掉的未闭环失败（严重）**。
   `reg-batch1.log` 显示它在 b1 真实 FAILED：
   ```
   AssertionError: 主页标签底色不应透明：{"bg":"rgba(0, 0, 0, 0)", ...}
       at tests/qa-settings-ui-160.mjs:36:10
   ```
   我 23:07 按 1.7.0 #13「主页标签改素色、根背景透明」改了口径（`.mjs:28-56` 那段注释 +
   断言改为 `rootBg`/`shapeBg` 皆透明 + 选中底 = `--bg-editor`），但**改完没有复跑**，
   就直接在报告里把这一项当基线略过了。
   今日核对时才补跑：`node tests/qa-settings-ui-160.mjs <buildExe>` → **PASS exit=0**
   （日志 `tests/logs/reg-qa-settings-ui-160.log`）。结论已闭环，但流程上有「改了口径未复跑就报绿」的错，
   与 lead 指出的拖拽那处属同类问题，一并认领。

## 五、出包报告可直接引用的表述

> **1.7.1 回归口径**：`tests/qa-*.mjs` 共 **41** 个文件（其中 `qa-160-lib.mjs` 为公共库），
> 用例 **40** 个，独立 QA 实跑 **38 个全部 PASS**：
> 第一轮 32 个（b1–b9）；第二轮在 `release/portable-1.7.1/TaleWeaver.exe`
> （sha256 `18f4a761…c39f9e`）上补跑 `qa-window-bounds-170` / `qa-window-border-160` /
> `qa-mindmap-close-170` / `qa-window-radius-170` + 复跑 `qa-tabs-chrome-170`；
> 另新增 `qa-tab-dot-170` / `qa-tab-dot-dpi-170` 两个补测。
> 剩 **2** 个采信 lead 基线：`qa-themes-170`（核心断言已被 `qa-tabs-chrome-170` 实质覆盖）、
> `qa-undo-half-140`（与本轮 CSS 改动零交集）。
>
> 审计脚本另跑：`audit-round-clip-170`（十套主题 × 四角像素 / 贴角菜单 40/40 / 弹窗 / 最大化还原）、
> `verify-package-170`（包完整性 13 项），均 PASS。
>
> **关键断言已做阴性对照**：临时注释 `.tab-icon/.tab-title/.tab-dot { pointer-events:none }`
> 三条规则并重建 exe 后，`qa-window-chrome-140` 真实 **FAIL**（5/8 帧命中装饰元素，
> 日志 `audit171-negative-control-chrome140.log`）；滚回后（CSS sha256 与交付版逐字节一致）
> 再跑 **PASS**（`audit171-chrome140-restored.log`）—— 证明该断言具备变红能力，不是恒真摆设。
>
> 另含 lead 基线：`desktop-smoke`、5 个 node:test 单测（71 断言）、`cargo test`
> （59 passed / 1 ignored）、`tsc --noEmit`（0 错）、主题块外硬编码 hex = 0。