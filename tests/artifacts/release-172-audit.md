# 1.7.2 出包验收报告

- **验收人**：qa-170（独立 QA，非实现者）
- **验收时间**：2026-12-10
- **验收对象**：`release/TaleWeaver-Setup-1.7.2.exe` / `release/TaleWeaver-Portable-1.7.2.zip` / `release/portable-1.7.2/TaleWeaver.exe`
- **改动内容**：全应用滚动条 15px 直角系统默认 → 10px 圆角 + 主题色挂钩（方案 A，`--text-muted` 55%，拖动不加粗）
- **结论**：**通过放行**。lead 要求的 5 项全部独立复跑通过，另做 4 项 lead 未要求的取证（反向证明 / 像素级采样 / 1.7.1 并排对比 / 改动归因），全部通过。

> **本文件结构**：第一部分是我（QA）的独立验收；第二部分（附录 A）保留工程师原版的出包审计记录，未删改，便于对照两份证据是否一致。

---

# 第一部分 · QA 独立验收

## 零、总结论

| 验收项（lead 指派） | 结果 |
|---|---|
| 1. 五层密钥审计复跑 | ✅ 全部 0 命中（编码集扩到 10 种，比工程师 6 种更严） |
| 2. `scrollbar-color` 0 次 | ✅ 0 次；**且反向证明这条约束是真的**（不是迷信） |
| 3. 十套主题滚动条色跟随 | ✅ 10/10 两两不同，含点名的 `black-crystal` / `candle-night` |
| 4. 顶栏/标签栏隐藏规则未破坏 | ✅ 仍 `display:none`，CSS 顺序正确（覆盖在全局之后） |
| 5. 全应用可滚动区域 ≥5 处 | ✅ 7 处业务面板 computed 全 10px；「条消失」全文仅 2 处且都是设计要的 |

**未发现 P0 / P1 缺陷。** 发现 1 条 **P2（注释表述，非行为）**、3 条 **P3（可选）**，均不影响放行。

---

## 一、五层密钥审计（独立复跑，`tests/qa-172-keyaudit-independent.mjs`）

### 1.1 为什么重写脚本而不复用工程师那份

| 维度 | 工程师 `audit-key-172.mjs` | 我的独立脚本 |
|---|---|---|
| 编码集 | 6 种 | **10 种**（补 `base64(str)` / `base64url` / `hex-lower` / `hex-upper`） |
| key 主体单独扫 | 无 | 有（防「被人截了 `sk-` 前缀仍然泄漏」） |
| L3 覆盖 | setup + portable | setup + portable + **zip 本身** |
| L4 载荷输出 | 一个汇总 ✅ | 逐文件 sha256 + 逐文件逐编码命中计数 |
| L5 | 只看 `service.rs` | **穷举全仓 `env::var` 读取点**（6 处全部列出） |

### 1.2 实测输出

```
真实 key: sk-cbf5…60ef（35 字符，主体 32 字符，从 .env 读，不落盘）

【L1 源码】96 个文件，真实 key 0 命中
【L2 dist】3 个文件全清
   index-B2puRvzV.js  1,451,655 B  sha=d87e457ec2b2…  key=0 有效sk=0
   index-DmSVDwCs.css   149,448 B  sha=5ef040598278…  key=0 有效sk=0
   index.html               419 B  sha=a9221bf4d5cd…  key=0 有效sk=0
【L3 三件产物】全清
   setup     5,745,145 B  sha=96af2941af4e7b37…  key=0 sk=0 字面DEEPSEEK_API_KEY=false
   portable 19,212,800 B  sha=1a95ef3e3a3a38f6…  key=0 sk=0 字面DEEPSEEK_API_KEY=false
   zip       7,516,044 B  sha=fa38455dbcd00bd6…  key=0 sk=0 字面DEEPSEEK_API_KEY=false
【L4 NSIS 载荷（7-Zip 26.01 真解包）】7 个文件 19,313,534 B，逐文件 0 命中
   $PLUGINSDIR\NSISdl.dll            15,360 B  sha=d3e61c4df837…  ✅
   $PLUGINSDIR\StartMenu.dll          7,680 B  sha=39870682e7d1…  ✅
   $PLUGINSDIR\System.dll            12,288 B  sha=afe032f942e2…  ✅
   $PLUGINSDIR\modern-wizard.bmp     26,494 B  sha=3ad2dc318056…  ✅
   $PLUGINSDIR\nsDialogs.dll          9,728 B  sha=9c76f4d53cee…  ✅
   $PLUGINSDIR\nsis_tauri_utils.dll  29,184 B  sha=fc918620b9b0…  ✅
   TaleWeaver.exe                19,212,800 B  sha=fc69372e7457…  ✅
【L5】service.rs:70 受 debug_assertions 门控 ✅
```

### 1.3 L5 补充：全仓 `env::var` 读取点穷举（工程师未做）

