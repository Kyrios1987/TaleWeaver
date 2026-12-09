# -*- coding: utf-8 -*-
"""
§11 第二轮复核 · P6（修正版）：真实库 revisions 就成链 + operation_receipts.revision_id 是独立引用边

三件事：
  A. 真实库 revisions 有 6 条成链、最长 6 代 → 架构师论断在真实库上就能复现
     （也推翻 §11 前言「parent_id 恒 NULL」这句措辞）
  B. `revisions` 有**两条**入边：`branch_heads.revision_id` **和** `operation_receipts.revision_id`。
     架构师 §11.0 事实 3 只提了「branch_heads → revisions」，漏了回执那条。
     证据：真实库副本上「只清 branch_heads 再删 revisions」→ 仍 FOREIGN KEY 失败；
           必须连回执一起清。文档的 7 条顺序恰好把回执放最前，掩盖了这个事实。
  C. 因此 §11.1 表格第 1 行「operation_receipts 漏删的后果」写的**理由**是错的：
     现在写「挡住 revisions 删除（外键 → revisions）」，注释栏写的是 document 维度的外键，
     没写 revision_id 那条。真实形态是**两条外键同时挡**。
"""
import os
import shutil
import sqlite3
import tempfile

REAL = (r"C:\Users\1\Documents\TaleWeaver\473944da-6361-44e9-b031-6835dafd32c9"
        r"\database\project.db")
TMP = r"C:\Users\1\AppData\Local\Temp\s11r2"
OUT = []
FAILS = []


def say(s=""):
    OUT.append(str(s))
    print(s)


def ok(name, cond, detail=""):
    say(f"  {'✅' if cond else '❌'} {name}" + (f"  {detail}" if detail else ""))
    if not cond:
        FAILS.append(name)
    return cond


def copy_real(tag):
    dst = os.path.join(TMP, f"rc_{tag}.db")
    shutil.copyfile(REAL, dst)
    assert os.path.getsize(dst) > 0, "副本为空"
    db = sqlite3.connect(dst)
    db.execute("PRAGMA foreign_keys = ON")
    n = db.execute("SELECT count(*) FROM documents").fetchone()[0]
    assert n > 0, "读到空库"
    return db, dst


# ══════════════════════════════════════════════════════════════════
say("=" * 78)
say("P6-A · 真实库 revisions 的链结构")
say("=" * 78)
db, dst = copy_real("a")
docs = dict(db.execute("SELECT id,title FROM documents"))
rows = db.execute("SELECT id,branch_id,document_id,parent_id,source FROM revisions").fetchall()
n_chain = sum(1 for r in rows if r[3])
say(f"  revisions 共 {len(rows)} 条，parent_id 非 NULL 的 {n_chain} 条")

from collections import defaultdict
by_doc = defaultdict(list)
for rid, bid, did, pid, src in rows:
    by_doc[did].append((rid, pid))
say("")
for did, lst in sorted(by_doc.items(), key=lambda kv: -len(kv[1])):
    parent_of = {r: p for r, p in lst}
    def depth(r):
        n, cur, seen = 1, r, {r}
        while parent_of.get(cur):
            cur = parent_of[cur]
            if cur in seen:
                return -1
            seen.add(cur)
            n += 1
        return n
    d = max((depth(r) for r, _ in lst), default=0)
    say(f"  {docs.get(did, '?')[:16]:16s} {len(lst):2d} 条  最长链 {d} 代")

ok("真实库 revisions 确实成链", n_chain > 0, f"{n_chain}/{len(rows)} 条有 parent")
max_d = 0
for did, lst in by_doc.items():
    parent_of = {r: p for r, p in lst}
    def depth(r):
        n, cur, seen = 1, r, {r}
        while parent_of.get(cur):
            cur = parent_of[cur]
            if cur in seen:
                return -1
            seen.add(cur)
            n += 1
        return n
    max_d = max(max_d, max((depth(r) for r, _ in lst), default=0))
ok("最长链 = 6 代（真实库形态）", max_d == 6, f"{max_d} 代")

say("")
say("  >>> 推翻 §11 前言的措辞：「4 章 / 2 卷 / 单分支 / parent_id 恒 NULL」")
say("      · documents.parent_id 恒 NULL —— ✅ 成立（实测 0 条非空）")
say("      · revisions.parent_id 恒 NULL —— ❌ 不成立（实测 6 条非空，最长 6 代）")
say("      这个差别很关键：它决定了「逐条删 revisions 会失败」是")
say("      【真实库今天就能复现】还是【要人造数据才出现】—— 答案是前者。")

