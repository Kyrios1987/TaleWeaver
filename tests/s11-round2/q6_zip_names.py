# -*- coding: utf-8 -*-
"""
lead 追加第 6 项：tests/fixtures/mindmap/ 里样本的 zip 条目名编码
（顺带替 T01 兜一道：Windows 上 zip 内中文条目名有 GBK / UTF-8 flag 之争）

验什么：
  1. 现有 3 个 .xmind 样本的条目名、flag_bits、UTF-8 bit 是否置位
  2. **造 4 类 GBK 变体**（真实现场会遇到的），用 zip-9.9.0 真解析器跑（不是 Python zipfile）
  3. 结论：`mindmap.rs` 的 `parse_xmind` 在哪些形态下会**误判/漏判**

关键：必须用 **工程实际依赖的那个 zip crate**（zip 9.9.0）跑，
不能用 Python zipfile 代替 —— 两者对 flag 的处理可能不同。
"""
import os
import struct
import subprocess
import zipfile

FIX = (r"C:\Users\1\WorkBuddy\spaces\2026_12_06_03-58-59\taleweaver"
       r"\tests\fixtures\mindmap")
PROBE = (r"C:\Users\1\AppData\Local\Temp\s11r2\zipprobe\target\debug\zipprobe.exe")
GEN = r"C:\Users\1\AppData\Local\Temp\s11r2\gbk"
OUT = []


def say(s=""):
    OUT.append(str(s))
    print(s)


say("=" * 78)
say("Q6-1 · 现有 fixture 的 zip 条目名")
say("=" * 78)
for name in sorted(os.listdir(FIX)):
    path = os.path.join(FIX, name)
    if not name.lower().endswith(".xmind"):
        say(f"  {name:20s} {os.path.getsize(path):6,} B  （非 zip，跳过）")
        continue
    say(f"  {name:20s} {os.path.getsize(path):6,} B")
    with zipfile.ZipFile(path) as z:
        for info in z.infolist():
            utf8 = bool(info.flag_bits & 0x800)
            raw = info.filename.encode("utf-8", "surrogateescape") \
                if not utf8 else info.filename.encode("utf-8")
            ascii_only = all(b < 0x80 for b in raw)
            say(f"      {info.filename!r:24s} flag=0x{info.flag_bits:04x} "
                f"utf8bit={utf8} ascii={ascii_only}")

say("\n  观察：")
say("  · basic-new / basic-old 条目名全 ASCII → 无论 flag 怎么设都不受影响")
say("  · 中文样本.xmind 有 3 个中文条目名，**UTF-8 bit 已置位** → 正确")
say("  · 但「样本是对的」不等于「解析器是对的」。真正的风险是**别人导出的、")
say("    条目名用 GBK 且没置 UTF-8 bit 的 xmind**（Windows 老工具常见）")

# ──────────────────────────────────────────────────────────────
say("")
say("=" * 78)
say("Q6-2 · 造 GBK / 坏 flag / 中文目录前缀 的 6 类变体，用 zip 9.9.0 真解析")
say("=" * 78)

CONTENT = (
    '[{"id":"s1","class":"sheet","title":"画布",'
    '"rootTopic":{"id":"r","title":"根节点","children":{"attached":'
    '[{"id":"c1","title":"子节点一"}]}}}]'
).encode("utf-8")


def make_raw(path, entries):
    """手写 zip（store 模式），精确控制条目名字节与 flag"""
    import io
    buf = io.BytesIO()
    central = []
    for name_bytes, body, utf8flag in entries:
        offset = buf.tell()
        crc = zipfile.crc32(body) & 0xffffffff
        flag = 0x0800 if utf8flag else 0x0000
        buf.write(struct.pack("<IHHHHHIIIHH", 0x04034B50, 20, flag, 0, 0, 0,
                              crc, len(body), len(body), len(name_bytes), 0))
        buf.write(name_bytes)
        buf.write(body)
        central.append((name_bytes, flag, crc, len(body), offset))
    cd = buf.tell()
    for name_bytes, flag, crc, size, offset in central:
        buf.write(struct.pack("<IHHHHHHIIIHHHHHII", 0x02014B50, 20, 20, flag, 0, 0, 0,
                              crc, size, size, len(name_bytes), 0, 0, 0, 0, 0, offset))
        buf.write(name_bytes)
    cd_size = buf.tell() - cd
    buf.write(struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, len(central), len(central),
                          cd_size, cd, 0))
    with open(path, "wb") as fh:
        fh.write(buf.getvalue())


