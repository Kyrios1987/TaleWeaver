# 1.8.7 计划（草案，2026-12-11）

> 版本定性：**1.8.7 是补丁级**。原计划升 1.9.0 的理由是「`MapNode` 加字段 = 契约变了 + 新路由」，但 S1/S2 已经随 1.8.5 发完，剩下的 `source`/`touched` 只是给既有节点补两个可选字段、并把写入路径收口——旧数据读进来默认为空，不破坏兼容，所以走 patch。

## 0. 一句话

把 1.8 系列留下的三条「当时说留给 1.9」的账做实：脑图节点的判定状态、后端自主发起的 AI 请求也带上下文、长文本请求有超时。外加补完 1.8.5 没做成的实机冒烟。

## 1. 必做四项

### S0 · 补 1.8.5 的实机冒烟（半小时，先做）

上一版只验到「exe 的 `ProductVersion = 1.8.5`」，界面里的交互没点。逐条走一遍并截图存 `tests/artifacts/`（该目录已不入 git，随便放）：

1. 正文选中一段 → 右键「发给 AI 助手」→ 输入框出现引用块、光标在块后、**没有自动发送**；
2. 顶部「上下文 x/y 角色 · … · N 字」点开 → 逐块字数 + 角色名 + 设定路径；
3. 历史面板搜索框搜一个词 → 列表变；双击某项改名 → Enter 存、Esc 撤、空标题报错；
4. 首章 / 中间章 / 末章各看一次预设首项（开篇钩子 / 我卡住了 / 收尾检查）。

任何一条不对，先修再开后续的活——**别在坏地基上继续加**。

### S1 · 长文本请求补超时（**已随 1.8.5 发布**）

`ai.rs::chat()` 只在 `body.timeoutMs` 存在时才设超时，chunk 5–180s；而这五个调用点都没传，于是**实际是不设超时**：

| 调用点 | 用途 |
| --- | --- |
| `ConsistencyPanel.tsx:61` | 一致性检查（一次看整章） |
| `ExtractPanel.tsx:63` | 资料提取 |
| `NamingPanel.tsx:101` | 命名助手 |
| `ProofreadPanel.tsx:122` | 校对 |
| `Writer.tsx:2104` | 正文相关长请求 |

做法：在 `client.ts` 的 `aiChat` / `aiChatAuto` 增加可选 `timeoutMs`，五个调用点各传一个按场景的值（建议 120s；提取/一致性这种看整章的可 180s）；`ai.rs` 的夹取区间不动。顺带把 `ConsistencyPanel` 的 `CONSISTENCY_LIMIT = 3000` 静默截断改成「超长时明确告诉用户只看了前 3000 字」——现在它悄悄截，用户以为整章都看过了。

验收：人为把某条请求的 `base_url` 指向黑洞 IP，界面在超时后给出可读错误，而不是一直转。

### S2 · 带上下文的 AI 聊天路由（**已随 1.8.5 发布**）

现在的缺口：`ai_context` 只有 `Writer` / `PanelWindow` 主动调用，**后端或其他面板发起的请求不会自动带上下文**。原方案是给 `chat()` 加「作品 + 章节」参数，但那会把 5 个调用点全改成契约变更。

改成加法更划算：

```
POST /projects/{id}/documents/{doc}/ai-chat
  body: { messages, model?, params?, timeoutMs? }
  → 内部：ai_context::for_document(...) 组包 → 拼 system → 转发 chat()
```

- 旧 `POST /ai/chat` 原样保留（不传上下文的调用继续走它）；
- 带 `useContext: true` 语义的调用方逐个迁到新路由，先迁 `ExtractPanel` 与 `ConsistencyPanel`（这两个最需要「这一章到底有谁」）；
- 组包失败（作品/章节不存在）要报明确错误，不许静默退化成一个没上下文的请求。

验收：新增单测——新路由在缺章节时报错、在正常章节上返回的 messages 里含命中的角色名（复用 `ai_context` 已有的 6 条单测风格）。

### S3 · `MapNode.judged?: boolean`（**已复核：前提不成立，作废**）→ 改为 `source`/`touched` 漂移修正

> 2026-12-11 复核结论：这条计划的诊断是错的，代码里已经有三态，只是不叫 `judged`。
> 证据留在这里，免得下次又照原样排一遍。

原计划说「`level` 没有 `pending`，所以『规则判定成备注』与『AI 真判成备注』外观一模一样」。实地读代码后：

