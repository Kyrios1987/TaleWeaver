# -*- coding: utf-8 -*-
"""
§11 第三版复核 · 任务 1 第 3~4 项：恒等式专项 + 外键穷举

## 为什么不用 grep / awk 数 REFERENCES

`ALTER TABLE documents ADD COLUMN group_id TEXT REFERENCES manuscript_groups(id)`
这一行**所属表是 `documents`**，不是 `manuscript_groups`。按行匹配 REFERENCES 会把它
判给 `manuscript_groups`，于是数出 8 张有外键的表（实际 7 张）。

`PRAGMA foreign_key_list("<表>")` 由 SQLite 自己解析 DDL 后回答，不依赖书写格式，
也不受 ALTER 语句归属影响。

## 外键计数的两个口径（任务 2 的验收点）

`PRAGMA foreign_key_list` **一行 = 一列**，不是一约束。
复合外键占多行：
  - `branch_heads`：3 行 / **1 个**约束 —— `(branch_id, document_id, revision_id) → revisions`
  - `revisions`：6 行 / 4 个约束（1 个 3 列复合 + 3 个单列）
  - `operation_receipts`：6 行 / 4 个约束（同上）

实测：**24 行 / 18 个约束**。两个数都对，单位不同。

## 假绿条件

- 若只看「有没有外键」而不看「约束数 vs 行数」，会把 24 当成约束数写成
  `assert_eq!(constraints, 24)` → 永远红，然后有人去查一个不存在的 bug。
- 若反过来只看约束数，「复合外键占多行」这件事就永远没人验 —— 而它正是
  `branch_heads` 明明只有 1 条外键却被数成 3 行、进而被误算成「引用 documents」的根因。

## 用法

    python tests/s11-round3/r5_identity.py

输出写 `r5_identity_out.txt`。
"""
import glob
import hashlib
import os
import pathlib
import sqlite3

ROOT = pathlib.Path(__file__).resolve().parents[2]
MIG = ROOT / "storage" / "migrations"
OUT_FILE = pathlib.Path(__file__).resolve().parent / "r5_identity_out.txt"

OUT = []
FAIL = []


def say(s=""):
    OUT.append(s)
    print(s)


def check(cond, label, detail=""):
    mark = "✅" if cond else "❌"
    say(f"  {mark} {label}" + (f"  [{detail}]" if detail else ""))
    if not cond:
        FAIL.append(label)
    return cond


def h64(seed):
    return hashlib.sha256(seed.encode()).hexdigest()


def build():
    """真实迁移 DDL 建内存库。branches 不由迁移初始化（store.rs 建作品时才插主分支）。"""
    db = sqlite3.connect(":memory:", isolation_level=None)
    db.execute("PRAGMA foreign_keys = ON")
    assert db.execute("PRAGMA foreign_keys").fetchone() == (1,), "外键没开，后面全部作废"
    for path in sorted(glob.glob(str(MIG / "0*.sql"))):
        db.executescript(open(path, encoding="utf-8").read())
    return db