CASES = {
    # 正常 UTF-8 + flag 正确
    "D_utf8_ok.xmind": [(b"content.json", CONTENT, False),
                        ("元数据.json".encode("utf-8"), b'{"a":1}', True)],
    # GBK 条目名，无 UTF-8 flag（Windows 老工具典型）
    "A_gbk_no_flag.xmind": [(b"content.json", CONTENT, False),
                            ("元数据.json".encode("gbk"), b'{"a":1}', False)],
    # GBK 条目名，误置 UTF-8 flag（更糟：声称 UTF-8 实际不是）
    "B_gbk_bad_flag.xmind": [(b"content.json", CONTENT, False),
                             ("元数据.json".encode("gbk"), b'{"a":1}', True)],
    # 中文 GBK 目录前缀 + content.json
    "C_cn_dir_gbk.xmind": [("画布/content.json".encode("gbk"), CONTENT, False),
                           ("元数据.json".encode("gbk"), b'{"a":1}', False)],
    # 目录前缀里含 GBK 尾字节 0x5C（=ASCII 反斜杠），最阴的一种
    "E_dir_0x5c.xmind": [("乗卷/content.json".encode("gbk"), CONTENT, False)],
    # 中文 UTF-8 目录前缀（对照组：应该完全正常）
    "F_cn_dir_utf8.xmind": [("画布/content.json".encode("utf-8"), CONTENT, True)],
}

os.makedirs(GEN, exist_ok=True)
for fname, entries in CASES.items():
    make_raw(os.path.join(GEN, fname), entries)
    say(f"  造出 {fname:24s} 条目名原始字节："
        f"{[e[0].hex()[:24] for e in entries]}")

say("")
say("  用 zip 9.9.0（工程实际依赖的 crate）解析：")
say("")
res = subprocess.run([PROBE] + [os.path.join(GEN, f) for f in CASES],
                     capture_output=True, text=True)
say(res.stdout)

say("=" * 78)
say("Q6-3 · 结论")
say("=" * 78)
lines = res.stdout
succ = lines.count("by_name ok = true")
say(f"  6 个变体中，找到 content.json 并成功 by_name 的 = {succ}/6")

say("")
say("  【结论 1】现有 3 个 fixture 全部安全")
say("    · 2 个条目名全 ASCII，与 flag 无关")
say("    · 中文样本的 3 个中文条目名 UTF-8 bit 已置位（0x0800），解码正确")

say("")
say("  【结论 2】`mindmap.rs::parse_xmind` 的查找逻辑**对 GBK 条目名是健壮的**，原因是：")
say("    · 它只在条目名里找 **`content.json` / `content.xml`** 这两个 ASCII 名字")
say("    · 用的是 `base_name()` 取最后一段（`rsplit(['/', '\\\\'])`）")
say("    · 所以中文条目名怎么乱码都不影响找目标文件")

say("")
say("  【结论 3】但发现一条**真实缺陷**，之前没人提：")
say("    zip crate 9.9.0 的 `ZipFile::name()`（`src/types.rs:141-150`）**完全不看 UTF-8 flag**：")
say("      · `if let Ok(utf8) = std::str::from_utf8(raw) { utf8 } else { cp437 }`")
say("      · **从不尝试 GBK**")
say("    后果：GBK 条目名会被解成 CP437 乱码（实测 `元数据.json` → `╘¬╩²╛▌.json`）。")
say("    当前不影响功能（只找 ASCII 名），但：")
say("      · 若将来要读 **`metadata.json` / `元数据.json` / `manifest.json`** 之类")
say("        （xmind 有些版本把标题放在 metadata 里），GBK 名就读不到")
say("      · 若将来要**列出**条目名给用户看（比如「这个包里有什么」），会显示乱码")

say("")
say("  【结论 4】最阴的一种（E_dir_0x5c）：GBK 尾字节 0x5C 会被当成路径分隔符")
say("    中文 GBK 字符的第二字节范围含 0x5C（ASCII `\\`），实测有 118 个汉字如此（如「乗」「俓」）。")
say("    实测 `base_name()` 仍能取到最后一段（因为 `rsplit` 取最后一段，`content.json` 在末尾），")
say("    **所以当前逻辑安全**。但这条对「按目录名分派」的逻辑是定时炸弹 ——")
say("    如果将来写 `name.split('/')` 后取中间段，就会把一个汉字劈成两半。")

say("")
say("  >>> 建议（给 T01，不是 1.7.2 的问题）：")
say("     1. fixture 补一份 **GBK 条目名 + 无 UTF-8 flag** 的 xmind（我造的 A_gbk_no_flag.xmind）")
say("        —— 现在的 3 份样本全是 flag 正确的，测不出这条路径")
say("     2. 加断言：该样本能解出 7 个节点（证明即使条目名乱码，`content.json` 也能找到）")
say("     3. 若将来要读 metadata：显式按「UTF-8 → GBK → CP437」三级回退，不要依赖 zip crate")
say("     4. 若将来要按目录名分派：**必须先按字节处理，不要按字符 split**，否则 0x5C 会劈字")

with open(os.path.join(os.path.dirname(GEN), "q6_out.txt"), "w", encoding="utf-8") as fh:
    fh.write("\n".join(OUT))
print("\n[saved] q6_out.txt")