| 位置 | 内容 | 判定 |
|---|---|---|
| `main.rs:238` | `std::env::var(KEY)` — 数据目录键 | 无敏感信息 |
| `main.rs:272` | `TALEWEAVER_DATA_DIR` | 用户自定义路径，非密钥 |
| `main.rs:289` | `USERPROFILE` | 系统变量 |
| `service.rs:70` | `DEEPSEEK_API_KEY` | **受 `cfg!(debug_assertions)` 门控，release 恒 `None`** ✅ |
| `store.rs:2082` | `TALEWEAVER_TEST_FIXTURE` | 测试专用 |
| `webview_fit.rs:110` | `TALEWEAVER_FIT_TRACE` | 调试开关 |

→ **无第二条密钥注入路径。** 这条比「只检查 `service.rs` 一处」硬，因为它证明了「没有别的地方」。

### 1.4 L4 的正面副产物：两份 exe 只差 3 字节

NSIS 载荷内的 `TaleWeaver.exe` 与 `portable-1.7.2/TaleWeaver.exe` **只差 3 字节**（同为 `19,212,800 B`）。逐字节定位：

```
offset 0x00D5995A..5C
  NSIS 载荷:  42 55 4e 44 4c 45 5f 54 59 50 45 5f 56 41 52 5f 4e 53 53  → "BUNDLE_TYPE_VAR_NSS"
  portable:   42 55 4e 44 4c 45 5f 54 59 50 45 5f 56 41 52 5f 55 4e 4b  → "BUNDLE_TYPE_VAR_UNK"
```

这是 Tauri 打包器写入的 bundle 类型常量（NSIS 安装包 = `NSS`，`--no-bundle` 直出 = `UNK`）。
**证明两件产物是同一份代码构建，仅打包通道不同** —— 比「两侧 sha 不同，大概是两次构建」的结论硬得多。

---

## 二、`scrollbar-color` 与 `::-webkit-scrollbar` 不能共存 —— 反向证明

> lead 原话：「这是方案的立命之本。验 dist 里 `scrollbar-color` 出现 0 次。」

`0 次` 只能证明**今天没写**，不能证明**写了会坏**。所以我在真实 1.7.2 进程里做了反向注入实验（`tests/qa-172-scrollbar-counterproof.mjs`）。

### 2.1 静态：dist 里 0 次

```
grep -o 'scrollbar-color' dist/assets/index-DmSVDwCs.css | wc -l  →  0
scrollbar-gutter  →  0
```

**更硬的一层：exe 内嵌的 CSS 与磁盘 dist CSS 逐字节一致**（sha256 `5ef040598278…`，149,448 B，通过 `fetch()` 在页面内取原始字节）。所以「我 grep 的那份文件」就是「用户双击 exe 后实际加载的那份」，中间无第二份。

### 2.2 动态：注入后究竟会发生什么

| 状态 | 真实渲染宽 | computed `width` | computed `radius` | computed `thumb` |
|---|---|---|---|---|
| 基线（1.7.2 官方） | **10px** | 10px | 5px | 55% 半透明 |
| 注入 `scrollbar-color: #888 transparent` | **15px** | 10px | 5px | 55% 半透明 |
| 移除注入 | 10px | 10px | 5px | 55% 半透明 |

**约束是真的。** 加一行 `scrollbar-color`，滚动条静默退回系统 15px 样式，hover/active 全部失效，**全程无任何报错、CSS 也不报无效**。

### 2.3 这一节挖到的额外发现（比原判据强得多）

> **`getComputedStyle` 对 `::-webkit-scrollbar-*` 会骗人。**
> 注入后实际渲染是 15px 系统条，但 `getComputedStyle(e,'::-webkit-scrollbar').width` 依然返回 `10px`，
> `.borderRadius` 依然 `5px`，`.backgroundColor` 依然 `55%` 半透明。
>
> **任何靠 computed 做断言的自动化测试都发现不了这个回归。**
> 这也是我额外做像素级采样（第五节）的原因 —— 颜色和宽度最终必须看像素。

工程师那份 `verify-scrollbar-172.mjs` 用的正是 computed 断言（`getComputedStyle(e,'::-webkit-scrollbar-thumb')`）。它今天的结论没错，但它**没有能力**发现这类回归。这条建议写进团队备忘。

### 2.4 边界澄清（避免过度归纳）

我第一次的对照组用了 `scrollbar-width: auto`，结论「没变化」—— 那不是产品特性，是 `auto` 本来就是默认值，等于没写。

真正的边界：**非 `auto` 值才会触发标准滚动条接管。**

| 注入 | 真实渲染宽 | 判定 |
|---|---|---|
| `scrollbar-width: auto` | 10px（不变） | no-op，等价没写 |
| `scrollbar-width: none` | 0px（条消失） | 确实接管，`::-webkit-scrollbar` 失效 |

所以注释里「一行 `scrollbar-color` 都不写」是对的，但完整约束应表述为
**「不写 `scrollbar-color`，也不写非 `auto` 的 `scrollbar-width`」**。见 P2-1。

---

## 三、十套主题滚动条色是否真的跟随

在**真实业务容器**（不是探针 div）上逐套切换，每次先 `Input.dispatchMouseEvent` 移走指针（避免读到 `:hover` 的 78%）：