def inbound_map(db):
    """{父表: {引用它的子表集合}}，由 PRAGMA 反推（不是 grep）。"""
    tables = [r[0] for r in db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
    inbound = {}
    for t in tables:
        for row in db.execute(f'PRAGMA foreign_key_list("{t}")'):
            inbound.setdefault(row[2], set()).add(t)
    return inbound


def main():
    say("=" * 78)
    say("r5_identity · 恒等式 ① / ② + 外键穷举（PRAGMA，非 grep）")
    say("=" * 78)

    db = build()

    # ---------- 1. 表清单 ----------
    tables = [r[0] for r in db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
    say(f"\n[1] 表总数 = {len(tables)}（文档说 15）")
    check(len(tables) == 15, "表数 == 15", str(len(tables)))

    # ---------- 2. 有外键 / 无外键 ----------
    with_fk, without_fk = [], []
    rows_total, cons_total = 0, 0
    detail = {}
    for t in tables:
        rows = list(db.execute(f'PRAGMA foreign_key_list("{t}")'))
        if rows:
            with_fk.append(t)
            detail[t] = rows
            rows_total += len(rows)
            cons_total += len({r[0] for r in rows})
        else:
            without_fk.append(t)

    say(f"\n[2] 有外键的表 {len(with_fk)} 张：{sorted(with_fk)}")
    say(f"    无外键的表 {len(without_fk)} 张：{sorted(without_fk)}")
    check(len(with_fk) == 7, "有外键表数 == 7", str(len(with_fk)))
    check(len(without_fk) == 8, "无外键表数 == 8", str(len(without_fk)))
    check(len(with_fk) + len(without_fk) == len(tables), "7 + 8 == 15")
    check(sorted(with_fk) == ["autosave_state", "branch_heads", "documents",
                             "history_baselines", "manuscript_counts",
                             "operation_receipts", "revisions"],
          "有外键集合与已知实测值逐项一致")

    # ---------- 3. 两个口径 ----------
    say(f"\n[3] 外键计数两个口径：行数 {rows_total} / 约束数 {cons_total}")
    check(rows_total == 24, "PRAGMA 行数 == 24", str(rows_total))
    check(cons_total == 18, "去重 id 的约束数 == 18", str(cons_total))
    check(rows_total != cons_total,
          "两者不相等（若相等，「口径」这条讨论就是空的）",
          f"{rows_total} vs {cons_total}")

    say("\n    逐表明细（行数 / 约束数）：")
    expect = {"revisions": (6, 4), "operation_receipts": (6, 4),
              "autosave_state": (3, 3), "branch_heads": (3, 1),
              "documents": (2, 2), "history_baselines": (2, 2),
              "manuscript_counts": (2, 2)}
    for t in sorted(with_fk):
        rows, cons = len(detail[t]), len({r[0] for r in detail[t]})
        exp = expect.get(t)
        ok = exp == (rows, cons)
        say(f"      {t:22s} {rows} 行 / {cons} 约束   {'✅' if ok else f'❌ 期望 {exp}'}")
        if not ok:
            FAIL.append(f"{t} 行/约束数不符")

    # ---------- 4. branch_heads 到底引用谁（任务 2 的核心） ----------
    say("\n[4] branch_heads 的外键实际指向（任务 2 的验收点）")
    bh = list(db.execute('PRAGMA foreign_key_list("branch_heads")'))
    parents = {r[2] for r in bh}
    say(f"    行数 {len(bh)}，指向的父表 = {sorted(parents)}")
    check(parents == {"revisions"}, "branch_heads 只引用 revisions（完全不引用 documents）")
    check("documents" not in parents,
          "branch_heads 不是 documents 的**直接从表**（上一版把它列进「依赖 documents 的 6 张」是错的）")

    # ---------- 5. 「直接引用 documents 的 6 张」到底是哪 6 张 ----------
    say("\n[5] 直接引用 documents 的表（任务 2 说的「六张」）")
    inbound = inbound_map(db)
    to_docs = sorted(inbound.get("documents", set()))
    say(f"    实测：{to_docs}（{len(to_docs)} 张）")
    check(to_docs == ["autosave_state", "documents", "history_baselines",
                     "manuscript_counts", "operation_receipts", "revisions"],
          "六张 == autosave_state / documents(自引用) / history_baselines / "
          "manuscript_counts / operation_receipts / revisions")
    check("branch_heads" not in to_docs, "branch_heads 不在其中")

    # ---------- 6. 恒等式 ① ----------
    say("\n[6] 恒等式 ①：「有外键的表集合」== 「被删的表集合」")
    PURGED = {"operation_receipts", "branch_heads", "revisions",
              "history_baselines", "manuscript_counts", "autosave_state", "documents"}
    say(f"    有外键 = {sorted(with_fk)}")
    say(f"    骨架 7 条 DELETE = {sorted(PURGED)}")
    check(set(with_fk) == PURGED, "两个集合相等（一个不多一个不少）")

    # ---------- 7. 恒等式 ②：逐条删，每步验入边 ----------
    say("\n[7] 恒等式 ②：逐条删，每步验「指向我的行是否已空」")
    db2 = sqlite3.connect(":memory:", isolation_level=None)
    db2.execute("PRAGMA foreign_keys = ON")
    for path in sorted(glob.glob(str(MIG / "0*.sql"))):
        db2.executescript(open(path, encoding="utf-8").read())
    # 造覆盖全部 7 张有外键表的数据
    db2.execute("INSERT INTO branches (id,name,is_main) VALUES ('br-main','main',1)")
    db2.execute("INSERT INTO branches (id,name,is_main) VALUES ('br-b','副分支',0)")
    for i in range(6):
        db2.execute("INSERT INTO content_objects (hash) VALUES (?)", (h64(f"obj{i}"),))
    objs = [r[0] for r in db2.execute("SELECT hash FROM content_objects ORDER BY hash")]
    db2.execute("INSERT INTO manuscript_groups (id,title,sort_order) VALUES ('g1','第一卷',0)")
    db2.execute("INSERT INTO manuscript_groups (id,title,sort_order) VALUES ('g2','第二卷',1)")
    for d, p, s, g in [("d1", None, 0, "g1"), ("d2", "d1", 1, "g1"),
                       ("d3", "d2", 2, "g2"), ("d4", None, 0, "g2")]:
        db2.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id) "
                    "VALUES (?,?,'chapter',?,?,?)", (d, p, d, s, g))
    # revision 成链 + 双分支
    db2.execute("INSERT INTO revisions (id,branch_id,document_id,parent_id,object_hash,source,created_at) "
                "VALUES ('r1','br-main','d1',NULL,?,'manual','2026-01-01T00:00:00Z')", (objs[0],))
    db2.execute("INSERT INTO revisions (id,branch_id,document_id,parent_id,object_hash,source,created_at) "
                "VALUES ('r2','br-main','d1','r1',?,'automatic','2026-01-01T00:01:00Z')", (objs[1],))
    db2.execute("INSERT INTO revisions (id,branch_id,document_id,parent_id,object_hash,source,created_at) "
                "VALUES ('r3','br-b','d1',NULL,?,'manual','2026-01-01T00:02:00Z')", (objs[2],))
    db2.execute("INSERT INTO branch_heads (branch_id,document_id,revision_id) VALUES ('br-main','d1','r2')")
    db2.execute("INSERT INTO branch_heads (branch_id,document_id,revision_id) VALUES ('br-b','d1','r3')")
    db2.execute("INSERT INTO operation_receipts (operation_id,operation_kind,branch_id,document_id,"
                "expected_generation,object_hash,committed_generation,revision_id) "
                "VALUES ('op1','create_revision','br-main','d1',1,?,NULL,'r1')", (objs[3],))

    inbound2 = inbound_map(db2)
    ORDER = ["operation_receipts", "branch_heads", "revisions", "history_baselines",
             "manuscript_counts", "autosave_state", "documents"]
    all_ok = True
    for step, t in enumerate(ORDER, 1):
        stale = []
        for child in sorted(inbound2.get(t, set())):
            if child == t:
                continue   # 自引用：整表删一次处理
            c = db2.execute(f"SELECT count(*) FROM {child}").fetchone()[0]
            if c:
                stale.append(f"{child}({c})")
        db2.execute(f"DELETE FROM {t}")
        fk = db2.execute("PRAGMA foreign_key_check").fetchall()
        ok = not stale and not fk
        all_ok &= ok
        say(f"      {step}. DELETE {t:22s} {'✅' if ok else '❌'}  "
            f"入边未清={stale or '无'}  fk={fk or '干净'}")
    db2.execute("DELETE FROM manuscript_groups")
    check(all_ok, "恒等式 ② 成立：存在一个顺序，使每张表被删时入边已空")

    # ---------- 8. 反向验证：错序必须报错 ----------
    say("\n[8] 反向验证（证明顺序是硬约束，不是「碰巧能过」）")

    def fresh():
        d = sqlite3.connect(":memory:", isolation_level=None)
        d.execute("PRAGMA foreign_keys = ON")
        for path in sorted(glob.glob(str(MIG / "0*.sql"))):
            d.executescript(open(path, encoding="utf-8").read())
        d.execute("INSERT INTO branches (id,name,is_main) VALUES ('br-main','main',1)")
        d.execute("INSERT INTO branches (id,name,is_main) VALUES ('br-b','副分支',0)")
        d.execute("INSERT INTO content_objects (hash) VALUES (?)", (h64("o"),))
        d.execute("INSERT INTO manuscript_groups (id,title,sort_order) VALUES ('g1','卷',0)")
        d.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id) "
                  "VALUES ('d1',NULL,'chapter','章',0,'g1')")
        d.execute("INSERT INTO revisions (id,branch_id,document_id,parent_id,object_hash,source,created_at) "
                  "VALUES ('r1','br-main','d1',NULL,?,'manual','2026-01-01T00:00:00Z')", (h64("o"),))
        d.execute("INSERT INTO branch_heads (branch_id,document_id,revision_id) VALUES ('br-main','d1','r1')")
        d.execute("INSERT INTO operation_receipts (operation_id,operation_kind,branch_id,document_id,"
                  "expected_generation,object_hash,committed_generation,revision_id) "
                  "VALUES ('op1','create_revision','br-main','d1',1,?,NULL,'r1')", (h64("o"),))
        return d

    cases = [
        ("documents 提前（revisions 还在）", ["DELETE FROM documents"]),
        ("只删 revisions（heads + receipts 都在）", ["DELETE FROM revisions"]),
        ("只清 branch_heads 后删 revisions（receipts 还在）",
         ["DELETE FROM branch_heads", "DELETE FROM revisions"]),
        ("只清 operation_receipts 后删 revisions（heads 还在）",
         ["DELETE FROM operation_receipts", "DELETE FROM revisions"]),
    ]
    for label, stmts in cases:
        d = fresh()
        err = None
        try:
            for s in stmts:
                d.execute(s)
        except sqlite3.IntegrityError as e:
            err = str(e)
        check(err is not None, f"错序「{label}」被外键拦住", err or "竟然成功了")

    # 正序：两条入边都清空后可以删
    d = fresh()
    d.execute("DELETE FROM branch_heads")
    d.execute("DELETE FROM operation_receipts")
    err = None
    try:
        d.execute("DELETE FROM revisions")
    except sqlite3.IntegrityError as e:
        err = str(e)
    check(err is None, "两条入边都清空后 revisions 可以删（证明「两条」不是猜的）", err or "")

    # ---------- 汇总 ----------
    say("\n" + "=" * 78)
    if FAIL:
        say(f"失败 {len(FAIL)} 条：")
        for f in FAIL:
            say(f"  - {f}")
    else:
        say("全部通过（0 失败）")
    say("=" * 78)

    OUT_FILE.write_text("\n".join(OUT), encoding="utf-8")
    return 0 if not FAIL else 1


if __name__ == "__main__":
    raise SystemExit(main())