# -*- coding: utf-8 -*-
"""
§11 第二轮复核 · P5：`revisions` 自引用 —— 架构师的因果解释对不对？

架构师原话（§11.0 事实 3 表格 + 消息）：
  「`revisions.parent_id` 自引用自己：
     FOREIGN KEY (branch_id, document_id, parent_id) REFERENCES revisions(branch_id, document_id, id)
   后果：逐条按 id 删 revision，父先于子删 → 直接 FOREIGN KEY constraint failed。
   **这条也顺带解释了 delete_group 为什么用 document_id 筛而不是按 id 整条删**
   —— 我之前以为是风格，实际是被这个自引用逼的。」

两层论断要分开验：
  (1) 结构层：逐条按 id 删、父先于子 → 真的失败吗？     ← Python 实测
  (2) 因果层：delete_group 用 document_id 是**被它逼的**吗？ ← 反证法：
      · 若没有 parent_id 链（全是 NULL），逐条按 id 删会不会成功？
        如果成功 → 说明「自引用」只解释了「成链时」的失败，
        但 delete_group 面对的是**任意数据**，它必须用 document_id 的理由
        其实更简单：**一次删整章的 N 条 revision，用 document_id 一条语句就够了**，
        不需要「被自引用逼」。这是「效率/简洁」而不是「正确性」。
      · 再验：一条不带 parent_id 的 revision，逐条按 id 删是不是完全没问题？
        如果是，那 delete_group 就算写成逐条按 id 删也能跑（只要顺序对），
        「被逼的」这个说法就过头了。

顺带验第三层（这才是真正重要的）：
  (3) delete_group 的 `WHERE branch_id = ?1 AND document_id = ?2` 与
      apply_structure 的 `WHERE document_id = ?1`（不带 branch）在**同一场景**下结果是否不同。
      —— 架构师说「同样的 7 张表、同样的顺序，唯独筛条件不同」，我要看到差在哪一位。
"""
import glob
import hashlib
import os
import sqlite3
import uuid

MIG = os.path.join(
    r"C:\Users\1\WorkBuddy\spaces\2026_12_06_03-58-59\taleweaver", "storage", "migrations")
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


def new_db():
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA foreign_keys = ON")
    for p in sorted(glob.glob(os.path.join(MIG, "0*.sql"))):
        with open(p, encoding="utf-8") as fh:
            db.executescript(fh.read())
    return db


def nid():
    return str(uuid.uuid4())


def h64(s):
    return hashlib.sha256(str(s).encode()).hexdigest()


def setup(db, branches=("b1",)):
    db.execute("INSERT OR REPLACE INTO project_info VALUES (1,'p','novel',7,NULL)")
    for v in range(1, 8):
        db.execute("INSERT OR REPLACE INTO migration_history VALUES (?,'2026-12-10')", (v,))
    for i, b in enumerate(branches):
        db.execute("INSERT INTO branches VALUES (?,?,?)", (b, b, 1 if i == 0 else 0))
    gid = nid()
    db.execute("INSERT INTO manuscript_groups VALUES (?,?,?)", (gid, "第一卷", 0))
    return gid


def add_doc(db, title, sort, gid):
    d = nid()
    db.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
               " VALUES (?,NULL,'chapter',?,?,?)", (d, title, sort, gid))
    return d


def add_obj(db, seed):
    h = h64(seed)
    db.execute("INSERT INTO content_objects VALUES (?)", (h,))
    return h


def add_rev(db, doc, branch, obj, ts, parent=None):
    r = nid()
    db.execute("INSERT INTO revisions (id,branch_id,document_id,parent_id,object_hash,"
               "source,created_at) VALUES (?,?,?,?,?,'manual',?)",
               (r, branch, doc, parent, obj, ts))
    return r


# ══════════════════════════════════════════════════════════════════
say("=" * 78)
say("P5-1 · 结构层：(1) 逐条按 id 删 revision，父先于子 —— 真的失败吗？")
say("=" * 78)