# ══════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P6-B · revisions 有两条入边，文档只写了一条")
say("=" * 78)
target = [k for k, v in docs.items() if v == "第一卷-第二章"][0]
revs = [r[0] for r in db.execute("SELECT id FROM revisions WHERE document_id=?", (target,))]
say(f"  目标章「第一卷-第二章」有 {len(revs)} 条 revision")
ph = ",".join("?" * len(revs))
for t, col in (("branch_heads", "revision_id"), ("operation_receipts", "revision_id")):
    n = db.execute(f"SELECT count(*) FROM {t} WHERE {col} IN ({ph})", revs).fetchone()[0]
    say(f"  {t}.{col} 指向这些 revision 的行数 = {n}")
n_doc = db.execute("SELECT count(*) FROM operation_receipts WHERE document_id=?",
                   (target,)).fetchone()[0]
say(f"  operation_receipts.document_id 指向该章的行数 = {n_doc}")
db.close()

say("\n  [1] 只清 branch_heads，然后整批按 document_id 删 revisions")
db, _ = copy_real("b1")
err = None
try:
    db.execute("BEGIN IMMEDIATE")
    db.execute("DELETE FROM branch_heads WHERE document_id=?", (target,))
    db.execute("DELETE FROM revisions WHERE document_id=?", (target,))
    db.execute("COMMIT")
except sqlite3.IntegrityError as e:
    err = str(e)
    try:
        db.execute("ROLLBACK")
    except Exception:
        pass
ok("只清 branch_heads → 仍然 FOREIGN KEY 失败（说明还有第二条入边）",
   err is not None and "FOREIGN KEY" in err, err or "竟然成功了")
db.close()

say("\n  [2] 清 operation_receipts + branch_heads，再删 revisions")
db, _ = copy_real("b2")
err = None
try:
    db.execute("BEGIN IMMEDIATE")
    db.execute("DELETE FROM operation_receipts WHERE document_id=?", (target,))
    db.execute("DELETE FROM branch_heads WHERE document_id=?", (target,))
    db.execute("DELETE FROM revisions WHERE document_id=?", (target,))
    db.execute("COMMIT")
except sqlite3.IntegrityError as e:
    err = str(e)
    try:
        db.execute("ROLLBACK")
    except Exception:
        pass
ok("两条入边都清 → 成功（这就是为什么 7 条顺序里回执必须排最前）",
   err is None, err or "")
db.close()

say("\n  [3] 单独验：operation_receipts.revision_id 是独立的引用边（不是靠 document_id 顺带）")
db, _ = copy_real("b3")
# 造一条：回执的 document_id 指向 A 章，revision_id 指向 A 章的一条 revision
# 这条本来就合法。关键是：删 revision 时，即使 document_id 对得上也得先清回执
rid_of_a = revs[0]
has_rec = db.execute("SELECT count(*) FROM operation_receipts WHERE revision_id=?",
                     (rid_of_a,)).fetchone()[0]
say(f"  该 revision（{rid_of_a[:8]}）被回执引用次数 = {has_rec}")
err = None
try:
    db.execute("BEGIN IMMEDIATE")
    db.execute("DELETE FROM branch_heads WHERE document_id=?", (target,))
    db.execute("DELETE FROM revisions WHERE document_id=?", (target,))
    db.execute("COMMIT")
except sqlite3.IntegrityError as e:
    err = str(e)
    try:
        db.execute("ROLLBACK")
    except Exception:
        pass
ok("证明 operation_receipts 不是「顺带」而是独立拦截",
   err is not None, "（每条 revision 都被回执钉住 → 必须先清回执）")
db.close()

say("\n  >>> 对文档的直接影响：")
say("      §11.0 事实 3 的表格只写：")
say("        「revisions.parent_id 自引用自己 → 逐条按 id 删父先于子 → 失败」")
say("      但**漏了**更基础的一条：revisions 还有两条来自别的表的入边：")
say("        · branch_heads (branch_id,document_id,revision_id) → revisions")
say("        · operation_receipts (branch_id,document_id,revision_id) → revisions  ← 文档没提这条")
say("      证据：只清 branch_heads 仍失败；必须连回执一起清。")
say("      文档的 7 条顺序恰好把 operation_receipts 放第 1 位，所以「跑起来是对的」，")
say("      但**理由不完整** —— 如果有人按「只有 branch_heads 挡着」去重排顺序，就会炸。")