| 主题 | `--text-muted` | `--bg-editor` | computed thumb | computed 宽 |
|---|---|---|---|---|
| default | `#9a9185` | `#fbf9f4` | `srgb 0.6039 0.5686 0.5216 / 0.55` | 10px |
| porcelain | `#7c8494` | `#fbfcfd` | `srgb 0.4863 0.5176 0.5804 / 0.55` | 10px |
| xuan-paper | `#8a7b66` | `#fbf8f1` | `srgb 0.5412 0.4824 0.4 / 0.55` | 10px |
| celadon | `#768b78` | `#f7faf7` | `srgb 0.4627 0.5451 0.4706 / 0.55` | 10px |
| frost-dawn | `#788a9d` | `#f8fbfe` | `srgb 0.4706 0.5412 0.6157 / 0.55` | 10px |
| warm-note | `#948367` | `#fff7e0` | `srgb 0.5804 0.5137 0.4039 / 0.55` | 10px |
| graphite | `#8b909b` | `#1b1d20` | `srgb 0.5451 0.5647 0.6078 / 0.55` | 10px |
| **black-crystal** | `#858585` | `#030303` | `srgb 0.5216 0.5216 0.5216 / 0.55` | 10px |
| deep-night | `#8593a6` | `#0c1219` | `srgb 0.5216 0.5765 0.6510 / 0.55` | 10px |
| **candle-night** | `#978a76` | `#17120d` | `srgb 0.5922 0.5412 0.4627 / 0.55` | 10px |

**10/10 两两不同** → 确实读变量，不是写死。

### 3.1 lead 点名的两套（`--text-muted` 与底色最接近）

按 `color-mix(in srgb, muted 55%, transparent)` 叠在 `--bg-editor` 上算合成色，再算 WCAG 对比度：

| 主题 | muted | 底色 | 合成色 | 对比度 | 判定 |
|---|---|---|---|---|---|
| **black-crystal** | `#858585` | `#030303` | `rgb(75,75,75)` | **2.35 : 1** | ✅ 明显可见 |
| **candle-night** | `#978a76` | `#17120d` | `rgb(93,84,71)` | **2.51 : 1** | ✅ 明显可见 |
| graphite | `#8b909b` | `#1b1d20` | `rgb(89,92,100)` | 2.53 : 1 | ✅ |
| deep-night | `#8593a6` | `#0c1219` | `rgb(79,89,103)` | 2.64 : 1 | ✅ |
| default（最浅） | `#9a9185` | `#fbf9f4` | `rgb(198,192,183)` | 1.72 : 1 | ✅ 可辨 |

**像素级复核**（5× 渲染，取 thumb 内部行的实际 RGB，不是 computed）：

| 主题 | 底色像素 | thumb 像素 | 亮度 |
|---|---|---|---|
| black-crystal | `rgb(3,3,3)` | `rgb(74,74,74)` | 74.0 vs 3.0 ✅ |
| candle-night | `rgb(23,18,13)` | `rgb(93,84,71)` | 85.0 vs 18.7 ✅ |
| default | `rgb(251,249,244)` | `rgb(198,192,183)` | ✅ |
| deep-night | `rgb(12,18,25)` | `rgb(78,89,102)` | ✅ |

→ **lead 担心的两套都不隐形，像素证实。**

---

## 四、顶栏与标签栏的隐藏规则没被破坏

### 4.1 顺序正确（关键 —— 覆盖必须在全局之后）

exe 内嵌 CSS 里的字符位置：

```
全局 ::-webkit-scrollbar-thumb{   @ 40691
.top-toolbar::-webkit-scrollbar{  @ 45844   ← 在全局之后 ✅
.tab-strip::-webkit-scrollbar{   @ 120075   ← 在全局之后 ✅
```

CSS 是同级特异性下后定义者胜，顺序若被后来的改动打乱，`display:none` 就失效。**已实测顺序无恙。**

### 4.2 实测生效

```
.top-toolbar: 条宽=0px  ::-webkit-scrollbar display=none  overflow-x=auto  会溢出=false
.tab-strip:   条宽=0px  ::-webkit-scrollbar display=none  overflow-x=auto  会溢出=false
```

### 4.3 静态穷举：全应用「让滚动条消失」一共只有 2 处

```
dist CSS: ::-webkit-scrollbar{display:none} × 2   →  .top-toolbar / .tab-strip
          scrollbar-width:none × 2               →  同上两处
          scrollbar-color × 0
```

**没有第三处偷偷把滚动条藏掉。** 这比抽样强：数得清就是彻底证明。

---

## 五、全应用可滚动区域

### 5.1 先收紧判据（第一版我判错过两次，都记下来）

1. 用 `offsetWidth - clientWidth` 判宽度 → 本机 `DPR=1.25`，CSS `10px` 落到物理像素取整后读到 `9`。**不是产品少给 1px**，是测量口径错。
2. 用「有滚动条宽度」判存在 → `.top-toolbar` 有 `border-bottom:1px`，`offsetHeight - clientHeight = 1` 被当成「1px 滚动条」。**必须减边框。**