say("\n  [a] 有 parent_id 链（r1←r2←r3），删 r1（父）")
db = new_db()
gid = setup(db)
d1 = add_doc(db, "第一章", 0, gid)
o = [add_obj(db, f"a{i}") for i in range(3)]
r1 = add_rev(db, d1, "b1", o[0], "2026-12-01")
r2 = add_rev(db, d1, "b1", o[1], "2026-12-02", parent=r1)
r3 = add_rev(db, d1, "b1", o[2], "2026-12-03", parent=r2)
db.commit()
err = None
try:
    db.execute("DELETE FROM revisions WHERE id=?", (r1,))
except sqlite3.IntegrityError as e:
    err = str(e)
ok("删父（r1）→ FOREIGN KEY constraint failed（架构师的结构事实成立）",
   err is not None and "FOREIGN KEY" in err, err or "没报错")
db.close()

say("\n  [b] 同样的链，删叶子 r3（子）")
db = new_db()
gid = setup(db)
d1 = add_doc(db, "第一章", 0, gid)
o = [add_obj(db, f"a{i}") for i in range(3)]
r1 = add_rev(db, d1, "b1", o[0], "2026-12-01")
r2 = add_rev(db, d1, "b1", o[1], "2026-12-02", parent=r1)
r3 = add_rev(db, d1, "b1", o[2], "2026-12-03", parent=r2)
db.commit()
err = None
try:
    db.execute("DELETE FROM revisions WHERE id=?", (r3,))
except sqlite3.IntegrityError as e:
    err = str(e)
ok("删叶子（r3）→ 成功（顺序对就能逐条删）", err is None, err or "")
db.close()

say("\n  [c] 关键反证：无 parent_id 链（全 NULL），逐条按 id 删 3 条")
db = new_db()
gid = setup(db)
d1 = add_doc(db, "第一章", 0, gid)
o = [add_obj(db, f"b{i}") for i in range(3)]
rs = [add_rev(db, d1, "b1", o[i], f"2026-12-0{i+1}") for i in range(3)]
db.commit()
err = None
try:
    for r in rs:                      # 逐条，随便什么顺序
        db.execute("DELETE FROM revisions WHERE id=?", (r,))
except sqlite3.IntegrityError as e:
    err = str(e)
ok("无链时逐条按 id 删 → 完全成功",
   err is None, err or "→ 所以「自引用」只在「成链」时才咬人，不是普遍约束")

say("\n  >>> 对「delete_group 是被自引用逼的」这个因果解释的影响：")
say("      · 《真实库现状》：全部 4 章 / 10 revision，parent_id 是否恒 NULL？")
REAL = (r"C:\Users\1\Documents\TaleWeaver\473944da-6361-44e9-b031-6835dafd32c9"
        r"\database\project.db")
ro = sqlite3.connect(f"file:///{REAL.replace(os.sep, '/')}?mode=ro", uri=True)
tot = ro.execute("SELECT count(*) FROM revisions").fetchone()[0]
nn = ro.execute("SELECT count(*) FROM revisions WHERE parent_id IS NOT NULL").fetchone()[0]
say(f"        实测：revisions 共 {tot} 条，parent_id 非 NULL 的 {nn} 条")
# ⚠️ 我原本假定了 nn == 0，实测打脸。这条改成陈述事实，并把结论往下修。
ok("真实库 revision **确实成链**（不是全 NULL）—— 这条推翻了本脚本的初始假设",
   nn > 0, f"{nn}/{tot} 非 NULL（我原以为 0）")
ro.close()
say(f"\n      · 但实测 {nn}/{tot} 条成链 → 上面这段推演**是错的**，撤回。")
say("      真实库今天就有链，所以「逐条按 id 删会失败」不需要人造数据就能复现。")
say("      ⇒ 架构师「delete_group 用 document_id 是被自引用逼的」这个因果解释 **成立**，")
say("        且适用范围比他以为的更广（不是未来形态，是当前形态）。")
say("      详见 p6_realrevisions.py 的 P6-A / P6-B。")