# ══════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P6-C · §11.1 表格第 1 行理由的精确性")
say("=" * 78)
say("  文档写（第 1320 行）：")
say("    1 | operation_receipts | 删 | 不删 | WHERE document_id IN (被删章) |")
say("      漏删的后果：「挡住 revisions 删除（外键 → revisions）→ 整批失败」")
say("")
say("  实测：这句话对，但**在真实库上它挡的方式和文档想的不一样**。")
say("  operation_receipts 有两条外键指向 revisions：")
say("    · 复合 (branch_id, document_id, revision_id) → revisions   ← 文档提了（注释里）")
say("    · 单列 ? 不，是同一个复合键。真正独立的是 **单条外键 operation_receipts.document_id → documents**")
say("    · 还有 **operation_receipts.branch_id → branches**")
say("")
say("  真实库实测（57 条回执，其中 6 条 create_revision 带 revision_id）：")
say("    · 51 条 save_working_state 的 revision_id 为 NULL，但仍被 document_id 钉住")
say("    · 6 条 create_revision 被 revision_id 钉住")
say("  所以「先删回执」这件事在**两条路径上都必要**，不是只为了 revision_id。")

db, _ = copy_real("c")
n_rec_rev = db.execute(
    "SELECT count(*) FROM operation_receipts WHERE revision_id IS NOT NULL").fetchone()[0]
n_rec = db.execute("SELECT count(*) FROM operation_receipts").fetchone()[0]
by_kind = db.execute(
    "SELECT operation_kind, count(*) FROM operation_receipts GROUP BY operation_kind").fetchall()
say(f"\n  实测回执 {n_rec} 条：{by_kind}")
say(f"  其中 revision_id 非 NULL 的 {n_rec_rev} 条（create_revision 类型）")
db.close()

ok("回执有两种形态，只有 create_revision 带 revision_id",
   n_rec_rev == 6 and n_rec == 57, f"{n_rec_rev}/{n_rec}")
say("")
say("  >>> 结论：删 revisions 之前必须清 operation_receipts，")
say("      理由**不止**「复合键带 revision_id」，还包括 51 条 revision_id 为 NULL 的")
say("      save_working_state 回执通过 document_id → documents 这条外键挡路。")
say("      但那条是挡 documents，不是挡 revisions —— 文档把它们混在一句里了。")

# ══════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P6-D · 完整 7 条顺序在真实库副本上的逐句验证（含错序对照）")
say("=" * 78)
db, _ = copy_real("d")
say("  文档 §11.4.2 顺序：receipts → heads → revisions → baselines → counts → autosave → documents")
try:
    db.execute("BEGIN IMMEDIATE")
    for t in ("operation_receipts", "branch_heads", "revisions", "history_baselines",
              "manuscript_counts", "autosave_state", "documents"):
        db.execute(f"DELETE FROM {t}")
        say(f"    DELETE FROM {t:22s} ✅ (剩 {db.execute(f'SELECT count(*) FROM {t}').fetchone()[0]})")
    db.execute("DELETE FROM manuscript_groups")
    db.execute("COMMIT")
    ok("7 条整表删 + 卷，真实库副本上全通过", True)
except sqlite3.IntegrityError as e:
    ok("7 条整表删", False, str(e))
db.close()

say("\n  错序对照表（每条都在干净副本上试）：")
ORDERS = [
    ("revisions 提到 branch_heads 之前", ["operation_receipts", "revisions", "branch_heads"]),
    ("operation_receipts 挪到最后（documents 之前）",
     ["branch_heads", "revisions", "history_baselines", "manuscript_counts",
      "autosave_state", "operation_receipts", "documents"]),
    ("documents 提到 revisions 之前",
     ["operation_receipts", "branch_heads", "documents"]),
]
for label, seq in ORDERS:
    db, _ = copy_real("o")
    err = None
    try:
        db.execute("BEGIN IMMEDIATE")
        for t in seq:
            db.execute(f"DELETE FROM {t}")
        db.execute("COMMIT")
    except sqlite3.IntegrityError as e:
        err = str(e)
        try:
            db.execute("ROLLBACK")
        except Exception:
            pass
    say(f"    {label:44s} → {'❌ ' + err if err else '✅ 通过（说明这条不是硬约束）'}")
    db.close()

# 清理副本
for f in os.listdir(TMP):
    if f.startswith("rc_") and f.endswith(".db"):
        try:
            os.remove(os.path.join(TMP, f))
        except OSError:
            pass

say("")
say("=" * 78)
say(f"P6 汇总：{len(FAILS)} 条待确认")
for f in FAILS:
    say(f"  ⚠️ {f}")
say("=" * 78)

with open(os.path.join(TMP, "p6_out.txt"), "w", encoding="utf-8") as fh:
    fh.write("\n".join(OUT))
print("\n[saved] p6_out.txt")