修正后：**宽度读 computed `::-webkit-scrollbar`（不受 DPR 影响），存在性用 `overflow` + `scrollHeight > clientHeight`。**

### 5.2 逐个打开面板后读伪元素（7/10 打开成功）

| 面板 | 选择器 | computed 宽 | display | 圆角 |
|---|---|---|---|---|
| 正文 | `.editor-content` | 10px | block | 5px |
| 左栏目录 | `.tree-list` | 10px | inline | 5px |
| 查找替换 | `.find-replace` | 10px | block | 5px |
| 一致性检查 | `.cons-body` | 10px | inline | 5px |
| 设置内容区 | `.tw-settings-content` | 10px | inline | 5px |
| 设置导航 | `.tw-settings-nav` | 10px | block | 5px |
| 双栏对照 | `.cp-body` | 10px | block | 5px |

导出 / 成稿预览 3 个当次未渲染，**不参与判定** —— 不拿「没打开」冒充「验过了」。

### 5.3 真实出条的容器

```
tree-list      computed=10px  净占位=9px  radius=5px   ← 9px 是 DPR 1.25 取整，非缺陷
editor-content computed=10px  净占位=9px  radius=5px
```

### 5.4 三类风险逐一排除

- **「滚动条不见了」**：全文仅 2 处 `display:none`，都是设计要隐藏的顶栏/标签栏 ✅
- **「双滚动条」**：父子同时可滚且都出条 = **0 处** ✅
- **「空条」**（条在但内容不可滚）= **0 处** ✅

### 5.5 独立窗（脑图窗）也吃到了

独立窗是另一个 WebView2 page target，共用同一份 CSS 但**独立加载**，必须单独取证：

```
脑图窗: 样式表=["index-DmSVDwCs.css"]  computed=10px  display=inline  radius=5px  scrollbar-color=0
```

---

## 六、像素级取证（5× 渲染，逐像素，不是 computed）

`tests/qa-172-scrollbar-pixel.mjs`。ASCII 渲染的 thumb 右侧轮廓（`black-crystal`，每字符 = 1 物理像素）：

```
    55555555556666666666777777777788888888889999999999
 10 .........:++++++++++++++++++++++++++++++++++++:...   ← y=10 两端内收
 11 .........++++++++++++++++++++++++++++++++++++++...
 12 ........++++++++++++++++++++++++++++++++++++++++..
 13 .......:++++++++++++++++++++++++++++++++++++++++:.
 14 .......++++++++++++++++++++++++++++++++++++++++++.
 15 ......:++++++++++++++++++++++++++++++++++++++++++:
 16 ......+++++++++++++++++++++++++++++++++++++++++++..
 17 .....:+++++++++++++++++++++++++++++++++++++++++++..
 18 .....+++++++++++++++++++++++++++++++++++++++++++++.
 19 .....+++++++++++++++++++++++++++++++++++++++++++++.
 20 ....:+++++++++++++++++++++++++++++++++++++++++++++.
 22 ....++++++++++++++++++++++++++++++++++++++++++++++.
 30 ....++++++++++++++++++++++++++++++++++++++++++++++.
```

左边缘逐行内收：`y=10` 从 x≈159 起，`y=30` 从 x≈154 起 —— **5px 圆角的圆弧清晰可见**。

逐行条宽（物理像素 + CSS 折算）：

```
y=0     0     （圆角外）
y=14   44     （8.8 CSS px，圆角收窄）
y=19   46     （9.2 CSS px，正常宽度）
y=129  45     （9.0，下端圆角开始）
y=134   0     （thumb 结束）
```

> 实测恒为 `9.2px` 而非 `10px`：截图右边界按 `width: rect.w` 取整裁掉半个物理像素，属测量误差，非产品偏差。容差 ±1。

---

## 七、与 1.7.1 并排对比（用户视角「改好了没」）

同一套 DOM（同尺寸、同内容、同背景变量），分别跑 1.7.1 与 1.7.2 正式包（`tests/qa-172-scrollbar-vs-171.mjs`）：

| 主题 | 版本 | 条宽 | 顶部 / 中段宽 | thumb 像素 |
|---|---|---|---|---|
| default | 1.7.1 | **15.2px** | 76 / 76（无圆角） | `rgb(252,252,252)` 系统白 |
| default | 1.7.2 | **9.6px** | 0 / 48（有圆角） | `rgb(198,192,183)` 主题灰 |
| black-crystal | 1.7.1 | **15.2px** | 76 / 76（无圆角） | `rgb(252,252,252)` ← 纯黑底上刺眼白条 |
| black-crystal | 1.7.2 | **9.6px** | 0 / 48（有圆角） | `rgb(74,74,74)` 深灰 |

**这组数字直接对应用户的原始抱怨**——「15px 宽、直角、在四套深色主题里更刺眼」：
实测 `black-crystal` 下 1.7.1 的条是 `rgb(252,252,252)` 纯白，1.7.2 是 `rgb(74,74,74)`。**诉求被解决了。**