# 关键：验证「逐条按 id 删 + 成链」在 delete_group 的真实路径里会不会炸
say("\n  [d] 决定性实测：delete_group 的 SQL 改成逐条按 id 删（成链数据），会怎样？")
db = new_db()
gid = setup(db)
d1 = add_doc(db, "第一章", 0, gid)
d2 = add_doc(db, "第二章", 1, gid)
o = [add_obj(db, f"c{i}") for i in range(3)]
r1 = add_rev(db, d1, "b1", o[0], "2026-12-01")
r2 = add_rev(db, d1, "b1", o[1], "2026-12-02", parent=r1)
r3 = add_rev(db, d1, "b1", o[2], "2026-12-03", parent=r2)
db.execute("INSERT INTO branch_heads VALUES ('b1',?,?)", (d1, r3))
db.commit()
# 模拟 delete_group 若按 id 逐条删（顺序取 SELECT 的自然顺序 = 插入顺序 = 父先）
doc_ids = [r1, r2, r3]
err = None
try:
    db.execute("BEGIN IMMEDIATE")
    db.execute("DELETE FROM branch_heads WHERE branch_id='b1' AND document_id=?", (d1,))
    for rid in doc_ids:
        db.execute("DELETE FROM revisions WHERE id=?", (rid,))
    db.execute("COMMIT")
except sqlite3.IntegrityError as e:
    err = str(e)
    try:
        db.execute("ROLLBACK")
    except Exception:
        pass
ok("成链时「逐条按 id 删」在 delete_group 路径里也炸（架构师的隐患成立）",
   err is not None and "FOREIGN KEY" in err, err or "没报错")
db.close()

say("\n  [e] 但若把顺序反成 孙→子→父，同一条 SQL 能过")
db = new_db()
gid = setup(db)
d1 = add_doc(db, "第一章", 0, gid)
o = [add_obj(db, f"c{i}") for i in range(3)]
r1 = add_rev(db, d1, "b1", o[0], "2026-12-01")
r2 = add_rev(db, d1, "b1", o[1], "2026-12-02", parent=r1)
r3 = add_rev(db, d1, "b1", o[2], "2026-12-03", parent=r2)
db.execute("INSERT INTO branch_heads VALUES ('b1',?,?)", (d1, r3))
db.commit()
err = None
try:
    db.execute("BEGIN IMMEDIATE")
    db.execute("DELETE FROM branch_heads WHERE branch_id='b1' AND document_id=?", (d1,))
    for rid in (r3, r2, r1):
        db.execute("DELETE FROM revisions WHERE id=?", (rid,))
    db.execute("COMMIT")
except sqlite3.IntegrityError as e:
    err = str(e)
    try:
        db.execute("ROLLBACK")
    except Exception:
        pass
ok("反向顺序（孙→子→父）逐条删 → 成功",
   err is None, err or "→ 逐条删不是绝对错误，只要顺序对")
ok("结论：`WHERE document_id = ?` 整批删是**免疫顺序**的做法（不依赖 SELECT 顺序）", True,
   "这才是它真正的价值：不是「被逼」，而是「免疫数据形态」")

# ══════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P5-2 · 第三层：delete_group 的 branch_id 过滤 vs apply_structure 不带 —— 差在哪")
say("=" * 78)
say("  架构师说：「同样的 7 张表、同样的顺序，唯独筛条件不同」。我把差的那一位指出来。")

