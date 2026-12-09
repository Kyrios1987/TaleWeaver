"""1.8.0 交付包洁净审计：确认包里不含任何测试数据、密钥、开发残留。

与 audit-key-172.mjs 的分工：
  · 那个只查「API Key 有没有漏」；
  · 这个查「包里有没有不该出去的东西」—— 测试样本、假作品、调试开关、
    源码映射、开发期文件、以及任何形似密钥/令牌的串。

判定原则：**宁可误报让我人工看，不可漏报让用户看到不该看的东西。**
所以分两档：FAIL（必须修，不能发）与 WARN（看一眼，确认无害即可）。

用法：python tests/audit-clean-180.py
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RELEASE = ROOT / "release"
SETUP = RELEASE / "TaleWeaver-Setup-1.8.0.exe"
PORTABLE_EXE = RELEASE / "portable-1.8.0" / "TaleWeaver.exe"
PORTABLE_ZIP = RELEASE / "TaleWeaver-Portable-1.8.0.zip"
DIST = ROOT / "dist"
SRC = ROOT / "src"

results: list[tuple[str, str, str]] = []  # (level, label, detail)
fails = 0
warns = 0


def add(level: str, label: str, detail: str = "") -> None:
    global fails, warns
    if level == "FAIL":
        fails += 1
    elif level == "WARN":
        warns += 1
    results.append((level, label, detail))


def p(*parts) -> Path:
    return ROOT.joinpath(*parts)


# ── 0. 交付物存在性 ────────────────────────────────────────
for f in (SETUP, PORTABLE_EXE, PORTABLE_ZIP):
    if not f.exists():
        add("FAIL", f"交付物缺失：{f.name}")
    else:
        add("OK", f"交付物存在：{f.name}", f"{f.stat().st_size:,} B")

# ── 1. 三个产物必须同源（防「本地绿、发出去旧代码」）──
# 判据：**穷举 exe 里所有 index-* 资源名，要求它是 dist 资源名集合的子集**。
# 不用黑名单：黑名单只能抓住「已知的旧哈希」，下次换了新哈希就漏。
# 而「集合包含」对任何历史版本都成立 —— 只要 exe 里的资源名不在当前 dist 里，就是不同源。
EXE_ASSET_RE = re.compile(rb"index-[A-Za-z0-9_-]{6,}\.(?:js|css)")
dist_names = {x.name for x in (DIST / "assets").glob("*") if x.is_file()}
if PORTABLE_EXE.exists():
    blob = PORTABLE_EXE.read_bytes()
    exe_names = {m.group().decode() for m in EXE_ASSET_RE.finditer(blob)}
    if not dist_names:
        add("FAIL", "dist/assets 为空", "前端没构建？")
    elif not exe_names:
        # ⚠️ 这一支必须有。否则「抽不到任何资源名」会被当成「没有多余资源」→ 又是一次假绿。
        # 风险场景：Tauri 改了内嵌格式（不再是明文的 index-xxxx），正则失效但没人知道。
        add("FAIL", "exe 里抽不到任何前端资源名", "内嵌格式变了？审计判据需重写，不能当作通过")
    elif not exe_names <= dist_names:
        add("FAIL", "exe 内嵌了非当前 dist 的资源", f"多出：{sorted(exe_names - dist_names)}")
    else:
        add("OK", "exe 内嵌资源集合 ⊆ dist", "、".join(sorted(exe_names)))

    # 内层 exe（NSIS 载荷里那个）单独再核一次资源集合 —— 它是用户装完真正跑的东西
    # 注意：**不能拿 sha256 相等做断言**。Setup 内层与 portable 的 exe 有 3 字节不同，
    # 是 Tauri 编译期写的 bundle type 常量（NSS vs UNK），其余 19,551,741 字节全同。
    # 所以判据只能是「资源名集合 ⊆ dist」，见下面 §2。

# ── 2. 解包 NSIS，逐文件查 ────────────────────────────────
seven = None
for cand in (
    r"C:/Program Files/AMD/AMDInstallManager/7z.exe",
    r"C:/Program Files/7-Zip/7z.exe",
    r"C:/Program Files (x86)/7-Zip/7z.exe",
):
    if Path(cand).exists():
        seven = cand
        break

work = Path(tempfile.mkdtemp(prefix="tw-audit-"))
nsis_files: list[Path] = []
# Setup 解出来的内层 exe，供 §4 的洁净扫描复用（用户装完真正跑的就是它）。
# ⚠️ 这里必须提到块外：`inner` 原来只在 §2 的 if 块里活着，§4 建扫描池时够不到，
# 于是「安装包查过了」实际只查了 LZMA 外壳（一个汉字都解不出来）。见 §4 注释。
inner_exe: Path | None = None
if seven and SETUP.exists():
    subprocess.run([seven, "x", str(SETUP), f"-o{work}", "-y"], capture_output=True)
    nsis_files = [x for x in work.rglob("*") if x.is_file()]
    if not nsis_files:
        add("FAIL", "NSIS 解包为空", "无法核对载荷内容")
    else:
        add("OK", f"NSIS 载荷解出 {len(nsis_files)} 个文件", "、".join(sorted(x.name for x in nsis_files)))
        # 白名单：只允许安装器自身组件 + 程序本体
        allowed = {"TaleWeaver.exe", "nsis_tauri_utils.dll", "modern-wizard.bmp",
                   "nsDialogs.dll", "NSISdl.dll", "StartMenu.dll", "System.dll"}
        extra = [x.name for x in nsis_files if x.name not in allowed and not x.name.startswith("uninstall")]
        if extra:
            add("FAIL", "NSIS 载荷里有白名单外的文件", str(extra))
        else:
            add("OK", "NSIS 载荷文件全在白名单内")

        # 内层 exe 的资源集合必须 ⊆ dist（这才是用户装完真正跑的那个）
        inner = next((x for x in nsis_files if x.name == "TaleWeaver.exe"), None)
        if inner is None:
            add("FAIL", "NSIS 载荷里没有 TaleWeaver.exe", "安装完跑什么？")
        else:
            inner_exe = inner
            inner_names = {m.group().decode() for m in EXE_ASSET_RE.finditer(inner.read_bytes())}
            if not inner_names:
                add("FAIL", "Setup 内层 exe 抽不到前端资源名", "内嵌格式变了？判据需重写")
            elif not inner_names <= dist_names:
                add("FAIL", "Setup 内层 exe 内嵌了非当前 dist 的资源",
                    f"多出：{sorted(inner_names - dist_names)}")
            else:
                add("OK", "Setup 内层 exe 资源集合 ⊆ dist", "、".join(sorted(inner_names)))
else:
    add("WARN", "未找到 7-Zip，跳过 NSIS 解包核对")

# ── 3. 敏感串扫描（对 exe 与 dist）──────────────────────────
# 真实 key 从 .env 取，做多编码比对（同 audit-key-172 的口径）
real_key = None
env_file = ROOT / ".env"
if env_file.exists():
    m = re.search(r"DEEPSEEK_API_KEY\s*=\s*(\S+)", env_file.read_text("utf-8", errors="replace"))
    if m:
        real_key = m.group(1).strip("\"'")

ENC = lambda k: [
    ("utf8", k.encode()),
    ("utf16le", k.encode("utf-16-le")),
    ("utf16be", k.encode("utf-16-be")),
    ("base64", __import__("base64").b64encode(k.encode())),
]

targets = [x for x in (PORTABLE_EXE, SETUP / "../.." ) if False]  # placeholder
targets = [t for t in (PORTABLE_EXE, SETUP, DIST) if t.exists()]

if real_key:
    hit = False
    for t in targets:
        data = t.read_bytes() if t.is_file() else b"".join(
            f.read_bytes() for f in t.rglob("*") if f.is_file()
        )
        for name, enc in ENC(real_key):
            if enc in data:
                add("FAIL", f"真实 API Key 命中（{name}）", f"{t.name}")
                hit = True
    if not hit:
        add("OK", "真实 API Key 在 4 种编码下均 0 命中", f"比对对象 {len(targets)} 个")
else:
    # ⚠️ 这个 else 不能省。没有它时，无 .env 的机器上整块**一行输出都不产生** ——
    # 它既不是 FAIL 也不是 WARN，而是「这条断言从来没存在过」。
    # 读数的人看到「通过 31 项」，会以为清单是完整的，而实际少了最强的那一条。
    # 形态比假绿更隐蔽：假绿至少还占一行、会让计数对不上；「没执行」连行都没有。
    # 判 WARN 不判 FAIL：没 .env 的机器上出包是合法场景，判 FAIL 会变成「合法的恒红」。
    add("WARN", "无 .env，真实 API Key 比对未执行",
        "本条不计入通过 —— 别把「形似密钥串」当成等价替代（它只覆盖 sk- 等已知形态）")

# 形似密钥的串（补充，不替代真 key 比对）
PATTERNS = [
    ("sk- 前缀（剔除 CSS 假命中）", re.compile(rb"(?<!de)sk-[A-Za-z0-9]{20,}")),
    ("Bearer 令牌", re.compile(rb"Bearer\s+[A-Za-z0-9._\-]{20,}")),
    ("JWT", re.compile(rb"eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.")),
    ("AWS AK", re.compile(rb"AKIA[0-9A-Z]{16}")),
    ("私钥块", re.compile(rb"-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----")),
]
blobs = []
if PORTABLE_EXE.exists():
    blobs.append(("portable exe", PORTABLE_EXE.read_bytes()))
if SETUP.exists():
    blobs.append(("setup exe", SETUP.read_bytes()))
for f in sorted(DIST.rglob("*")):
    if f.is_file():
        blobs.append((f"dist/{f.name}", f.read_bytes()))

for label, rx in PATTERNS:
    hits = []
    for bname, b in blobs:
        for m in rx.finditer(b):
            hits.append(f"{bname}: {m.group()[:30]!r}")
    if hits:
        add("FAIL", f"形似密钥的串：{label}", "；".join(hits[:5]))
    else:
        add("OK", f"无形似密钥串：{label}")

# ── 4. 测试数据 / 假作品残留 ───────────────────────────────
# ⚠️ 必须**先抽出可读字符串**再匹配。直接在二进制上跑正则会把机器码里
# 恰好出现的 `Q` 后跟 `a` 当成「QA」—— 第一版就报了 6 处假命中，
# 全是 x86 指令字节。审计自身的误报会让人开始不信审计，比漏报更坏。
STR_RUN = re.compile(rb"[\x20-\x7e]{6,}")


def strings_of(blob: bytes) -> list[str]:
    """抽可读 ASCII 串（长度 ≥6）。二进制里真正会显示给用户的文字都在这里。"""
    return [m.group().decode("ascii", errors="ignore") for m in STR_RUN.finditer(blob)]


def strings_of_file(f: Path) -> list[str]:
    if not f.is_file():
        return []
    return strings_of(f.read_bytes())


def rx_any(pat: str) -> re.Pattern:
    """中文 / ASCII 混写的 pattern 一律按 UTF-8 编成 bytes 正则。

    ⚠️ 不能用上面那个 ASCII 池去匹配中文：`[\\x20-\\x7e]` 只覆盖 ASCII，
    中文标题（「测试作品」「样例.xmind」）**永远进不了池子**。
    第一版就是这么写的 —— 5 个 TESTY pattern 里所有含中文的部分恒 0 命中，
    于是「无测试数据字样」这 5 条审计永远绿，即使包里真塞了测试数据。
    这是结构性假绿：判据自身取不到数，却报告「通过」。
    """
    return re.compile(pat.encode("utf-8"))


# ⚠️ 不用裸「测试」：会撞上 UI 文案「测试连接」「测试中…」（dist 里实测 8 处，全无害）。
# 只匹配带明确「作品 / 样本 / 数据」语义的组合。
TESTY = [
    ("测试作品名", rx_any(r"QA\d{2,}|测试作品|样本作品|样例作品|测试数据|样本数据")),
    ("Lorem ipsum 占位文", rx_any(r"lorem ipsum")),
    ("测试样本文件名", rx_any(r"basic\.(mm|xmind|opml)|样例\.(mm|xmind|opml)|sample\.(mm|xmind|opml)")),
    ("测试脚本残留", rx_any(r"qa-\d{3}-|mutation-1\d\d-|\.test\.mjs|audit-key-1\d\d")),
    ("fixture 目录", rx_any(r"tests[/\\]fixtures")),
]

# 扫描池：**每个对象都同时进两份** —— ① 可读 ASCII 串（剥掉机器码，防裸 `QA` 撞指令字节）
# ② **原始 bytes**（强制）。
#
# ⚠️ 第二份是 2026-12-10 t02 报的第四条假绿，必须留着。当时这里只有 ASCII 池，
# 注释却写着「两边都额外用 UTF-8 bytes 正则扫一遍原文」—— 那句是假的，脚本里没这段。
# 后果：exe 是**未压缩**的 Rust 二进制，里面本来就有大量明文中文（实测原始 bytes 可解出
# 「无法显示脑图窗口」「请选择保存位置」「写作日期无效」「至少要保留一个历史版本」等），
# 但 `strings_of()` 只抽 `[\x20-\x7e]{6,}` ⇒ 池里含中文串 **0** ⇒ 任何中文测试数据
# 塞进 exe 都查不到，仍报 ✅。
#
# 实测（变异体：往 exe 末尾追加「测试作品 QA999 样例.xmind」）：
#   · 「测试作品名」 pattern 里 ASCII 分支 `QA\d{2,}` 抓到 1 处 → 报 WARN（看着像有效）
#   · 同一条 pattern 的中文分支 `测试作品`、以及「测试样本文件名」的 `样例.xmind` → **0 命中**
#   ⇒ 假绿不是「整条失效」，而是「同一条 pattern 里 ASCII 部分有效、中文部分静默失效」。
#   这种最危险：有命中时会误以为整条都在工作。
# 而「被 brotli 压的是前端载荷」只解释了 dist 侧，Rust 侧那部分一直是明文 —— 前提本身就错。
str_pool: list[tuple[str, bytes]] = []
if PORTABLE_EXE.exists():
    _b = PORTABLE_EXE.read_bytes()
    str_pool.append(("portable exe", "\n".join(strings_of(_b)).encode("utf-8")))
    str_pool.append(("portable exe(raw)", _b))
if SETUP.exists():
    _b = SETUP.read_bytes()
    str_pool.append(("setup exe", "\n".join(strings_of(_b)).encode("utf-8")))
    str_pool.append(("setup exe(raw)", _b))
# ⚠️ Setup 外壳是 LZMA 整体压缩，`read_bytes()` 里**一个汉字都解不出来**（实测中文段 0、
# 连 `TaleWeaver` 都 0 次）。所以上面那两条对中文 pattern 零判别力 —— 它们贡献 0 命中，
# 却会计入「无测试数据字样 … OK」，制造「安装包查过了」的错觉。
# 真正该扫的是解出来的内层 exe（实测中文段 155、两个哨兵都在），用户装完跑的就是它。
if inner_exe is not None:
    _b = inner_exe.read_bytes()
    str_pool.append(("setup 内层 exe", "\n".join(strings_of(_b)).encode("utf-8")))
    str_pool.append(("setup 内层 exe(raw)", _b))
for f in sorted(DIST.rglob("*")):
    if f.is_file() and f.suffix in {".js", ".css", ".html"}:
        str_pool.append((f"dist/{f.name}", f.read_bytes()))
# zip 必须**解压后**扫内容，不能拿压缩包原始 bytes 顶替：
# 两个成员都是 deflate（method=8），原始 bytes 里中文段只有 2（全是文件名残留），
# 解压后分别有 155 / 531 段。拿原始 bytes 扫 = 「覆盖了，但覆盖的是空壳」。
if PORTABLE_ZIP.exists():
    try:
        with zipfile.ZipFile(PORTABLE_ZIP) as _z:
            for _n in _z.namelist():
                if not _n.endswith("/"):
                    str_pool.append((f"zip:{_n}", _z.read(_n)))
    except Exception as _e:  # noqa: BLE001
        add("FAIL", "portable zip 打不开，内容无法扫描", repr(_e))
for _f in sorted((PORTABLE_EXE.parent).glob("*.txt")):
    str_pool.append((_f.name, _f.read_bytes()))

# ── 阳性对照（按源配，不用同一个源的串）──────────────────
# 「不该存在某物」的断言，若查询本身取不到数，就会恒 pass（本版踩了五次）。
# ⚠️ 对照必须是**逐源**的：早先版本用两条全局哨兵（都来自 Rust 字面量、只存在于 exe），
# 于是只要 exe 那条能看见就算「通过」—— 拆掉 dist / zip / 说明书任一个源，对照照样绿，
# 而这一版漏的恰恰是非 exe 源。**全局哨兵证明的是「那个源能用」，不是「整套扫描能用」。**
# 每条哨兵都是该源里确定存在的串，缺源或退化成空壳 ⇒ 直接 FAIL。
SENTINELS: list[tuple[str, list[str]]] = [
    ("portable exe(raw)", ["无法显示脑图窗口", "请选择保存位置"]),
    ("setup 内层 exe(raw)", ["无法显示脑图窗口", "请选择保存位置"]),
    ("zip:TaleWeaver.exe", ["无法显示脑图窗口"]),
    ("zip:使用说明.txt", ["故事编织者"]),
    ("使用说明.txt", ["故事编织者"]),
]
for _want, _needles in SENTINELS:
    _pool = next((blob for bname, blob in str_pool if bname == _want), None)
    if _pool is None:
        add("FAIL", f"阳性对照：数据源缺失「{_want}」",
            "该源没进扫描池 —— 它后面「无某某」的结论都没有依据")
        continue
    _miss = [s for s in _needles if s.encode("utf-8") not in _pool]
    if _miss:
        add("FAIL", f"阳性对照：池「{_want}」看不见中文",
            f"扫不到 {_miss} —— 该源内容被压缩/剥字符了？它不算「已扫」")
    else:
        add("OK", f"阳性对照：池「{_want}」可读", "、".join(_needles))
# dist 侧单独用前端文案当哨兵（dist 与 exe 是两个池，不能互相代表）
_dist_pool = b"\n".join(blob for bname, blob in str_pool if bname.startswith("dist/"))
_DIST_NEEDLE = "判定结果无法解析"
if _dist_pool and _DIST_NEEDLE.encode("utf-8") in _dist_pool:
    add("OK", "阳性对照：dist 池可读", _DIST_NEEDLE)
else:
    add("FAIL", "阳性对照：dist 池看不见前端文案",
        f"扫不到「{_DIST_NEEDLE}」—— dist 没进池或后缀过滤掉了？")

# 显式列出「对中文无判别力」的池：它们仍要扫（ASCII pattern 有效，且防机器码巧合），
# 但**不能计入中文结论**。合并成一条汇总 —— 逐池刷 4 条相同的 WARN 会把真信号淹掉。
_ALL_SENT = [s for _, needles in SENTINELS for s in needles]
_no_cn = [
    bname for bname, blob in str_pool
    if not any(s.encode("utf-8") in blob for s in _ALL_SENT)
    and bname not in ("使用说明.txt",) and not bname.startswith(("zip:", "dist/"))
]
if _no_cn:
    add("WARN", f"{len(_no_cn)} 个池对中文无判别力（不计入中文结论）",
        "、".join(_no_cn) + " —— 压缩外壳/剥字符副本，只对 ASCII pattern 有意义")

for label, rx in TESTY:
    hits = []
    for bname, blob in str_pool:
        for m in rx.finditer(blob):
            hits.append(f"{bname}: {m.group().decode('utf-8', 'replace')!r}")
    if hits:
        add("WARN", f"疑似测试数据字样：{label}", "；".join(sorted(set(hits))[:6]))
    else:
        add("OK", f"无测试数据字样：{label}")

# 库文件不该进包（.db / .sqlite / works / outline.json 等）
# ⚠️ 这条**只拦五种后缀**，不能代表「目录干净」—— 精确断言在 §7（同名同位置，
# 见那里的注释：本条曾顶着「只有 exe 与使用说明」的标签做着一件弱得多的事）。
BAD_EXT = {".db", ".sqlite", ".sqlite3", ".log", ".map"}
bad = [x.name for x in (PORTABLE_EXE.parent).rglob("*") if x.suffix.lower() in BAD_EXT]
if bad:
    add("FAIL", "Portable 目录里有运行期/调试文件", str(bad))

# ── 5. 调试开关 / 开发残留 ────────────────────────────────
maps = list(DIST.rglob("*.map"))
if maps:
    add("FAIL", "dist 里有 sourcemap", str([x.name for x in maps][:5]))
else:
    add("OK", "dist 无 sourcemap")

# 这三类只在**前端产物**里出现才算问题：Rust 依赖库的 panic 模板里带
# `127.0.0.1:34254`（socket2 的 windows.rs）会被编进二进制，但它只是
# 「程序内部出错时打印的技术信息」，不会出现在界面里，也不联网。
# 早先版本把它当 WARN 报出来，属于「误报让人不信审计」，已按产物分层判定。
DEVMARKS_DIST = [
    ("本机绝对路径", rx_any(r"C:\\\\Users\\\\1\\\\|C:/Users/1/")),
    ("localhost 调试地址", rx_any(r"localhost:\d{4,5}")),
    ("127.0.0.1 调试地址", rx_any(r"127\.0\.0\.1:\d{4,5}")),
    ("远程调试端口", rx_any(r"remote-debugging-port")),
]
for label, rx in DEVMARKS_DIST:
    hits = []
    for bname, blob in str_pool:
        if not bname.startswith("dist/"):
            continue
        for m in rx.finditer(blob):
            hits.append(f"{bname}: {m.group().decode('utf-8', 'replace')[:40]!r}")
    if hits:
        add("FAIL", f"前端产物里有开发残留：{label}", "；".join(sorted(set(hits))[:5]))
    else:
        add("OK", f"前端产物无开发残留：{label}")

# exe 里的编译期路径单独报（属于技术信息，不是用户可见内容）
#
# ⚠️ 这里报**去重后的完整路径条数**，不报「命中次数」。
# 早先这一项报过一次「941 条」，事后无法复现 —— 实测是：总出现 942 次、
# 唯一 crate 路径 98 条、唯一 48 字符前缀 1 条。941 既不是前者也不是后者，
# 是当时数错了还写进了留档。数字看起来越精确越容易骗过人，所以这里
# 同时给出「路径条数」和「涉及哪些 crate」，让读的人能自己判断规模。
CARGO_RE = rx_any(r"C:[\\/]Users[\\/][^\r\n\x00]{0,80}?\.cargo[\\/]registry[\\/]src[\\/][^\\/\r\n\x00]+[\\/]([A-Za-z0-9_.\-]+)")
cargo_paths: set[str] = set()
cargo_crates: set[str] = set()
for bname, blob in str_pool:
    if bname.startswith("dist/"):
        continue
    for m in CARGO_RE.finditer(blob):
        cargo_paths.add(m.group().decode("utf-8", "replace"))
        crate = m.group(1)
        if crate:
            cargo_crates.add(crate.decode("utf-8", "replace"))
if cargo_paths:
    sample = sorted(cargo_crates)[:3] if cargo_crates else sorted(cargo_paths)[:1]
    add(
        "WARN",
        f"exe 内含编译期路径 {len(cargo_paths)} 条 / 涉及 {len(cargo_crates)} 个 crate（技术信息，非用户可见）",
        "示例：" + "、".join(sample),
    )
else:
    add("OK", "exe 内无编译期路径")

# debug 门控仍要在（密钥只在 debug 读环境变量）
svc = (ROOT / "src-tauri" / "src" / "service.rs")
if svc.exists():
    t = svc.read_text("utf-8", errors="replace")
    if "debug_assertions" in t and "DEEPSEEK_API_KEY" in t:
        add("OK", "环境变量读密钥仍受 debug 门控")
    else:
        add("FAIL", "service.rs 的 debug 门控不见了", "release 可能读环境变量")

# ── 6. Portable zip 目录结构 ──────────────────────────────
if PORTABLE_ZIP.exists():
    with zipfile.ZipFile(PORTABLE_ZIP) as z:
        names = [n for n in z.namelist() if not n.endswith("/")]
        want = {"TaleWeaver.exe"}
        if want.issubset({Path(n).name for n in names}) and len(names) == 2:
            add("OK", f"Portable zip 结构正确（{len(names)} 个文件）", "、".join(sorted(Path(n).name for n in names)))
        else:
            add("FAIL", "Portable zip 结构异常", str(names))
        # zip 里也不该有库文件
        junk = [n for n in names if Path(n).suffix.lower() in BAD_EXT]
        if junk:
            add("FAIL", "Portable zip 里有运行期文件", str(junk))
        # zip 内 exe 也要做同源检查。§1 的标题是「三个产物必须同源」，但 EXE_ASSET_RE
        # 原先只用在了 portable 目录那份和 Setup 内层那份上 —— **zip 里这份没查**。
        # 而绿色版通常是用户「下载后直接双击」的那一份，三份里最该守的恰恰是它。
        # 结构断言（len==2）和库后缀都拦不住「zip 里塞了旧 exe」，只有资源集合能。
        _zx = z.read("TaleWeaver.exe") if "TaleWeaver.exe" in names else None
        if _zx is not None:
            _zn = {m.group().decode() for m in EXE_ASSET_RE.finditer(_zx)}
            if not _zn:
                add("FAIL", "zip 内 exe 抽不到前端资源名", "内嵌格式变了？判据需重写")
            elif not _zn <= dist_names:
                add("FAIL", "zip 内 exe 内嵌了非当前 dist 的资源",
                    f"多出：{sorted(_zn - dist_names)}")
            else:
                add("OK", "zip 内 exe 资源集合 ⊆ dist", "、".join(sorted(_zn)))

# ── 7. Portable 目录必须**恰好**只有两个文件 ──────────────
# 上面「库文件不该进包」那条只拦了 `.db/.sqlite/.log/.map` 五种后缀，
# 标签却写着「只有 exe 与使用说明」—— 说的比做的强。实测塞 `测试作品.opml` /
# `样例.xmind` / `QA180.json` / `附录.txt` / 子目录，**那条全报 OK**。
# zip 侧有精确的 `len(names) == 2`，目录侧必须有对应物，否则最容易被随手丢文件的地方没人守。
if PORTABLE_EXE.parent.is_dir():
    _present = sorted(x.name for x in PORTABLE_EXE.parent.iterdir())
    _expect = sorted(["TaleWeaver.exe", "使用说明.txt"])
    if _present != _expect:
        add("FAIL", "Portable 目录不止 exe 与使用说明", str(_present))
    else:
        add("OK", "Portable 目录只有 exe 与使用说明", "、".join(_present))

# ── 汇总 ─────────────────────────────────────────────────
print("=" * 68)
print("1.8.0 交付包洁净审计")
print("=" * 68)
for level, label, detail in results:
    icon = {"OK": "✅", "WARN": "⚠️ ", "FAIL": "❌"}[level]
    print(f"{icon} {label}" + (f"\n     {detail}" if detail else ""))

# ── 判据第 ④ 段：断言本身必须「执行过」──
# 「没报错」和「没执行」在日志上长得一样，这是本版最后一次翻车：
# 无 .env 时「真实 API Key」那块整块不执行，输出里连行都没有，
# 于是一台机器跑出 31 项、另一台 32 项，而读的人以为 31 就是完整清单。
# 判据：**断言总数必须等于预期值**。它是唯一一条不需要业务语义就能查的守卫。
# 新增 / 删除断言时必须同步改 EXPECTED_TOTAL，改的时候会被迫想一遍「为什么少了一条」。
#
# ⚠️ 这段必须放在**汇总 print 之前**。原来它在汇总下面，于是 `fails += 1` 晚于
# `print(f"FAIL {fails} 项…")` —— 汇总行照样写 `FAIL 0`，下面挂个 ❌，退出码 1。
# 只读汇总行的人/grep `FAIL 0` 的 CI 会认为全绿，**守卫的信号被自己的打印顺序吃掉了**。
# 这是「该红没红」的镜像形态：红了，但报告还在说绿。守卫算出来的数不进汇总，等于没有守卫。
EXPECTED_TOTAL = 35
# 三种环境的构成（全部实测，不是推的）：
#   有 .env      → 33 OK + 2 WARN = 35   ← 本机
#   无 .env      → 32 OK + 3 WARN = 35   （那条记 WARN，行数不变）
#   无 7-Zip     → 29 OK + 3 WARN + 1 FAIL = 33 个**结论**，但汇总行会显示 FAIL 2
#                  —— 差的 1 条 FAIL 是守卫自己（见下），按设计不进 `results`。
#                  所以「33 条结论」和「汇总 FAIL 2」并不矛盾，别拿它推断言条数。
# 所以「总数稳定在 35」只在**环境完整**时成立；缺 7-Zip 时它必然红，且这是它该做的事。
# 刻意**不加**「有 .env 时 33 / 无时 32」的分支判断 —— 那种写法在换环境的机器上会误报，
# 而本条的价值恰恰在于「跨机器可比」。
count_ok = len(results) == EXPECTED_TOTAL
if not count_ok:
    fails += 1
print("\n" + "=" * 68)
print(f"FAIL {fails} 项 / WARN {warns} 项 / 通过 {sum(1 for r in results if r[0]=='OK')} 项")
print(f"断言 {len(results)} 条" + (
    f"（预期 {EXPECTED_TOTAL}）" if count_ok else f" ≠ 预期 {EXPECTED_TOTAL}"))
if not count_ok:
    print(f"\n❌ 断言条数 {len(results)} ≠ 预期 {EXPECTED_TOTAL} —— "
          f"有断言没执行，或清单被悄悄改了。别只看 FAIL 0。")
else:
    print(f"\n✅ 断言条数 = 预期 {EXPECTED_TOTAL}（没有断言被静默跳过）")

# 产物指纹，便于留档核对
print("\n交付物指纹：")
for f in (SETUP, PORTABLE_EXE, PORTABLE_ZIP):
    if f.exists():
        h = hashlib.sha256(f.read_bytes()).hexdigest()[:16]
        print(f"  {f.name:42s} {f.stat().st_size:>10,} B  sha256:{h}")

shutil.rmtree(work, ignore_errors=True)
sys.exit(1 if fails else 0)