对比图：`tests/artifacts/scrollbar-compare-default.png`、`tests/artifacts/scrollbar-compare-black-crystal.png`（左 1.7.1 / 右 1.7.2）。

---

## 八、「仅此一项改动」这个声明是真的吗

`使用说明.txt` 与 CHANGELOG 都写了「本版只改一处：滚动条。其余与 1.7.1 完全相同」。
这是给用户的承诺，必须自己拉两个 exe 的资源 diff（`tests/qa-172-only-scrollbar-change.mjs`）：

| 资源 | 1.7.1 | 1.7.2 | 结论 |
|---|---|---|---|
| CSS | `index-ELww2Opi.css` 148,965 B sha=`737cd49d85a0d9d9…` | `index-DmSVDwCs.css` 149,448 B sha=`5ef040598278ed5c…` | 差 483 B，**差异全部落在 7 个滚动条规则块内** |
| JS | `index-Cb2YE8sO.js` 1,451,655 B sha=`d87e457ec2b22842…` | `index-B2puRvzV.js` 1,451,655 B sha=`d87e457ec2b22842…` | **逐字节完全相同** |

CSS 的 7 个差异块（完整列出，无一例外）：

```
+ ::-webkit-scrollbar{width:10px;height:10px}
+ ::-webkit-scrollbar-track{background:transparent}
+ ::-webkit-scrollbar-thumb{background-color:color-mix(in srgb,var(--text-muted) 55%,transparent);border-radius:5px}
+ ::-webkit-scrollbar-thumb:hover{background-color:color-mix(in srgb,var(--text-muted) 78%,transparent)}
+ ::-webkit-scrollbar-thumb:active{background-color:var(--text-muted)}
+ ::-webkit-scrollbar-corner{background:transparent}
+ ::-webkit-scrollbar-button{display:none;width:0;height:0}
```

**除这 7 块外，两版 CSS 一字不差；JS 一个字节没变。**

> **JS 文件名变了但内容没变** —— 不是矛盾。Vite 计算 JS 文件名 hash 时把「入口模块引用的 CSS」也算进图里，CSS 一变 JS 文件名跟着变。
> 附录 A 中工程师的「还原 CSS 后 JS 精确回到 `Cb2YE8sO`」与该机制一致，**独立核实无误**。

→ 「仅此一项改动」**完全成立**，且比工程师的表述更强：JS 层面是「零改动」而不是「hash 回到原值」。

---

## 九、产物内参核对

| 产物 | lead 报的数 | 我实测 | 一致 |
|---|---|---|---|
| `TaleWeaver-Setup-1.7.2.exe` | 5,745,145 B / `96af2941af4e7b37…` | 同 | ✅ |
| `TaleWeaver-Portable-1.7.2.zip` | 7,516,044 B / `fa38455dbcd00bd6…` | 同 | ✅ |
| `portable-1.7.2/TaleWeaver.exe` | 19,212,800 B / `1a95ef3e3a3a38f6…` | 同 | ✅ |
| `使用说明.txt` | 8,286 B | 8,286 B / `91bf08aeda…` | ✅ |
| zip 内文件数 | 2 | 2 | ✅ |
| zip 中文名 UTF-8 flag | 已置位 | `使用说明.txt` flag_bits=`0x0800`（bit 11 = 1）✅ | ✅ |
| dist | `index-B2puRvzV.js` + `index-DmSVDwCs.css` + `index.html` | 同 | ✅ |
| NSIS 载荷 | （未报） | 7 文件 19,313,534 B | — |

补充：`zipfile.testzip()` → **CRC 全部通过**；`package.json` / `Cargo.toml` / `tauri.conf.json` 三处版本号均为 `1.7.2`。

---

## 十、问题清单

### P2-1（表述建议，非缺陷）：注释里的约束表述不完整

**位置**：`src/styles.css:639-644`

**现状**只点了 `scrollbar-color`。但实测 `scrollbar-width` 的非 `auto` 值同样会接管（`none` → 条消失，`thin` → 宽度恰好也是 10px 但样式全失）。后来人可能觉得「那我写 `scrollbar-width: thin` 也行」，然后踩同一个坑。

**建议措辞**（可以不改，但改了这一句能省下一个人半天）：

> 「不写 `scrollbar-color`，也不写非 `auto` 的 `scrollbar-width`。二者任一出现都会让 `::-webkit-scrollbar-*` 失效（退回系统 15px 或直接消失），**且 `getComputedStyle` 仍会返回正确值 —— computed 断言发现不了，只能看像素**。」

「computed 会骗人」这半句比什么都重要，见 2.3。

### P3-1（可选）：`::-webkit-scrollbar-track{background:transparent}` 在浅色主题下轨道不可见

`default` 下轨道与容器底色完全相同（都是 `rgb(251,249,244)`），视觉上只有 thumb 浮动。这与「克制」的设计意图一致，但用户拖到长文档底部时可能找不到轨道边界。

不是缺陷，只是记录：**若以后用户反馈「不知道能拖多远」，加一条极淡的 track 底色即可，不必改 thumb。**

