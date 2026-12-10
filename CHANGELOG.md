# 更新日志

本文件记录每次发布的版本与改动。**版本号规则见《产品文档/07-Windows构建与发布.md》第 7.1 节。**


## 版本索引

按版本倒序。**本文件只保留最近两版**，更早的整段搬到 `CHANGELOG/<版本>.md`——98 KB 单文件里翻一段历史太费劲，而每一条「为什么这么做」又都还有用。

| 版本 | 写在哪 |
| --- | --- |
| 1.8.7 | 本文件（见下） |
| 1.8.6 | 本文件（见下） |
| 1.8.5 | [CHANGELOG/1.8.5.md](CHANGELOG/1.8.5.md) |
| 1.8.4 | [CHANGELOG/1.8.4.md](CHANGELOG/1.8.4.md) |
| 1.8.3 | [CHANGELOG/1.8.3.md](CHANGELOG/1.8.3.md) |
| 1.8.2 | [CHANGELOG/1.8.2.md](CHANGELOG/1.8.2.md) |
| 1.8.1 | [CHANGELOG/1.8.1.md](CHANGELOG/1.8.1.md) |
| 1.8.0 | [CHANGELOG/1.8.0.md](CHANGELOG/1.8.0.md) |
| 1.7.5 | [CHANGELOG/1.7.5.md](CHANGELOG/1.7.5.md) |
| 1.7.4 | [CHANGELOG/1.7.4.md](CHANGELOG/1.7.4.md) |
| 1.7.3 | [CHANGELOG/1.7.3.md](CHANGELOG/1.7.3.md) |
| 1.7.2 | [CHANGELOG/1.7.2.md](CHANGELOG/1.7.2.md) |
| 1.7.1 | [CHANGELOG/1.7.1.md](CHANGELOG/1.7.1.md) |
| 1.7.0 | [CHANGELOG/1.7.0.md](CHANGELOG/1.7.0.md) |
| 1.6.0 | [CHANGELOG/1.6.0.md](CHANGELOG/1.6.0.md) |
| 1.5.0 | [CHANGELOG/1.5.0.md](CHANGELOG/1.5.0.md) |
| 1.4.0 | [CHANGELOG/1.4.0.md](CHANGELOG/1.4.0.md) |
| 1.3.0 | [CHANGELOG/1.3.0.md](CHANGELOG/1.3.0.md) |
| 1.2.3 | [CHANGELOG/1.2.3.md](CHANGELOG/1.2.3.md) |
| 1.2.2 | [CHANGELOG/1.2.2.md](CHANGELOG/1.2.2.md) |
| 1.2.1 | [CHANGELOG/1.2.1.md](CHANGELOG/1.2.1.md) |
| 1.2.0 | [CHANGELOG/1.2.0.md](CHANGELOG/1.2.0.md) |
| 1.1.2 | [CHANGELOG/1.1.2.md](CHANGELOG/1.1.2.md) |
| 1.1.1 | [CHANGELOG/1.1.1.md](CHANGELOG/1.1.1.md) |
| 1.1.0 | [CHANGELOG/1.1.0.md](CHANGELOG/1.1.0.md) |
| 1.0.0 | [CHANGELOG/1.0.0.md](CHANGELOG/1.0.0.md) |

---

## 1.8.7 — 2026-12-11

把「这一层到底是谁定的」收口成一个函数。上一版之后复核出来的判断是：加 `judged` 字段是错的（`level` 与 `source` 已经表达了），真正的病根是 `source` / `touched` 散在四条写入路径上各写各的——`toMapPlan` 写初值、`applyHits` 写判定、`applyNovelRule` 直接赋根、用户手改只写 `touched`。漏盖一次就永久说不清，落盘之后没有任何办法反推。

### 一个写入闸门

- `stampNode(n, by, level?)` 与 `stampJudged(n, by, level)`（`src/mindmap/convert/model.ts`）：`ai` / `rule` 才写 `source`；`manual` 只盖 `touched`——**手改不改变这一层原本是谁判的，它只说明人复核过**；`stampJudged` 额外清掉上一轮失败的 `fellBack` / `needsManual`。
- 五处手写赋值全部改走闸门：`applyHits` 的命中与回落两支、`markNeedsManual`、`applyNovelRule` 的根、`assignTree` 的每一层、以及对话框里用户改层级的那一处。

### 语义没变，只是不再各写各的

补丁级版本：`MapNode` 没加字段、磁盘格式没动，旧数据照读。行为上唯一可见的变化是「手改过的节点在规则重铺时不再被顺手改掉 `source`」——以前它保留旧值纯属巧合。

### 测试

