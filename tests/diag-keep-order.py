"""验证 keep 模式下「取待重排章 id」三种 SQL 写法的实际顺序（第二版）。

第一版判据2 写错：只验了「A-1 在 A-2 之前」的相对位置，
而交错序列 A-1,B-1,A-2,B-2 也满足这个条件，所以把交错误判成通过。
本版改为检查「每个卷的章在最终序列中是否连续成段」。

铁律：全程在临时副本上做，真实库只以 mode=ro 打开一次。
"""
import hashlib
import os
import shutil
import sqlite3
import tempfile

REAL = r"C:\Users\1\Documents\TaleWeaver\473944da-6361-44e9-b031-6835dafd32c9\database\project.db"
TMP = os.path.join(tempfile.gettempdir(), "tw-keep-order-probe2")
os.makedirs(TMP, exist_ok=True)

if not os.path.exists(REAL):
    raise SystemExit(f"真实库不存在: {REAL}")
size_real = os.path.getsize(REAL)
h = hashlib.sha256(open(REAL, "rb").read()).hexdigest()
print(f"真实库: {size_real} B   sha256 {h[:16]}…")
ro = sqlite3.connect(f"file:{REAL}?mode=ro", uri=True)
n_tables = len(list(ro.execute("SELECT name FROM sqlite_master WHERE type='table'")))
print(f"  表数: {n_tables}")
ro.close()


def build(dbpath, orphan=False):
    if os.path.exists(dbpath):
        os.remove(dbpath)
    c = sqlite3.connect(dbpath)
    c.executescript("""
        PRAGMA foreign_keys = ON;
        CREATE TABLE manuscript_groups (
            id TEXT PRIMARY KEY NOT NULL,
            title TEXT NOT NULL CHECK (length(trim(title)) > 0),
            sort_order INTEGER NOT NULL CHECK (sort_order >= 0)
        ) STRICT;
        CREATE TABLE documents (
            id TEXT PRIMARY KEY NOT NULL,
            title TEXT NOT NULL,
            sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
            group_id TEXT REFERENCES manuscript_groups(id)
        );
    """)
    c.executemany("INSERT INTO manuscript_groups VALUES (?,?,?)",
                  [("gA", "第一卷", 0), ("gB", "第二卷", 1)])
    rows = []
    for gi, g in enumerate(["gA", "gB"]):
        for n in range(3):
            rows.append((f"{g}-{n+1}", f"第{gi+1}卷第{n+1}章", n, g))
    rows += [("u1", "未归属甲", 0, None), ("u2", "未归属乙", 1, None)]
    c.executemany("INSERT INTO documents VALUES (?,?,?,?)", rows)
    if orphan:
        # 外键必须在同一连接内、且不在事务中时才可关闭；
        # executescript 会隐式提交，所以这里单独执行 PRAGMA 再插入。
        c.isolation_level = None
        c.execute("PRAGMA foreign_keys = OFF")
        c.execute("INSERT INTO documents VALUES ('orphan','孤儿章',9,'gZZZ')")
        c.execute("PRAGMA foreign_keys = ON")
        c.isolation_level = ""
    c.commit()
    return c


def simulate_keep(c, sql):
    ids = [r[0] for r in c.execute(sql)]
    base = c.execute("SELECT coalesce(max(sort_order), -1) FROM documents WHERE group_id IS NULL").fetchone()[0]
    nxt = base + 1
    for did in ids:
        c.execute("UPDATE documents SET group_id = NULL, sort_order = ? WHERE id = ?", (nxt, did))
        nxt += 1
    c.commit()
    return ids