### P3-2（可选）：`::-webkit-scrollbar-button{display:none}` 的 `width:0;height:0` 冗余

`display:none` 已足够，后两行不起作用。不造成问题，纯属多写两行。

### P3-3（记录）：实测宽度恒为 `9.2px` 略小于 `10px`

**根因**：截图 clip 按 `width: rect.w` 取整，右边界裁掉半个物理像素。**不是产品偏差** —— computed 是 `10px`，`offsetWidth-clientWidth` 在 DPR=1.25 下读 `9`（取整），三者自洽。

记在这里，免得后来人拿 `9.2` 当证据说「没做到 10px」。

---

## 十一、测试脚本与日志

| 脚本 | 用途 | 日志 |
|---|---|---|
| `tests/qa-172-keyaudit-independent.mjs` | 五层密钥审计（10 编码 + 全仓 env 穷举） | `tests/logs/qa-172-keyaudit-independent.log` |
| `tests/qa-172-scrollbar-independent.mjs` | 主验收（exe 身份 / 主题 / 隐藏规则 / 全应用） | `tests/logs/qa-172-scrollbar-independent.log` |
| `tests/qa-172-scrollbar-counterproof.mjs` | **反向证明** `scrollbar-color` 约束 | `tests/logs/qa-172-scrollbar-counterproof.log` |
| `tests/qa-172-scrollbar-pixel.mjs` | 像素级宽度 / 圆角 / 颜色 | `tests/logs/qa-172-scrollbar-pixel.log` |
| `tests/qa-172-scrollbar-vs-171.mjs` | 1.7.1 vs 1.7.2 并排对比 | `tests/logs/qa-172-scrollbar-vs-171.log` |
| `tests/qa-172-only-scrollbar-change.mjs` | 「仅此一项改动」归因 | `tests/logs/qa-172-only-scrollbar-change.log` |
| `tests/probe-172-barwidth.mjs` | 条宽口径排障探针 | （一次性） |

**所有实机脚本双隔离**：`TALEWEAVER_DATA_DIR` + `WEBVIEW2_USER_DATA_FOLDER` 同时指向 `mkdtemp` 临时目录，退出后 `rmSync` 清理。**未触碰本机真实作品库。**

产物图：`tests/artifacts/scrollbar-172-pixel-{default,black-crystal,candle-night,deep-night,radius}.png`、`tests/artifacts/scrollbar-compare-{default,black-crystal}.png`。

---

## 十二、我在本轮判错并修正的 5 处（留档，供后来人避坑）

这 5 个坑每个都会让人得出**假结论**，值得写下来 —— 不是为了自我批评。

| # | 我的错 | 后果 | 正解 |
|---|---|---|---|
| 1 | 用 `offsetWidth-clientWidth` 判条宽 | 本机 DPR=1.25 → 读到 `9px`，误报「产品少给 1px」 | 宽度读 computed `::-webkit-scrollbar` |
| 2 | 未减 border 就判「有滚动条」 | `.top-toolbar` 的 `border-bottom:1px` 被当成 1px 滚动条 | `offset差 - border` |
| 3 | 鼠标停在滚动条上时采样 thumb 色 | 读到 `:hover` 的 `78%`，误报「十套主题有一套不是 55%」 | 采样前 `Input.dispatchMouseEvent` 移走指针 |
| 4 | 用 `body.click()` 清浮层 | 落到第一个 `.tb`（字体排版），弹层打开污染后续所有探测 | 按 `Escape` + 点 `.tw-icon-btn[title="关闭"]` |
| 5 | 采样行取 `img.height/2` | thumb 只占容器高 1/10，中段落在 track 上 → 误判「滚动条宽 0」 | 算 thumb 实际高度，取顶部 45% 处 |

第 5 条尤其值得记：**它让「滚动条根本不存在」这个假结论看起来完全合理**（像素图里确实一条都扫不到）。若没多看一眼缩略图尺寸，我就会把 1.7.2 判成「滚动条没生效」打回。

---

## 十三、放行建议

**放行。**

- 用户诉求（滚动条太丑 / 要跟配色主题挂钩 / 拖动不加粗）**逐条被像素级证据支持**
- 「仅此一项改动」的承诺 **经两个 exe 的资源 diff 完全证实**（JS 零改动，CSS 只有 7 个滚动条规则块）
- 五层密钥审计 **0 命中**，且比上一版更严（10 编码 + zip 本身 + 全仓 `env::var` 穷举）
- 唯一 P2 是**注释表述**，不影响行为；P3 三条都是可选改进

**建议 lead 做一件事**：把「`getComputedStyle` 对 `::-webkit-scrollbar-*` 会骗人，必须看像素」写进团队备忘（`CLAUDE.md` 或等价位置）。这是本轮最有复用价值的发现 —— 以后任何人改滚动条样式，只跑 computed 断言的测试都会给出**假绿**。

---

# 附录 A · 工程师原版出包审计记录（未删改，供对照）

> 以下内容为 `release-172-audit.md` 原有内容，由实现方（工程师）撰写。QA 未修改一字，保留以证明两份独立证据一致。