`tests/stampNode.e2e.ts` 锁住四个语义：AI 判定覆盖并清失败标记、规则兜底写 `rule`、手改不动 `source`、`touched` 子树不被重铺。四道闸：`cargo test` 154 passed / 1 ignored，`node tests/run.mjs` 61 assertions（35 + 10 + 16），`tsc --noEmit` 0，主题一致性通过。

## 1.8.6 — 2026-12-11

这一版是「把话说全」：一致性检查不再偷偷只看前 3000 字、AI 面板里那些看不见的失败现在会说出来、大纲里勾多份时不再把字挤在一起。外加两件你手会碰到的事——大纲树上的批注/伏笔/状态可以右键删掉，批注圆点和状态角标不再难戳。

### 一致性检查：不再截断，改由你按下才开始

- **现象**：检查结果是基于「当前章正文前 3000 字」算的，但界面上只在角落写一行小字，看着像整章都看过了。
- **修法**：按段落把正文切成若干段（每段不超过 3000 字，段落不切碎），逐段送检后合并结果；结果里标明这一段对应原文的第几段到第几段。长章不再被腰斩。
- **顺带**：打开面板、换范围都不再自动跑。以前一打开就发一次请求（还可能是几次），你没有要检查的意思也照样烧 token；现在是点「开始检查」才跑。
- **失败要说清楚**：读流中断（`error decoding response body`）现在会给一条可读的错误，而不是空白一片让人以为没发现问题。

### 大纲树里的标记可以删了

目录树里那条「批注 某句话」的行，右键 →「删除这条批注 / 伏笔 / 状态 / 回收处」，确认后删。

- 删除**只去标记，正文文字一个不动**；同一章里内容相同的标记会一起清掉（面板只知道类型和内容，认不出"这一处还是那一处"），所以弹窗把这一点写在明面上了。
- 正文里的标记和大纲导图节点上的标记是同一份数据的两个投影，删的时候两处一起清，不会出现"这里没了那里还在"。

### 并排多份纲，字不再叠在一起

- **现象**：勾选若干个章节目录前的复选框并排显示详情时，每一份都被压扁，富文本溢出去压到下一份上，看起来像两段字叠在一起。
- **成因**：内容区是 flex 列容器，而每份纲没有禁止压缩，四份被平均挤进可视高度（实测 143px 的盒子装 180px 的内容）。
- **修法**：每份保持自然高度（`flex: 0 0 auto`），滚动交给内容区本来就有的 `overflow: auto`。

### 脑图与大纲的画布跟着主题走

- 脑图画布原来无论深浅主题都是纯白，深色主题下像一块灯箱；现在取当前主题的编辑器底色。
- 独立窗里的导图原来只在窗口左上角那块区域可用，超出部分画不出来；现在窗口尺寸一变就重建画布，整块都能用。

### 批注圆点与状态角标，好戳了

- 批注圆点：视觉还是 6px，外面套一圈 14px 的透明热区，位置整体上移，落在行间而不是压在字上。
- 状态角标：同一套做法（视觉 6px 小方块、热区 14px、上移 6px）。以前它贴在行内右上角、只有 6px，鼠标得对准才行。

### AI 请求：长文本有超时了，带上下文的请求能自己组包

- `aiChat` / `aiChatAuto` 现在接受 `timeoutMs`，五个长文本调用点（一致性检查、资料提取、命名助手、校对、正文相关）各按场景传值；后端仍夹取在 5–180 秒。以前这些请求**根本没有超时**，服务端不响应就一直转。
- 新增 `POST /projects/{id}/documents/{doc}/ai-chat`：后端自己按作品与章节组装上下文包再转发。旧 `/ai/chat` 原样保留（不改任何现有调用方的契约），新路由是给"需要知道这一章有谁"的调用方用的。

### 维护者向（不进 release note）

- `tests/cdp.mjs` 入库：用 WebView2 的 `--remote-debugging-port=9222` 连上界面跑脚本，冒烟不再只能靠像素点点点。`CDP_MATCH` 支持前缀 `!` 表示排除目标。
- `CHANGELOG.md` 按「只留最近两版」的规则继续收敛，1.8.4 整段搬到 `CHANGELOG/1.8.4.md`。

### 闸（实测输出，原样粘贴）

- `cargo test --quiet`（在 `src-tauri/` 下）：`test result: ok. 154 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 14.98s`
- `node tests/run.mjs`：`35 assertions passed` + `10 assertions passed` + `all front-end checks passed`
- `node node_modules/typescript/bin/tsc --noEmit`：0 错误
- `node tests/check-theme-consistency.mjs`：10 套 × 4 槽 swatch + 10 条网格兜底色与 `styles.css` 逐条相等；浅 6 / 深 4；纸面装饰 5 套声明与 CSS 图层一致