def check(result):
    """result: [(id, title, group, sort)] 按 sort 排序"""
    titles = [r[1] for r in result]
    # 判据1：未归属甲/乙 的 sort 是否仍为 0/1
    u = {r[0]: r[3] for r in result if r[0] in ("u1", "u2")}
    ok_unassigned = u.get("u1") == 0 and u.get("u2") == 1

    # 判据2：每卷的章在最终序列中必须连续成段。
    # 用 id 前缀判定，不能用 startswith(title)——「第二卷」以「第」开头，
    # 用标题会互相污染。取每卷第 N 章在序列里的位置，必须单调且逐 1 递增。
    def positions(group):
        return [i for i, r in enumerate(result) if r[0].startswith(group + "-")]

    seqs = {"gA": positions("gA"), "gB": positions("gB")}
    ok_contig = True
    detail = {}
    for g, pos in seqs.items():
        if len(pos) < 2:
            ok_contig = False
            detail[g] = "章数不足"
            continue
        # 连续性：pos[i+1] == pos[i] + 1
        gaps = [pos[i + 1] - pos[i] for i in range(len(pos) - 1)]
        detail[g] = f"位置{pos} 间隔{gaps}"
        if any(gap != 1 for gap in gaps):
            ok_contig = False
    return ok_unassigned, ok_contig, u, titles, detail


VARIANTS = {
    "架构师上一版（缺 WHERE）": """
        SELECT d.id FROM documents AS d
        LEFT JOIN manuscript_groups AS g ON g.id = d.group_id
        ORDER BY coalesce(g.sort_order, -1), d.sort_order, d.id
    """,
    "QA 建议（缺卷序）": """
        SELECT id FROM documents
        WHERE group_id IS NOT NULL
        ORDER BY sort_order, id
    """,
    "架构师修正版（三条件）": """
        SELECT d.id FROM documents AS d
        LEFT JOIN manuscript_groups AS g ON g.id = d.group_id
        WHERE d.group_id IS NOT NULL
        ORDER BY coalesce(g.sort_order, 2147483647), d.sort_order, d.id
    """,
}

report = []
for name, sql in VARIANTS.items():
    dbp = os.path.join(TMP, f"p{abs(hash(name)) % 9999}.db")
    c = build(dbp)
    ids = simulate_keep(c, sql)
    res = list(c.execute("SELECT id, title, group_id, sort_order FROM documents ORDER BY sort_order, id"))
    ok_u, ok_c, u, titles, detail = check(res)
    print()
    print("=" * 76)
    print(f"【{name}】")
    print(f"  取 id 顺序: {ids}")
    print(f"  最终章节序列: {' | '.join(titles)}")
    print(f"  判据1 未归属章 sort 保持 0/1: {'✅' if ok_u else '❌'}  实得 {u}")
    print(f"  判据2 每卷章连续成段:         {'✅' if ok_c else '❌ 卷内交错'}  {detail}")
    report.append((name, ok_u, ok_c))
    c.close()
    os.remove(dbp)

print()
print("=" * 76)
print("【脏数据：group_id 指向不存在的卷】")
for jt in ("JOIN", "LEFT JOIN"):
    dbp = os.path.join(TMP, f"d{jt.replace(' ','')}.db")
    c = build(dbp, orphan=True)
    sql = f"""
        SELECT d.id FROM documents AS d
        {jt} manuscript_groups AS g ON g.id = d.group_id
        WHERE d.group_id IS NOT NULL
        ORDER BY coalesce(g.sort_order, 2147483647), d.sort_order, d.id
    """
    ids = [r[0] for r in c.execute(sql)]
    has = "orphan" in ids
    print(f"  {jt:<10} 取到 {len(ids)} 条  含孤儿章: {'是 ✅' if has else '否 ❌ 漏掉 → 释放后 group_id 悬空'}")
    print(f"  {'':<10} {ids}")
    c.close()
    os.remove(dbp)

# 真实库指纹复查
h2 = hashlib.sha256(open(REAL, "rb").read()).hexdigest()
size2 = os.path.getsize(REAL)
print()
print("=" * 76)
print(f"真实库指纹复查: {h2[:16]}… / {size2} B")
print(f"  与开工前一致: {'✅ 未被改动' if (h2 == h and size2 == size_real) else '❌ 被改动了！'}")

print()
print("=" * 76)
print("结论：")
for name, ok_u, ok_c in report:
    verdict = "✅ 全对" if (ok_u and ok_c) else (
        "❌ 推乱未归属章" if not ok_u else "❌ 卷内交错")
    print(f"  {name:<22} {verdict}")
shutil.rmtree(TMP, ignore_errors=True)