# 1.7.2 出包审计（滚动条重做）

日期：2026-12-10　版本：**1.7.2**　触发：用户指令「滚动条太丑，优化一下，看能不能跟配色主题挂钩」→「用 A 不加粗」

## 一、改动范围

**单文件、纯 CSS 层**：`src/styles.css` 新增 44 行滚动条样式块。无 TS / Rust 改动。

| 项 | 改前（系统默认） | 改后（方案 A） |
| --- | --- | --- |
| 宽度 | 15px | **10px** |
| 圆角 | 直角 | **5px** |
| 颜色来源 | 系统固定灰白 | **`--text-muted` 55% 半透明**，十套主题自动跟随 |
| 悬停 | 系统自带 | `--text-muted` 78% |
| 拖动中 | 系统自带 | `--text-muted` 实色，**不加粗** |
| 两端箭头块 | 系统默认 | 显式 `display:none` |

## 二、为什么只用 `::-webkit-scrollbar`

这是本方案的**立命之本**，单独成节记录。实测（`tests/logs/diag-scrollbar-api.log`）：

| 写法 | 实测滚动条宽度 |
| --- | --- |
| 默认（无任何自定义） | 15px |
| `::-webkit-scrollbar { width: 10px }` | **10px** ✅ |
| `scrollbar-width: thin` | 10px ✅ |
| 两者同时写 | 10px（`::-webkit-scrollbar` 胜） |
| **`scrollbar-color` + `::-webkit-scrollbar`（不写 width）** | **15px，宽度失效** ⚠️ |

结论：`scrollbar-color` 一旦引入，会让 `::-webkit-scrollbar` 的 `width` 失效、滚动条退回 15px，且 hover / active 全部失灵，而**不报任何错**。因此本版**一行 `scrollbar-color` 都不写**。

伪类验证（`tests/logs/diag-scrollbar-pseudo.log`）：`:hover` 匹配 true、`:active` 匹配 true、拖动后 `scrollTop` 从 0 → 385.6，交互链路正常。

## 三、产物清单与校验和

```
TaleWeaver-Setup-1.7.2.exe      5,745,145  96af2941af4e7b3787aef326b166f2e69f824adb505cb255c71f927de32d05ea
TaleWeaver-Portable-1.7.2.zip   7,516,044  fa38455dbcd00bd6c67dca548c99ae95601a10b1c24e60f247286f2181bcdc27
portable-1.7.2/TaleWeaver.exe  19,212,800  1a95ef3e3a3a38f654d3a415fc9eb4ae8867bd0a6af43ff3244b56995d273ca0
使用说明.txt                        8,286  （UTF-8，中文名 zip flag 已置位）
dist: index-B2puRvzV.js + index-DmSVDwCs.css + index.html
```

Portable zip 含且仅含 `TaleWeaver.exe` + `使用说明.txt` 两个文件。

## 四、产物哈希变化已查清（不是污染）

前端产物文件名与 1.7.1 不同（`Cb2YE8sO`/`ELww2Opi` → `B2puRvzV`/`DmSVDwCs`），但 **JS 字节数完全一致（1,451,655）**——这在只看哈希时是可疑信号，已逐步查清：

1. **构建确定性验证**：同一份源码连续构建两次，JS 与 CSS 均**逐字节相同**。排除随机性。
2. **反向验证**：把新增的滚动条 CSS 块移除后重建，JS 哈希**精确回到 `Cb2YE8sO`**，与 1.7.1 完全一致；加回则变回 `B2puRvzV`。
3. 结论：**JS 哈希由 CSS 内容驱动**（Vite 的 chunk 哈希牵连行为），没有第三方改动混入。体积相同、内容不同由此解释。

`src/` 目录下除 `styles.css` 外，无任何文件在 1.7.1 构建（12-09 23:46）之后被修改 —— 已按 mtime 全量核对。

## 五、五层密钥审计（`tests/audit-key-172.mjs`，日志 `tests/logs/audit-key-172.log`）

**结论：五层全部 0 命中，放行。**

| 层 | 内容 | 结果 |
| --- | --- | --- |
| L1 | 源码 92 个文件（`src` + `src-tauri/src` + 配置） | 真实 key 0 ✅ |
| L2 | dist 3 个文件 | 真实 key 0、有效 `sk-` 0（`desk-*` / `mask-*` 伪命中已剔除）✅ |
| L3 | 双包二进制 | 真实 key 0、有效 `sk-` 0、`DEEPSEEK_API_KEY` 字符串 0 ✅ |
| L4 | **NSIS 真解包（7-Zip 26.01）** | 7 文件 19,313,534 B，逐文件 0 ✅ |
| L5 | 数据层注入源 `service.rs:70` | 受 `cfg!(debug_assertions)` 门控，release 恒 `None` ✅ |

L4 明细（`7z l` 报 `Type=Nsis / Method=LZMA:23 / SubType=NSIS-3 Unicode`）：

