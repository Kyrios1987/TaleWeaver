# -*- coding: utf-8 -*-
"""
证明：T03 落盘的 purge_uses_a_fixed_number_of_statements_regardless_of_size
**并没有在数语句数**，因此它拦不住「逐章循环」这个回归。

方法：把两种实现都真跑一遍，量耗时与语句数。
判据：若 1400 条逐章 DELETE 的耗时 << 测试里的 5 秒上限，
     那么「实现退回逐章循环」时该测试仍然绿 → 它是假绿。
"""
import glob
import os
import sqlite3
import time

ROOT = r"C:/Users/1/WorkBuddy/spaces/2026_12_06_03-58-59/taleweaver"
MIG = os.path.join(ROOT, "storage", "migrations")
OUT = []


def say(s=""):
    OUT.append(s)
    print(s)


def build():
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA foreign_keys = ON")
    for p in sorted(glob.glob(os.path.join(MIG, "0*.sql"))):
        with open(p, encoding="utf-8") as fh:
            db.executescript(fh.read())
    db.execute("DELETE FROM documents")
    db.execute("DELETE FROM manuscript_groups")
    for g in range(20):
        db.execute("INSERT INTO manuscript_groups (id,title,sort_order) VALUES (?,?,?)",
                   (f"g{g}", f"第{g}卷", g))
        for s in range(10):
            db.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id) "
                       "VALUES (?,NULL,'chapter',?,?,?)",
                       (f"d-{g}-{s}", f"第{s}章", s, f"g{g}"))
    db.commit()
    return db


STRUCT_TABLES = ["operation_receipts", "branch_heads", "revisions",
                 "history_baselines", "manuscript_counts", "autosave_state", "documents"]

say("=" * 78)
say("r3_stmtcount · 「语句数 = 7」这条断言到底有没有在数语句数")
say("=" * 78)

# ---- A. 整表删实现 ----
db = build()
t0 = time.perf_counter()
n_bulk = 0
for t in STRUCT_TABLES:
    db.execute(f"DELETE FROM {t}")
    n_bulk += 1
db.execute("DELETE FROM manuscript_groups")
n_bulk += 1
db.commit()
t_bulk = (time.perf_counter() - t0) * 1000
say(f"\n[A] 整表删：语句数 {n_bulk} 条（if purge 块 7 + manuscript_groups 1），耗时 {t_bulk:.1f} ms")
say(f"    → 「结构表」按 §11.1 第 1-8 行口径 = 8 条，不是 7 条。")

# ---- B. 逐章循环实现（模拟回归） ----
db = build()
docs = [r[0] for r in db.execute("SELECT id FROM documents")]
t0 = time.perf_counter()
n_loop = 0
for d in docs:
    db.execute("DELETE FROM operation_receipts WHERE document_id = ?1", (d,)); n_loop += 1
    db.execute("DELETE FROM branch_heads WHERE document_id = ?1", (d,)); n_loop += 1
    db.execute("DELETE FROM revisions WHERE document_id = ?1", (d,)); n_loop += 1
    db.execute("DELETE FROM history_baselines WHERE document_id = ?1", (d,)); n_loop += 1
    db.execute("DELETE FROM manuscript_counts WHERE document_id = ?1", (d,)); n_loop += 1
    db.execute("DELETE FROM autosave_state WHERE document_id = ?1", (d,)); n_loop += 1
    db.execute("DELETE FROM documents WHERE id = ?1", (d,)); n_loop += 1
db.commit()
t_loop = (time.perf_counter() - t0) * 1000
say(f"\n[B] 逐章循环（模拟回归）：语句数 {n_loop} 条，耗时 {t_loop:.1f} ms")
say(f"    语句数比 = {n_loop / n_bulk:.0f}×，耗时比 = {t_loop / t_bulk:.1f}×")

# ---- C. 结论 ----
say("\n[C] 判决")
say(f"    逐章循环的 1400 条 DELETE 只用 {t_loop:.1f} ms，而落盘测试的上限是 **5000 ms**。")
say(f"    余量 {5000 / max(t_loop, 0.001):.0f}×。")
say("    → 如果实现退回逐章循环，该测试的 4 条断言全部仍然成立：")
say("        removed.documents == 200      ✅（逐章删也是 200）")
say("        elapsed.as_secs() < 5         ✅（毫秒级）")
say("        documents == 1                ✅")
say("        manuscript_groups == 1        ✅")
say("    → **测试全绿，保护不存在。** 这就是 doc/src/store.rs:3539 那句注释")
say("      「整表删 7 条 + 建 1 卷 1 章，与章数无关」的实际执行情况：")
say("      注释在说 7 条，代码里**没有任何一处在数**。")

say("\n[D] 这条与 R1 的关系")
say("    R1（我二轮报的）：「#24 写 7 条，实测 208 条」→ 数字错 → 假红风险。")
say("    本条：测试名与注释都声称在验语句数，实现里**零计数** → 假绿。")
say("    两者同源：**声称的判据与执行的判据不是同一个东西**。")
say("    R1 是「声称的数字 ≠ 实际数字」，本条是「声称在数 ≠ 真的在数」。")

say("\n[E] 修法（给出可执行的，不靠推演）")
say("    Rust 侧可用的计数手段，按可靠性排序：")
say("      1. `Connection::trace(Some(&mut tracer))`  —— rusqlite 的 trace 回调，")
say("         能在**不依赖 SQLite 编译选项**的情况下数出每条执行过的语句。")
say("      2. `sqlite3_stmt_status` / `PRAGMA` 无直接语句计数 API，不可用。")
say("      3. 解析 SQL 文本统计 DELETE 个数 —— 只能数源码，数不到运行时，")
say("         等于「验证实现与自己相同」，无意义。")
say("    → 推荐 1。断言写成 `assert_eq!(deletes.len(), 8)`（7 + manuscript_groups），")
say("      并加一条反向验证：把实现改成逐章循环时该断言必须红。")

with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "r3_stmtcount_out.txt"),
          "w", encoding="utf-8") as fh:
    fh.write("\n".join(OUT))