| 状态 | 字段组合 | 预览行角标 |
| --- | --- | --- |
| AI 真判成功 | `source = "ai"`, 无 `fellBack`/`needsManual` | `AI` |
| AI 失败、回落规则 | `source = "rule"` + `fellBack = true` | `规则` + `本分支已回落规则` |
| 四类剧本失败 / 一次没判过 | `source = "rule"` + `needsManual = true` | `AI 未判出，请手动指定` |
| 用户手改 | `touched = true`（**不改 `source` 语义**） | `已调整` |

代码位：`src/mindmap/convert/ai.ts:491-499`（判成功清两个标记）、`:506-513`（`markNeedsManual`）、
`:520-545`（`markUntouchedAsManual` 把「停在初值」补成 `needsManual`）、`:560-573`（`sealUnjudgedBranches`）、
`src/mindmap/convert/rules.ts:45-53`（规则重算清旧标记）、`src/components/MindMapConvertDialog.tsx:869-879`（角标渲染）。

**为什么不按原计划改**：`judged` 只是 `source === "ai"` 的别名，加它等于把同一个事实存两份；
更糟的是原计划还要删掉 `fellBack` / `needsManual` 两条旁路——那会把「回落过（能用但靠猜）」
与「必须用户指定才能转换」压成一种状态，确认页的可执行性判断（数 `needsManual`）会随之失效。
这不是消除假报，是丢信息。

**真正的缺口**（留给 1.9.1，且要先量）：`touched` 与 `source` 会漂——用户手改后 `source` 仍是 `ai`，
预览行的 `AI` 角标会替用户改过的节点背书。要么让手改把 `source` 置为 `"user"`（要改 `JudgeSource`
的取值与所有 `=== "ai"` 判断），要么让 `AI` 角标在 `touched` 时让位给 `已调整`。**先写测试复现，再动**。


## 2. 明确不做（写清理由，免得下次又讨论一遍）

| 项 | 理由 |
| --- | --- |
| P1 #5 `saveMindMaps` 整数组键覆盖 | 要改 `planning.ts` 的核心写盘合并逻辑，触发条件是「两个脑图窗 + 毫秒级同时新建」，收益 < 风险 |
| P1 #7 老图恢复超长原文 | 数据从来没落过盘，**没有迁移可做** |
| P3 #13 溟夜星点 / 瓷白釉光 | 要动主题与装饰，1.9 不改配色（改配色单开一版） |
| P3 #14 取色器统一 | 属编辑器视觉改动，跟上面一起排到 1.9.1+ |
| P2 #17 token 级记账 | 当前偏差 <5%，等真的出现「预算调大反而变差」再算 |
| 流式覆盖剩余面板 | `chat_stream` 已在 AiPanel 跑通；其余面板改流式是 UI 工作量，不影响正确性 |

## 3. 顺序与闸

```
S0 冒烟 → S1 超时 → S2 上下文路由 → S3 MapNode.judged → 文档/CHANGELOG → 发版
```

> 实际执行（2026-12-11）：S0 只做到「菜单项存在 + 渲染正常」（窗口右栏在本机被裁，A1/A3/A4 的交互没法用像素点击驱动，见 HANDOVER 的冒烟待办）；S1 ✅ 提交 `fc50349` 前的 S1 段；S2 ✅ 同提交；S3 复核后**改判不做**（理由见上），替代项进 1.9.1。

每步的闸（顺序不能省）：

- `cd src-tauri; cargo test --quiet` —— 期望从 154 起只增不减，每加一条单测就在 CHANGELOG 里写真实数字；
- `node tests/run.mjs`（35 + 10 assertions）；
- `node node_modules/typescript/bin/tsc --noEmit`（0）；
- `node tests/check-theme-consistency.mjs`（S3 会碰 UI，这道必跑）。

发版照 §2.3：三处版本号 → `## 1.8.7` 段（维护者向那段要标出来）→ `tauri build` → Setup / portable / zip + `RELEASE-NOTES-1.8.7.md` → 旧产物进 `..\taleweaver-release-archive\`。

## 4. 估算

S1 半天、S2 一天、S3 一天半（含删旁路的回归）、文档与发版半天。**总计约 3.5 天**，其中 S3 的不确定性主要来自「还有谁在读那三条旁路」。

## 5. 排在 1.9 之后的候选池

- 流式覆盖 `ConsistencyPanel` / `ProofreadPanel`（长文本 + 流式是绝配）；
- token 级预算与「按模型上下文窗口自动定预算」（现在预算是全局 8000，跟模型无关）；
- 多本书共享角色卡 / 设定库（跨作品引用）；
- 导出：把「本章上下文包」导出成 Markdown，便于外部模型复用。
