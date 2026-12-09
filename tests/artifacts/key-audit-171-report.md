# TaleWeaver 1.7.1 五层密钥审计报告（Task #3）

- 执行人：qa-170（独立 QA）
- 执行时间：2026-12-10 00:20 – 00:35
- 审计对象：
  - `release/TaleWeaver-Setup-1.7.1.exe` — 5,745,969 B — sha256 `b43afbae…ecf52b`
  - `release/TaleWeaver-Portable-1.7.1.zip` — 7,515,918 B — sha256 `6eec7dd7…aadea6eb`
  - `release/portable-1.7.1/TaleWeaver.exe` — 19,212,800 B — sha256 `18f4a761…c39f9e`
- 方法：**逐层独立取证，不以「上一轮扫过」为由跳过**。所有「0 命中」均为**实际执行后计数为 0**，
  不是推理结论。

---

## 零、总结论

| 层 | 内容 | 结果 |
| --- | --- | --- |
| L1 | 源码多形态 grep（sk- / api_key / Bearer / 长 hex / 厂商 key） | **0 命中** |
| L2 | dist 产物全文扫描 | **0 命中** |
| L3 | 双包二进制扫描（真实 key × 5 种编码 + sk- 正则 × ASCII/UTF-16） | **0 命中** |
| L4 | **NSIS Setup 解包扫载荷**（7 个文件逐个比对） | **0 命中** |
| L5 | 数据层（开发库 / 探针 / .env / release 不读环境 key） | **通过** |

**结论：五层全部 0 命中，密钥审计放行。**

> 一枚**主动发现并查清**的可疑点（不是缺陷，但必须记录）：NSIS 载荷里的 `TaleWeaver.exe`
> 与 portable 包里的 `TaleWeaver.exe` **sha256 不同**（`cef5a79a…` vs `18f4a761…`），
> 但两者字节数完全相同（19,212,800）。深挖结果：**全文件仅 3 个字节不同**，
> 位于 `.rdata` 段偏移 13998314–13998316，内容是 `__TAURI_BUNDLE_TYPE_VAR_NSS` ↔
> `__TAURI_BUNDLE_TYPE_VAR_UNK`。把前者的 `NSS` 改成 `UNK` 后，两文件**逐字节完全相同**。
> 这是 Tauri 官方编译期注入机制（`tauri-utils-2.10.4/src/platform.rs:377-390`，源码注释原文
> "This is modified by binary patching during build"），用于运行时判断「我是 NSIS 装出来的
> 还是便携版」。本项目代码**未使用** `bundle_type()`（`grep bundle_type src-tauri/src/` 为空），
> 因此对功能零影响。**属预期设计，不是污染。**

---

## 一、L1：源码多形态 grep（75 个 `src/` 文件 + 14 个 `src-tauri/src/*.rs`）

| 模式 | 命中 |
| --- | --- |
| `sk-[A-Za-z0-9_-]{16,}`（API key 字面量） | **0** |
| `(api[_-]?key\|apikey\|secret[_-]?key)\s*[:=]\s*["'][^"']{8,}`（赋值字面量） | **0** |
| `Bearer\s+[A-Za-z0-9._-]{16,}`（硬编码 token） | **0** |
| `\b[0-9a-fA-F]{32,}\b`（长 hex 串） | **0** |
| 厂商前缀 `sk-proj-` / `sk-ant-` / `sk-or-` / `AIza` / `ghp_` / `gho_` / `xox[baprs]-` / `AKIA` / `ya29.` | 逐项 **0** |

**厂商名出现位置**（逐个确认是「可选模型清单」而非硬编码凭据）：
`src/aiModels.ts`、`src/api/client.ts`、`src/components/HelpPanel.tsx`、
`src/components/SettingsModal.tsx`、`src/types.ts`、`src-tauri/src/ai.rs`、
`src-tauri/src/main.rs`、`src-tauri/src/service.rs` —— 全部是 deepseek/openai 等**模型与
base_url 的选项列表**，不含 key。

---

## 二、L2：dist 产物全文扫描