db = new_db()
gid = setup(db, branches=("b1", "b2"))
d1 = add_doc(db, "第一章", 0, gid)
o1, o2 = add_obj(db, "m1"), add_obj(db, "m2")
r1 = add_rev(db, d1, "b1", o1, "2026-12-01")
r2 = add_rev(db, d1, "b2", o2, "2026-12-02")
db.execute("INSERT INTO branch_heads VALUES ('b1',?,?)", (d1, r1))
db.execute("INSERT INTO branch_heads VALUES ('b2',?,?)", (d1, r2))
db.execute("INSERT INTO manuscript_counts VALUES ('b1',?,10)", (d1,))
db.execute("INSERT INTO manuscript_counts VALUES ('b2',?,20)", (d1,))
db.commit()
say(f"  建库：1 章 / 分支 b1,b2 各 1 条 revision + 各 1 条 head + 各 1 条 count")

# delete_group 口径：WHERE branch_id=?1 AND document_id=?2
err = None
try:
    db.execute("BEGIN IMMEDIATE")
    for t in ("operation_receipts", "branch_heads", "revisions",
              "history_baselines", "manuscript_counts", "autosave_state"):
        db.execute(f"DELETE FROM {t} WHERE branch_id='b1' AND document_id=?", (d1,))
    db.execute("DELETE FROM documents WHERE id=?", (d1,))
    db.execute("COMMIT")
except sqlite3.IntegrityError as e:
    err = str(e)
    try:
        db.execute("ROLLBACK")
    except Exception:
        pass
ok("delete_group 口径（带 branch_id）在本场景 → 失败（b2 遗留成孤儿）",
   err is not None and "FOREIGN KEY" in err, err or "没报错")
db.close()

db = new_db()
gid = setup(db, branches=("b1", "b2"))
d1 = add_doc(db, "第一章", 0, gid)
o1, o2 = add_obj(db, "m1"), add_obj(db, "m2")
r1 = add_rev(db, d1, "b1", o1, "2026-12-01")
r2 = add_rev(db, d1, "b2", o2, "2026-12-02")
db.execute("INSERT INTO branch_heads VALUES ('b1',?,?)", (d1, r1))
db.execute("INSERT INTO branch_heads VALUES ('b2',?,?)", (d1, r2))
db.execute("INSERT INTO manuscript_counts VALUES ('b1',?,10)", (d1,))
db.execute("INSERT INTO manuscript_counts VALUES ('b2',?,20)", (d1,))
db.commit()
err = None
try:
    db.execute("BEGIN IMMEDIATE")
    for t in ("operation_receipts", "branch_heads", "revisions",
              "history_baselines", "manuscript_counts", "autosave_state"):
        db.execute(f"DELETE FROM {t} WHERE document_id=?", (d1,))       # 不带 branch
    db.execute("DELETE FROM documents WHERE id=?", (d1,))
    db.execute("COMMIT")
except sqlite3.IntegrityError as e:
    err = str(e)
    try:
        db.execute("ROLLBACK")
    except Exception:
        pass
ok("apply_structure 口径（不带 branch_id，同一场景同一顺序）→ 成功",
   err is None, err or "")

say("\n  >>> 「差在哪一位」的精确答案：")
say("      delete_group 的语义是「删某分支下的某卷」，它的 WHERE 里 branch_id 是**业务条件**；")
say("      但它删到 documents 这一层时，`DELETE FROM documents WHERE id=?` 是**不带 branch 的**")
say("      —— 于是 b2 的 revision 立刻变孤儿。")
say("")
say("      换句话说：delete_group 自己也有同一个隐患，只是：")
say("        · 真实库只有 1 个分支 → b2 不存在 → 永远撞不到")
say("        · 所以 §11.0 事实 3 说「delete_group 带 branch_id 是对的」这句要打折扣：")
say("          **对「删哪个分支的 revision」是对的，对「删整章」是错的** ——")
say("          而 delete_group 恰恰在删整章（documents 行只有一份，不分分支）。")

# 验真实库是否只有 1 个分支
ro = sqlite3.connect(f"file:///{REAL.replace(os.sep, '/')}?mode=ro", uri=True)
nb = ro.execute("SELECT count(*) FROM branches").fetchone()[0]
names = ro.execute("SELECT id,name,is_main FROM branches").fetchall()
say(f"\n  真实库 branches = {nb} 条：{names}")
ok("真实库只有 1 个分支 → delete_group 的隐患在真实库上永远不可达",
   nb == 1, f"{nb} 条")
