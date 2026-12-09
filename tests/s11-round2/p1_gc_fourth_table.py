# -*- coding: utf-8 -*-
"""
§11 第二轮复核 · P1：content_objects 到底有几张表引用它？
架构师明确点名：「我 grep 001_project.sql 只有 3 处 REFERENCES content_objects(hash)，
这是读代码得出的，没实测。你如果能实测出第四张，这条就翻。」

本脚本不靠 grep，靠 SQLite 自己的元数据：
  PRAGMA foreign_key_list(<每张表>)  ← 由 SQLite 解析外键后告诉我，不是我读 DDL
再叠加三层：
  列名穷举 / 触发器 / 视图 / 真实库 planning_state.content 内的 64-hex 扫描
全部用 001…007 真实 DDL 建内存库，不碰真实作品库。
"""
import os
import re
import sqlite3
import glob

MIG = os.path.join(
    r"C:\Users\1\WorkBuddy\spaces\2026_12_06_03-58-59\taleweaver", "storage", "migrations"
)
OUT = []


def say(s=""):
    OUT.append(s)
    print(s)


def build_memory_db():
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA foreign_keys = ON")
    for path in sorted(glob.glob(os.path.join(MIG, "0*.sql"))):
        with open(path, encoding="utf-8") as fh:
            db.executescript(fh.read())
    return db


say("=" * 78)
say("P1 · content_objects 的引用者穷举（SQLite 元数据，非 grep）")
say("=" * 78)

db = build_memory_db()