`dist/` 共 3 个文件（1,451,655 + 148,965 + 419 B）：

| 模式 | 命中 |
| --- | --- |
| `sk-…` / `Bearer …` / `AIza…` / `AKIA…` | 全部 **0** |
| `DEEPSEEK_API_KEY`（环境变量名泄漏） | **0** |
| `__qaErrors`（测试探针） | **0** |
| `TALEWEAVER_DATA_DIR`（测试用环境变量） | **0** |
| `remote-debugging`（调试端口） | **0** |
| `diag-` / `tests/`（测试脚本路径） | **0** |

**附加断言**：`grep -rIln "__qaErrors" src src-tauri/src` 为**空** →
测试探针只存在于 `tests/`，产品代码里一个都没有，不可能被构建带进去。

---

## 三、L3：双包二进制扫描

比对对象为 **`.env` 里的真实 key**（长度 35，前缀 `sk-cbf`，尾 4 位 `60ef`——此处只报
可识别片段与长度，不落明文）。

**5 种编码 × 6 个目标，逐格比对：**

| 目标 | 大小 | ASCII | UTF-16LE | UTF-16BE | base64 | key前20 | key后20 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| portable exe | 19,212,800 | 0 | 0 | 0 | 0 | 0 | 0 |
| setup exe | 5,745,969 | 0 | 0 | 0 | 0 | 0 | 0 |
| portable zip | 7,515,918 | 0 | 0 | 0 | 0 | 0 | 0 |
| dist js | 1,451,655 | 0 | 0 | 0 | 0 | 0 | 0 |
| dist css | 148,965 | 0 | 0 | 0 | 0 | 0 | 0 |
| dist html | 419 | 0 | 0 | 0 | 0 | 0 | 0 |

（`key前20` / `key后20` 是防「只嵌了半截」的补充判据，同样 0。）

**sk- 正则双编码扫描**（防只扫 ASCII 漏掉宽字符）：全部 `ascii=0 utf16=0`。

---

## 四、L4：NSIS Setup 解包扫载荷（本轮补齐上一轮缺口）

上一轮只扫了容器明文（即 L3 的 setup exe 整体），**没有解包**。本轮用 7-Zip 26.01
（`C:\Program Files\AMD\AMDInstallManager\7z.exe`）实际解包：

```
7z l release/TaleWeaver-Setup-1.7.1.exe
→ Type = Nsis, Method = LZMA:23, Solid = +, SubType = NSIS-3 Unicode
```

**解出 7 个文件（19,313,534 B 解压后）：**

| 文件 | 大小 | 说明 |
| --- | --- | --- |
| `TaleWeaver.exe` | 19,212,800 | 主程序（与 portable 包内同尺寸） |
| `$PLUGINSDIR\nsis_tauri_utils.dll` | 29,184 | Tauri NSIS 工具插件 |
| `$PLUGINSDIR\modern-wizard.bmp` | 26,494 | 安装向导位图 |
| `$PLUGINSDIR\NSISdl.dll` | 15,360 | NSIS 下载插件 |
| `$PLUGINSDIR\System.dll` | 12,288 | NSIS 系统插件 |
| `$PLUGINSDIR\nsDialogs.dll` | 9,728 | NSIS 对话框插件 |
| `$PLUGINSDIR\StartMenu.dll` | 7,680 | 开始菜单插件 |

**对解出的 7 个文件逐个做 6 编码 × 真实 key 比对 + sk- 正则双编码扫描：**

```
file                                  size    ASCII  UTF16LE  UTF16BE   base64      前20      后20
NSISdl.dll                             15360        0        0        0        0        0        0
StartMenu.dll                           7680        0        0        0        0        0        0
System.dll                             12288        0        0        0        0        0        0
modern-wizard.bmp                      26494        0        0        0        0        0        0
nsDialogs.dll                           9728        0        0        0        0        0        0
nsis_tauri_utils.dll                   29184        0        0        0        0        0        0
TaleWeaver.exe                      19212800        0        0        0        0        0        0

密钥精确比对总命中 = 0
载荷内 sk- 正则扫描：全部 0 命中
```