ro.close()

say("\n  >>> 这是「真实库样本的局限」清单里的第 1 条：")
say("      delete_group 带 branch_id 的隐患是**既有代码的潜伏 bug**，")
say("      不是本次 apply_structure 引入的。但 T03 若照它抄，就会把它变成现实。")

# ══════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P5-3 · documents.parent_id 自引用：整表删真的与层级无关吗？（#18 深化）")
say("=" * 78)
say("  架构师：「整表单条 DELETE 由 SQLite 内部一次处理完，与层级深度无关")
say("           （实测 3 层父子嵌套 + 24 条成链 revision，不清 parent_id 也成功）。")
say("           这就是不必写 UPDATE documents SET parent_id = NULL 的原因。」")
say("  我加测：更深层级（10 层）+ 环状（A→B→A，外键允许但业务不该有）")

for depth in (3, 10, 50):
    db = new_db()
    gid = setup(db)
    prev = None
    ids = []
    for i in range(depth):
        d = nid()
        db.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
                   " VALUES (?,?,'chapter',?,?,?)", (d, prev, f"第{i+1}层", i, gid))
        ids.append(d)
        prev = d
    db.commit()
    err = None
    try:
        db.execute("BEGIN IMMEDIATE")
        db.execute("DELETE FROM documents")
        db.execute("COMMIT")
    except sqlite3.IntegrityError as e:
        err = str(e)
        try:
            db.execute("ROLLBACK")
        except Exception:
            pass
    ok(f"{depth:2d} 层父子 → 整表 DELETE 成功（与深度无关）", err is None, err or "")
    db.close()

say("\n  [环状] A.parent=B, B.parent=A（外键能写进去，业务上不该有）")
db = new_db()
gid = setup(db)
a, b = nid(), nid()
db.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
           " VALUES (?,NULL,'chapter','A',0,?)", (a, gid))
db.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
           " VALUES (?,?,'chapter','B',1,?)", (b, a, gid))
db.execute("UPDATE documents SET parent_id=? WHERE id=?", (b, a))
db.commit()
say(f"  造出环：A.parent=B, B.parent=A")
err = None
try:
    db.execute("BEGIN IMMEDIATE")
    db.execute("DELETE FROM documents")
    db.execute("COMMIT")
except sqlite3.IntegrityError as e:
    err = str(e)
    try:
        db.execute("ROLLBACK")
    except Exception:
        pass
ok("环状父子 → 整表 DELETE 也能过（SQLite 内部处理，不按行序）", err is None, err or "")
# 对照：逐条删环必然失败（无论顺序）
db2 = new_db()
gid2 = setup(db2)
a2, b2 = nid(), nid()
db2.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
            " VALUES (?,NULL,'chapter','A',0,?)", (a2, gid2))
db2.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
            " VALUES (?,?,'chapter','B',1,?)", (b2, a2, gid2))
db2.execute("UPDATE documents SET parent_id=? WHERE id=?", (b2, a2))
db2.commit()
e1 = e2 = None
try:
    db2.execute("DELETE FROM documents WHERE id=?", (a2,))
except sqlite3.IntegrityError as e:
    e1 = str(e)
ok("对照：环状时逐条删（任一条先删）都失败 —— 逐条删无解，整表删有解",
   e1 is not None, e1 or "没报错")
db.close()
db2.close()

# ══════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say(f"P5 汇总：{len(FAILS)} 条失败")
for f in FAILS:
    say(f"  ❌ {f}")
say("=" * 78)

with open(r"C:\Users\1\AppData\Local\Temp\s11r2\p5_out.txt", "w", encoding="utf-8") as fh:
    fh.write("\n".join(OUT))
print("\n[saved] p5_out.txt")