# ---------- 0. 表清单 ----------
tables = [r[0] for r in db.execute(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
say(f"\n[0] 表清单：{len(tables)} 张")
for t in tables:
    n = db.execute(f"SELECT count(*) FROM \"{t}\"").fetchone()[0]
    say(f"    {t:24s} rows={n}")
say(f"\n    >>> 架构师 §11.1 说「15 张」。实测 = {len(tables)} 张。"
    f"{'一致 ✅' if len(tables) == 15 else '不一致 ❌'}")

# ---------- 1. 用 PRAGMA foreign_key_list 穷举全部外键 ----------
say("\n[1] PRAGMA foreign_key_list 穷举 —— 找所有 parent = content_objects 的外键")
refs_to_objects = []
all_fks = []
for t in tables:
    for row in db.execute(f'PRAGMA foreign_key_list("{t}")'):
        # (id, seq, table, from, to, on_update, on_delete, match)
        _id, seq, parent, frm, to, on_up, on_del, _m = row
        all_fks.append((t, parent, frm, to, on_del))
        if parent == "content_objects":
            refs_to_objects.append((t, frm, to, on_del))

for t, parent, frm, to, on_del in all_fks:
    mark = " ★" if parent == "content_objects" else ""
    say(f"    {t:22s}.{frm:18s} -> {parent}.{to}   ON DELETE {on_del}{mark}")

say(f"\n    外键总数 = {len(all_fks)}")
say(f"    指向 content_objects 的外键 = {len(refs_to_objects)}")
for t, frm, to, on_del in refs_to_objects:
    say(f"      · {t}.{frm} -> content_objects.{to}")
say(f"\n    >>> 架构师说 3 处。实测 = {len(refs_to_objects)} 处。"
    f"{'一致 ✅' if len(refs_to_objects) == 3 else '不一致 ❌ —— 这条要翻'}")

# 外键表计数（他反复说「6 张外键表」）
with_fk = sorted({t for t, *_ in all_fks})
say(f"\n[1b] 有外键的表（去重）= {len(with_fk)} 张：{with_fk}")
say(f"     >>> 文档 §11.0 事实 2 说「6 张外键表」。实测 = {len(with_fk)} 张。"
    f"{'一致 ✅' if len(with_fk) == 6 else '不一致 ⚠️ 措辞需精确'}")
no_cascade = [x for x in all_fks if x[4].upper() != "CASCADE"]
say(f"     其中 ON DELETE 不是 CASCADE 的 = {len(no_cascade)}/{len(all_fks)} 条")
say(f"     含 CASCADE 的 = {len(all_fks) - len(no_cascade)} 条")

# ---------- 2. 列名穷举：任何表里名字像 hash / object 的列 ----------
say("\n[2] 列名穷举 —— 任何表里名字含 hash/object/content 的列（防「有列无外键」的软引用）")
soft = []
for t in tables:
    for row in db.execute(f'PRAGMA table_info("{t}")'):
        col = row[1]
        if re.search(r"hash|object|content", col, re.I):
            has_fk = any(f[1] == t and f[2] == col for f in all_fks)
            soft.append((t, col, has_fk))
            say(f"    {t:22s}.{col:20s} 有外键={has_fk}")
say(f"    合计 {len(soft)} 列，其中无外键约束的软引用 = "
    f"{[ (t,c) for t,c,h in soft if not h ] or '无'}")

# ---------- 3. 触发器 / 视图 ----------
say("\n[3] 触发器 / 视图 / 索引（唯一索引可能间接约束 hash 唯一性）")
for typ in ("trigger", "view"):
    rows = db.execute(
        "SELECT name, sql FROM sqlite_master WHERE type=? ORDER BY name", (typ,)).fetchall()
    say(f"    {typ} 数 = {len(rows)}")
    for name, sql in rows:
        say(f"      · {name}")
        say(f"        {(sql or '').replace(chr(10), ' ')[:200]}")
trg = db.execute("SELECT count(*) FROM sqlite_master WHERE type='trigger'").fetchone()[0]
if trg == 0:
    say("    >>> 无触发器，所以不存在「触发器暗中维护第 4 个引用点」这种情况 ✅")

# ---------- 4. DDL 全文本里 content_objects 出现次数（对齐他的 grep） ----------
say("\n[4] DDL 全文里 'content_objects' 出现的地方（对齐架构师的 grep 方法）")
total_hits = 0
for path in sorted(glob.glob(os.path.join(MIG, "0*.sql"))):
    with open(path, encoding="utf-8") as fh:
        for lineno, line in enumerate(fh, 1):
            if "content_objects" in line:
                total_hits += 1
                say(f"    {os.path.basename(path)}:{lineno}: {line.rstrip()}")
say(f"    合计 = {total_hits} 处（1 处 CREATE TABLE + {total_hits - 1} 处 REFERENCES）")
say(f"    >>> 架构师说「只有 3 处 REFERENCES」。实测 REFERENCES 处数 = {total_hits - 1}。"
    f"{'一致 ✅' if total_hits - 1 == 3 else '不一致 ❌'}")

# ---------- 5. 真实库 planning_state.content 里有没有 64-hex（软引用） ----------
say("\n[5] 真实作品库 planning_state.content 内的 64-hex 扫描")
say("    （JSON 不是外键，但若里面存了 object hash，GC 删对象就会让它悬空）")
REAL = (r"C:\Users\1\Documents\TaleWeaver\473944da-6361-44e9-b031-6835dafd32c9"
        r"\database\project.db")
if not os.path.exists(REAL):
    say(f"    ⚠️ 真实库不存在：{REAL}")
else:
    ro = sqlite3.connect(f"file:///{REAL.replace(os.sep, '/')}?mode=ro", uri=True)
    try:
        content = ro.execute("SELECT content FROM planning_state WHERE singleton=1").fetchone()[0]
        hexes = set(re.findall(r"\b[0-9a-f]{64}\b", content))
        say(f"    planning_state.content = {len(content)} 字符")
        say(f"    其中 64 位小写 hex 串 = {len(hexes)} 个")
        for h in list(hexes)[:5]:
            say(f"      · {h}")
        if hexes:
            in_objs = [h for h in hexes if ro.execute(
                "SELECT 1 FROM content_objects WHERE hash=?", (h,)).fetchone()]
            say(f"    这些 hex 里真在 content_objects 中登记的 = {len(in_objs)} 个")
            say("    >>> 若 > 0：JSON 层面存在第 4 个引用点（虽非外键，GC 会删掉它引用不到的对象）")
        else:
            say("    >>> 0 个：planning_state 没有软引用 object hash ✅")
        # 顺带：真实库里 content_objects 的实际引用分布
        say("\n    [5b] 真实库 content_objects 引用分布（逐表计数）")
        tot = ro.execute("SELECT count(*) FROM content_objects").fetchone()[0]
        say(f"      content_objects 总数 = {tot}")
        for t, frm, to, on_del in refs_to_objects:
            n = ro.execute(f'SELECT count(DISTINCT "{frm}") FROM "{t}"').fetchone()[0]
            only = ro.execute(
                f'SELECT count(*) FROM content_objects co WHERE EXISTS '
                f'(SELECT 1 FROM "{t}" x WHERE x."{frm}"=co.hash)').fetchone()[0]
            say(f"      {t:22s} distinct {frm} = {n:3d}，覆盖对象 {only:3d} 个")
        # 只被某一表引用的对象数（判定三表联合是否真有必要）
        say("\n    [5c] 按「只被哪几张表引用」分组")
        for combo in ("revisions", "autosave_state", "operation_receipts"):
            q = (f'SELECT count(*) FROM content_objects co WHERE '
                 f'EXISTS(SELECT 1 FROM {combo} x WHERE x.object_hash=co.hash)')
            n = ro.execute(q).fetchone()[0]
            say(f"      被 {combo:20s} 引用的对象 = {n}")
        none_ref = ro.execute(
            "SELECT count(*) FROM content_objects co WHERE NOT EXISTS("
            "SELECT 1 FROM revisions r WHERE r.object_hash=co.hash UNION ALL "
            "SELECT 1 FROM autosave_state a WHERE a.object_hash=co.hash UNION ALL "
            "SELECT 1 FROM operation_receipts o WHERE o.object_hash=co.hash)").fetchone()[0]
        say(f"      三表都不引用的孤儿对象 = {none_ref}  ← §11.2 说初始可回收 0")
    finally:
        ro.close()

say("\n" + "=" * 78)
say("P1 结论")
say("=" * 78)

with open(os.path.join(r"C:\Users\1\AppData\Local\Temp\s11r2", "p1_out.txt"), "w",
          encoding="utf-8") as fh:
    fh.write("\n".join(OUT))
print("\n[saved] p1_out.txt")