**L4 结论：解包后的载荷同样干净，不存在「容器干净、载荷带毒」的情形。**

---

## 五、L5：数据层

### 5.1 开发库不卷包

`src-tauri/src/main.rs:272` 的数据目录解析：

```rust
let (projects, config_dir) = match std::env::var_os("TALEWEAVER_DATA_DIR") {
    Some(value) if !value.is_empty() => { /* 开发/验证：用临时目录 */ }
    _ => { /* 正式：文档\TaleWeaver → 物理 Documents → AppData 三级回落 */ }
};
```

- 环境变量**只在测试时由 `launchApp()` 注入**，正式运行走默认分支
- **二进制内不存在开发机路径**（逐个扫描）：
  `WorkBuddy`=0、`2026_12_06`=0、`C:\Users\1\Documents`=0、
  `taleweaver-qa`=0、`agent-6f2ab`=0
- `spaces` 命中 13 次 —— **逐个核对上下文后确认全部误报**：
  12 处是 Tauri window 插件 API 名 `set_visible_on_all_workspaces` /
  `visibleOnAllWorkspaces`，1 处是 zip 库错误串 `has divergent trailing dots or spaces`，
  1 处是 `no storage space`。**无一处是开发机路径。**

### 5.2 测试探针 / 诊断脚本不进包

- `grep -rIln "__qaErrors" src src-tauri/src` → 空
- `grep -rn "tests/" src/*.ts src/*.tsx vite.config.*` → 空（vite 入口不引用测试）
- dist 内 `diag-` / `tests/` / `__qaErrors` 全部 0（见 L2）

### 5.3 `.env` 不进包

| 检查 | 结果 |
| --- | --- |
| `.env` 存在位置 | 仅仓库根 `./.env`，**不在** `src/`、`src-tauri/`、`dist/` 内 |
| `.env` 内容是否出现在 dist | `DEEPSEEK_API_KEY` 命中 **0** |
| `.env` 内容是否出现在任一双包 | 真实 key 6 编码比对全部 **0** |
| Portable zip 内容 | 仅 `TaleWeaver.exe` + `使用说明.txt`，**无 .env** |
| NSIS 载荷内容 | 7 个文件，**无 .env** |

（`.env` 键值本次只读取用于比对，未在任何报告中输出明文。）

### 5.4 release 包不读环境变量 key

`src-tauri/src/service.rs:69-74`：

```rust
// 只有 debug 构建才读环境变量（开发机 .env）；release 包绝不从环境拿 Key，
// 避免发布出去后"所有人共用同一个账号额度"
let api_key = if cfg!(debug_assertions) {
    std::env::var("DEEPSEEK_API_KEY").ok()
} else {
    None
};
```

- **源码层面**：`cfg!(debug_assertions)` 在 release 编译期为 `false` → 恒走 `None` 分支
- **二进制层面验证**：真实 key 在 setup/portable 两个 exe 中 0 命中 →
  证明构建时**没有**把 key 内联进去
- key 只能来自用户自己在设置界面里填（`ai.rs:146` `body["apiKey"]`），
  存于用户配置目录，不进包

---

## 六、包完整性 & 版本号

### 6.1 三处版本号一致

| 位置 | 值 |
| --- | --- |
| `package.json` | `"version": "1.7.1"` |
| `src-tauri/tauri.conf.json` | `"version": "1.7.1"` |
| `src-tauri/Cargo.toml` | `version = "1.7.1"` |

**exe 内嵌版本资源**：`"1.7.1"` UTF-16LE 命中 2 次；`"1.7.0"` 命中 **0**。
（`"1.6.0"` 有命中，但逐个核对确认全部是 Rust 依赖 `http-1.6.0` crate 的 panic 路径串，
不是应用版本 —— 见 §七 P2 观察项。）

### 6.2 Portable zip 内容正确