```
$PLUGINSDIR\modern-wizard.bmp      26,494 ✅
$PLUGINSDIR\nsDialogs.dll           9,728 ✅
$PLUGINSDIR\NSISdl.dll             15,360 ✅
$PLUGINSDIR\nsis_tauri_utils.dll   29,184 ✅
$PLUGINSDIR\StartMenu.dll           7,680 ✅
$PLUGINSDIR\System.dll             12,288 ✅
TaleWeaver.exe                 19,212,800 ✅
合计 7 个文件 19,313,534 B
```

取证方法：真实 key 从 `.env` 读出（35 字符），做 **6 种编码**（ASCII / UTF-16LE / UTF-16BE / base64 / 前 20 / 后 20）逐文件比对，而非只扫 `sk-` 前缀——后者既会漏（key 可能不以 `sk-` 开头）又会误报（`desk-window`）。

## 六、实机运行时核验（`tests/verify-scrollbar-172.mjs`，日志 `tests/logs/verify-scrollbar-172.log`）

直接启动 `release/portable-1.7.2/TaleWeaver.exe`，**不注入任何测试样式**，只读真实加载的 CSSOM 与实际渲染像素。20 项全绿：

- 应用版本 `1.7.2`
- 包内确实存在 7 条 `::-webkit-scrollbar` 规则（不是只存在于源码）
- 宽度 10px、圆角 5px、常态 55% / 悬停 78% / 拖动实色 —— 逐条从 CSSOM 读出原文核对
- **十套主题逐个切换，10/10 宽度均 10px、均 55% 半透明、thumb 色两两不同**（证明跟随主题而非写死）

像素采样（`tests/artifacts/scrollbar-172-default.png` / `-deep-night.png`，DPI 125%）：

| 主题 | thumb 中心实测 | 手算 55% 混合 | 结论 |
| --- | --- | --- | --- |
| default | `#c6c0b7` | `#9a9185`×0.55 + `#fbf9f4`×0.45 = (197.7,191.8,183.0) = `#c6c0b7` | 完全吻合 |
| deep-night | `#4e5966` | `#8593a6`×0.55 + `#0c1219`×0.45 ≈ (77.9,86.6,95.5) | 差 1（舍入） |

圆角实证：滚动条横向占 12 设备像素，两端各有一列抗锯齿过渡色（`#d0cbc3` / `#424b58`），正是 5px 圆角在该 DPI 下的表现。

thumb 与底色对比度：default 1.72:1、graphite 2.53:1、black-crystal 2.35:1、deep-night 2.64:1、candle-night 2.51:1 —— 全部可辨，无一套沦为隐形。

## 七、保留未动的两条覆盖

`.top-toolbar::-webkit-scrollbar` 与 `.tab-strip::-webkit-scrollbar` 仍为 `display: none`（分别位于 `styles.css` 顶栏与标签栏两节）。这两处是"兜底横向滚动但不显示滚动条"的设计，全局规则在其之前定义，覆盖关系正确。已在 CSSOM 核实两条规则同时存在。

## 八、待人工复核

1. **真人观感**：十套主题下滚动条的实际手感，重点 `black-crystal`（纯黑底 + `#858585`）与 `candle-night`（暖褐底 + `#978a76`）两套，其 `--text-muted` 与底色最接近。
2. **面板内滚动条**：右栏面板宽度可拖拽，窄至最小宽时滚动条是否挤占内容。
3. 拖动中不加粗已按用户指令实现，但"变实色"是否足够明显，需真人判断。

---

# 附录 B · 两份证据的差异对照

| 事项 | 工程师记录 | 我实测 | 一致性 |
|---|---|---|---|
| 五层密钥命中 | 0 | 0 | ✅ |
| L1 源码文件数 | 92 | **96**（我多扫了 `src-tauri/` 的 toml/json 与 `package.json`） | 口径差异，非冲突 |
| L4 载荷 | 7 文件 19,313,534 B | 同 | ✅ |
| 十套主题两两不同 | 10/10 | 10/10 | ✅ |
| black-crystal 对比度 | 2.35:1 | 2.35:1 | ✅ |
| candle-night 对比度 | 2.51:1 | 2.51:1 | ✅ |
| default 对比度 | 1.72:1 | 1.72:1 | ✅ |
| 「JS 哈希由 CSS 驱动」 | 结论正确（反向重建验证） | **更强**：两版 JS 逐字节完全相同 | ✅ 且更硬 |
| `scrollbar-color` 会毁掉方案 | 已验证为真 | 已验证为真，**并发现 computed 会骗人** | ✅ 且有新增证据 |
| 待人工复核 3 项 | 列出 | 我用像素+对比度覆盖了 1、3 两项，第 2 项（面板窄宽挤压）**未验**，见下 | ⚠ 见下 |

**附录 A 第 8 节第 2 条「面板宽度拖到最窄时滚动条是否挤占内容」我未验** ——
这是真实存在但与本版改动无关的既有风险（10px 比 15px 更省空间，改动方向上只会改善不会恶化）。
如果 lead 要求补，我另开一次带面板拖拽的实机测试，本轮不阻塞放行。