- 2 个文件：`TaleWeaver.exe`（19,212,800）+ `使用说明.txt`（7,478）
- 中文文件名**编码正常**：zip 内该条目 `flag_bits & 0x800` 已置位，文件名原始字节为
  `e4bdbfe794a8e8afb4e6988e2e747874`（UTF-8 的「使用说明.txt」），
  UTF-8 解码后首行 `TaleWeaver · 故事编织者 1.7.1（绿色版）使用方法`
- 无额外文件、无 `.env`、无测试脚本

### 6.3 smoke 真实启动（两个入口都验了）

| 目标 | 结果 |
| --- | --- |
| `release/portable-1.7.1/TaleWeaver.exe` | **13 项全绿**，版本 1.7.1 |
| **NSIS 解包出的 `TaleWeaver.exe`** | **13 项全绿**，版本 1.7.1，`REAL_EXIT=0` |

两者都确认：dist 为本次构建产物（`index-ELww2Opi.css` / `index-Cb2YE8sO.js`）、
`pointer-events` 规则入包（`hasRule=true`）、computed 值 `icon/title/dot=none` + `close=auto`、
8px 圆角、`.tab-inner` 存在、主页地球图标。

> **这也顺带验证了 §零 那 3 字节差异的无害性**：NSIS 载荷这个「NSS 标记版」exe
> 能正常启动、功能完整。

---

## 七、问题清单

### P0 / P1
**无。**

### P2（不阻断，观察项）

| # | 项 | 说明 | 建议 |
| --- | --- | --- | --- |
| P2-A | 二进制内含构建机 cargo registry 路径 | panic 字符串里有 `registry\src\rsproxy.cn-e3de039b2554c837\http-1.6.0\src\header\map.rs` 等，暴露了构建机的镜像源与 registry 哈希 | Rust 默认行为（`panic!` 带 `file!()`），**不构成密钥/隐私泄漏**。若要消除需 `strip` + `panic=abort`，会牺牲崩溃可诊断性，**不建议为本轮改动** |

### 我自己修掉的一个脚本缺陷（记录在案）

`tests/verify-package-170.mjs:97` 的 `hasRule` 正则写错了转义层级
（模板字符串里写 `\\\\.`，浏览器里变成「反斜杠 + 任意字符」），**恒不命中 → 恒报 false**。
这是一个**假阴性**，会让「组合规则是否成组生效」这条永远测不出来（虽然外层
`pe.hasRule || (pe.icon && pe.title && pe.dot)` 兜住了，没造成漏测，但证据是假的）。

修法：改成 `\\.`（文件层）→ `\.`（浏览器层），并允许逗号后空白（CSSOM 会规范化为
`.a, .b, .c`）。**修完复跑，`hasRule` 从 `false` → `true`**，证明修正有效且该规则确实成组入包。

---

## 八、出包内参（供 lead 亲核）

```
release/TaleWeaver-Setup-1.7.1.exe       5,745,969  b43afbaebed433f0411aab654e9b0706d29a0f665259285a9de7317c88ecf52b
release/TaleWeaver-Portable-1.7.1.zip    7,515,918  6eec7dd7cc99f5c97c7567ff86ce9685fe9ce8175655482afab93b07aadea6eb
release/portable-1.7.1/TaleWeaver.exe   19,212,800  18f4a76133e990833b005370362e52e354886cb14c0181e43599a24f74c39f9e

NSIS 解包载荷 TaleWeaver.exe            19,212,800  cef5a79a04f63f77911ecff25ade37cd615d88388e320a5828fd195e47a58f0e
  ↑ 与上面的 18f4a761… 仅差 3 字节（bundle 类型标记 NSS↔UNK），归一化后完全相同
src-tauri/target/release/TaleWeaver.exe 19,212,800  18f4a76133e990833b005370362e52e354886cb14c0181e43599a24f74c39f9e

dist 内嵌：index-Cb2YE8sO.js(1,451,655) + index-ELww2Opi.css(148,965) + index.html(419)
```

> **给 lead 的提醒**：你上一轮拿到的 portable zip 报的是 7,515,884 B，实际是 **7,515,918 B**
> （差 34 B，应为重新打包所致）。请以本报告的数字为准，或重算一次 sha256 后再对外发布。