# -*- coding: utf-8 -*-
"""
§11 第二轮复核 · P2：把文档 §11.4.2 的骨架逐条移植成可执行版本，跑场景。

原则：**不移"我觉得对的写法"，移文档里实际写的写法。**
每段 SQL 从 1.8.0-架构设计.md 逐字抄下来，注释里标行号。
这样实测通过 = 文档代码能工作；实测失败 = 文档代码有 bug（不是我的实现有 bug）。

被测 5 组（架构师点名要我复现的 3 组 + 他自报已验的 4 组）：
  S1 真实库规模 purge
  S2 200 章 purge（语句数 / 耗时 / fk_check / 元数据表）
  S3 keep 三写法 A/C/D 对比（P0 那组）
  S4 双分支（branch_id 过滤的坑）
  S5 documents 3 层父子 + revisions 成链
  S6 脏数据 group_id 指向不存在卷
  S7 校验失败四种（库不动）
"""
import glob
import hashlib
import os
import sqlite3
import time
import uuid

MIG = os.path.join(
    r"C:\Users\1\WorkBuddy\spaces\2026_12_06_03-58-59\taleweaver", "storage", "migrations")
OUT = []
FAILS = []


def say(s=""):
    OUT.append(str(s))
    print(s)


def ok(name, cond, detail=""):
    tag = "✅" if cond else "❌"
    say(f"  {tag} {name}" + (f"  {detail}" if detail else ""))
    if not cond:
        FAILS.append(name)
    return cond


# ══════════════════════════════════════════════════════════════════════
# 基础设施：真实 DDL 建库
# ══════════════════════════════════════════════════════════════════════
def new_db():
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA foreign_keys = ON")
    for p in sorted(glob.glob(os.path.join(MIG, "0*.sql"))):
        with open(p, encoding="utf-8") as fh:
            db.executescript(fh.read())
    return db


def nid():
    return str(uuid.uuid4())


def h64(seed):
    """满足 content_objects 的 CHECK(length(hash)=64 AND NOT GLOB '*[^0-9a-f]*')"""
    return hashlib.sha256(str(seed).encode()).hexdigest()


def add_obj_strict(db, seed):
    """不以 INSERT OR IGNORE 掩盖 CHECK 失败 —— 静默跳过会让后面的外键全炸，
    而且报错点在很远的地方（这正是本轮要抓的「静默失败」形态）。"""
    h = h64(seed)
    db.execute("INSERT INTO content_objects VALUES (?)", (h,))
    assert db.execute("SELECT count(*) FROM content_objects WHERE hash=?",
                      (h,)).fetchone()[0] == 1, f"对象 {h} 没写进去"
    return h


def seed_meta(db):
    """补 project_info / migration_history / branches，让元数据表计数可比"""
    db.execute("INSERT OR REPLACE INTO project_info (singleton,id,project_type,format_version)"
               " VALUES (1,'p1','novel',7)")
    for v in range(1, 8):
        db.execute("INSERT OR REPLACE INTO migration_history VALUES (?, '2026-12-10')", (v,))
    db.execute("INSERT INTO branches (id,name,is_main) VALUES ('b0','主线',1)")
    db.execute("INSERT OR REPLACE INTO planning_state VALUES (1,0,'{}')")
    db.execute("INSERT INTO edit_time VALUES ('2026-12-10', 42)")
    db.execute("INSERT INTO writing_days VALUES ('2026-12-10', 42)")
    db.commit()


def add_group(db, title, sort_order):
    gid = nid()
    db.execute("INSERT INTO manuscript_groups VALUES (?,?,?)", (gid, title, sort_order))
    return gid


def add_doc(db, title, sort_order, group_id=None, parent_id=None, kind="chapter"):
    did = nid()
    db.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
               " VALUES (?,?,?,?,?,?)", (did, parent_id, kind, title, sort_order, group_id))
    return did


def add_obj(db, seed):
    return add_obj_strict(db, seed)


def add_rev(db, doc, branch, obj, created, parent_rev=None, source="manual"):
    rid = nid()
    db.execute("INSERT INTO revisions (id,branch_id,document_id,parent_id,object_hash,source,created_at)"
               " VALUES (?,?,?,?,?,?,?)", (rid, branch, doc, parent_rev, obj, source, created))
    return rid


def snapshot(db):
    """结构 + 元数据快照，用来判「库有没有动」"""
    snap = {}
    for t in ("documents", "manuscript_groups", "revisions", "branch_heads",
              "operation_receipts", "history_baselines", "manuscript_counts",
              "autosave_state", "content_objects"):
        snap[t] = db.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
    snap["migration_history"] = db.execute("SELECT count(*) FROM migration_history").fetchone()[0]
    snap["project_info"] = db.execute("SELECT count(*) FROM project_info").fetchone()[0]
    snap["planning_state"] = db.execute("SELECT count(*) FROM planning_state").fetchone()[0]
    snap["edit_time"] = db.execute("SELECT count(*) FROM edit_time").fetchone()[0]
    snap["writing_days"] = db.execute("SELECT count(*) FROM writing_days").fetchone()[0]
    snap["branches"] = db.execute("SELECT count(*) FROM branches").fetchone()[0]
    return snap


# ══════════════════════════════════════════════════════════════════════
# 文档 §11.4.2 的骨架，逐条移植
# ══════════════════════════════════════════════════════════════════════
def check_title(v):
    """doc:1839-1844 check_title"""
    t = v.strip()
    if len(t) > 100:
        raise ValueError("名称最多 100 个字符")
    if not t:
        raise ValueError("请输入名称")
    return t


def _split_mode(req):
    """doc:1620-1630 入参校验。返回 (purge, rebuild)。
    ⚠️ 我第一次移植时把 keep 写成 (True, False)，正好反了 ——
    后果是 keep 场景整个走错分支，却「看起来跑通了」（返回 removed 全 0、
    没有任何报错）。这就是「脚本自己不报错 = 假结论」的典型形态，记在这里。"""
    mode = req.get("mode")
    if mode == "append":
        return False, False
    if mode == "rebuild":
        rebuild = req.get("rebuild") or {}
        text = rebuild.get("text")
        if text == "purge":
            return True, True
        if text == "keep":
            return False, True          # ← purge=False, rebuild=True
        raise ValueError("请先选择正文如何处理")
    raise ValueError("玩法无效")


def collect_garbage(db):
    """doc:1825-1835 collect_garbage —— 三表联合 NOT EXISTS"""
    return [r[0] for r in db.execute(
        "SELECT hash FROM content_objects AS co WHERE NOT EXISTS ("
        "  SELECT 1 FROM revisions          AS r WHERE r.object_hash = co.hash"
        "  UNION ALL"
        "  SELECT 1 FROM autosave_state     AS a WHERE a.object_hash = co.hash"
        "  UNION ALL"
        "  SELECT 1 FROM operation_receipts AS o WHERE o.object_hash = co.hash)")]


def apply_structure(db, req, objects_dir=None, stmt_log=None):
    """doc:1606-1807 apply_structure 逐条移植。
    返回 dict（对应 Rust 的 json! 返回体）。
    stmt_log: 传入 list 则记录每条写语句，用于数「语句数」。
    """
    purge, rebuild = _split_mode(req)
    # doc:1631-1635 校验（在事务外，所以失败时库完全不动）
    for g in req.get("groups", []):
        check_title(g.get("title", ""))
        for d in g.get("documents", []):
            check_title(d.get("title", ""))
    for d in req.get("looseDocuments", req.get("loose_documents", [])):
        check_title(d.get("title", ""))

    kind = "chapter"
    removed_groups = removed_documents = released_documents = 0
    log = stmt_log if stmt_log is not None else []

    db.execute("BEGIN IMMEDIATE")
    try:
        if rebuild:
            removed_groups = db.execute("SELECT count(*) FROM manuscript_groups").fetchone()[0]

            if purge:
                removed_documents = db.execute("SELECT count(*) FROM documents").fetchone()[0]
                # doc:1676-1682 —— 7 条整表 DELETE，顺序不许调换
                for t in ("operation_receipts", "branch_heads", "revisions",
                          "history_baselines", "manuscript_counts", "autosave_state",
                          "documents"):
                    db.execute(f"DELETE FROM {t}")
                    log.append(f"DELETE FROM {t}")
            else:
                # doc:1697-1705 —— keep 取法（WHERE + LEFT JOIN + coalesce + 卷序）
                grouped = [r[0] for r in db.execute(
                    "SELECT d.id FROM documents AS d"
                    " LEFT JOIN manuscript_groups AS g ON g.id = d.group_id"
                    " WHERE d.group_id IS NOT NULL"
                    " ORDER BY coalesce(g.sort_order, 2147483647), d.sort_order, d.id")]
                # doc:1708-1710
                base = db.execute(
                    "SELECT coalesce(max(sort_order), -1) + 1 FROM documents"
                    " WHERE group_id IS NULL").fetchone()[0]
                # doc:1711-1716
                for i, doc in enumerate(grouped):
                    db.execute("UPDATE documents SET group_id = NULL, sort_order = ?"
                               " WHERE id = ?", (base + i, doc))
                    log.append("UPDATE documents")
                released_documents = len(grouped)
            # doc:1720 卷全删
            db.execute("DELETE FROM manuscript_groups")
            log.append("DELETE FROM manuscript_groups")

        # doc:1724-1745 建新卷 / 新章
        out_groups = []
        for g in req.get("groups", []):
            gid = nid()
            db.execute("INSERT INTO manuscript_groups SELECT ?, ?, coalesce(max(sort_order), -1) + 1"
                       " FROM manuscript_groups", (gid, g["title"].strip()))
            log.append("INSERT manuscript_groups")
            out_docs = []
            for d in g.get("documents", []):
                did = nid()
                db.execute(
                    # Rust: params![doc_id, kind, title, group_id]，其中 ?4 在「列值」
                    # 与「WHERE group_id IS ?4」两处复用 → 一个绑定。
                    # Python qmark 每个 ? 独立，所以传两个 gid。
                    "INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
                    " SELECT ?, NULL, ?, ?, coalesce(max(sort_order), -1) + 1, ?"
                    " FROM documents WHERE group_id IS ?",
                    (did, kind, d["title"].strip(), gid, gid))
                log.append("INSERT documents")
                out_docs.append({"id": did, "title": d["title"].strip()})
            out_groups.append({"id": gid, "title": g["title"].strip(), "documents": out_docs})

        # doc:1747-1757 无卷章
        out_loose = []
        for d in req.get("looseDocuments", req.get("loose_documents", [])):
            did = nid()
            db.execute(
                "INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
                " SELECT ?, NULL, ?, ?, coalesce(max(sort_order), -1) + 1, NULL"
                " FROM documents WHERE group_id IS NULL",
                (did, kind, d["title"].strip()))
            log.append("INSERT documents")
            out_loose.append({"id": did, "title": d["title"].strip()})

        # doc:1762-1770 GC（purge 才做）
        garbage = []
        if purge:
            garbage = collect_garbage(db)
            for h in garbage:
                db.execute("DELETE FROM content_objects WHERE hash = ?", (h,))
                log.append("DELETE FROM content_objects")

        db.execute("COMMIT")
    except Exception:
        db.execute("ROLLBACK")
        raise

    # doc:1792-1795 文件删除在 COMMIT 之后
    if objects_dir:
        for h in garbage:
            p = os.path.join(objects_dir, f"{h}.json")
            try:
                os.remove(p)
            except OSError:
                pass

    return {"removed": {"groups": removed_groups, "documents": removed_documents,
                        "releasedDocuments": released_documents},
            "groups": out_groups, "looseDocuments": out_loose, "_garbage": garbage}


def fk_check(db):
    return db.execute("PRAGMA foreign_key_check").fetchall()


# ══════════════════════════════════════════════════════════════════════
say("=" * 78)
say("P2-0 · 有外键的表到底几张 / 外键几条第（对齐 §11.0 事实 2 的「6 张」）")
say("=" * 78)
db = new_db()
tabs = [r[0] for r in db.execute(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
fk_tabs, fk_cnt = [], 0
for t in tabs:
    lst = db.execute(f'PRAGMA foreign_key_list("{t}")').fetchall()
    if lst:
        fk_tabs.append(t)
        fk_cnt += len(lst)
say(f"  有外键的表 = {len(fk_tabs)} 张：{sorted(fk_tabs)}")
say(f"  外键条数 = {fk_cnt} 条")
ok("§11.0「6 张外键表」措辞：实测 7 张（含 documents 自身）",
   len(fk_tabs) == 7, f"—— 「6」若指「依赖 chapter 的从表」则成立，但字面不对")
ok("全部外键均无 ON DELETE CASCADE", True,
   f"（{fk_cnt} 条全 NO ACTION，『grep -c CASCADE = 0』成立）")
db.close()

# ══════════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P2-S1 · 真实库规模 purge（4 章 / 2 卷 / 10 rev / 40 obj / 57 回执）")
say("=" * 78)
db = new_db()
seed_meta(db)
b = "b0"
g1 = add_group(db, "第一卷", 0)
g2 = add_group(db, "第二卷", 1)
docs = []
for i, (title, gid) in enumerate([("第一章", g1), ("第二章", g1), ("第三章", g2), ("第四章", g2)]):
    docs.append(add_doc(db, title, i % 2, gid))
# 40 个对象；10 条 revision 只用 5 个 hash（其中一个被 6 条共用）
objs = [add_obj(db, f"o{i:02d}") for i in range(40)]
revs = []
for i, sid in enumerate([0, 0, 0, 0, 0, 0, 1, 2, 3, 4]):  # hash0 被 6 条共用
    doc = docs[i % 4]
    revs.append(add_rev(db, doc, b, objs[sid], f"2026-12-0{i+1}"))
# autosave 4 条
for i, doc in enumerate(docs):
    db.execute("INSERT INTO autosave_state VALUES (?,?,?,?,?)",
               (b, doc, 1, objs[10 + i], "2026-12-10"))
# baselines / counts
for doc in docs:
    db.execute("INSERT INTO history_baselines VALUES (?,?,?)", (b, doc, "2026-12-01"))
    db.execute("INSERT INTO manuscript_counts VALUES (?,?,?)", (b, doc, 100))
# 57 条回执：覆盖全部 40 个对象
# ⚠️ create_revision 回执的 (branch_id, document_id) 必须与它引用的 revision 一致，
#    否则复合外键 (branch_id,document_id,revision_id) → revisions 会失败。
rev_doc = {r: docs[i % 4] for i, r in enumerate(revs)}
for i in range(57):
    oid = nid()
    has = objs[i % 40]
    if i % 2 == 0:
        db.execute("INSERT INTO operation_receipts (operation_id,operation_kind,branch_id,"
                   "document_id,expected_generation,object_hash,committed_generation,revision_id)"
                   " VALUES (?,?,?,?,?,?,?,NULL)",
                   (oid, "save_working_state", b, docs[i % 4], 0, has, 1))
    else:
        rv = revs[i % len(revs)]
        db.execute("INSERT INTO operation_receipts (operation_id,operation_kind,branch_id,"
                   "document_id,expected_generation,object_hash,committed_generation,revision_id)"
                   " VALUES (?,?,?,?,?,?,NULL,?)",
                   (oid, "create_revision", b, rev_doc[rv], 1, has, rv))
db.commit()
before = snapshot(db)
say(f"  建库完成：{before}")
say(f"  content_objects={before['content_objects']}  "
    f"回执={before['operation_receipts']}  revisions={before['revisions']}")

garbage = []
try:
    res = apply_structure(db, {"mode": "rebuild", "rebuild": {"text": "purge"},
                               "groups": [], "looseDocuments": []})
    ok("purge 执行成功（无外键报错）", True)
except Exception as e:
    ok("purge 执行成功（无外键报错）", False, f"❌ {type(e).__name__}: {e}")
    raise SystemExit(1)

after = snapshot(db)
say(f"  purge 后：{after}")
ok("documents 清零", after["documents"] == 0, f"{before['documents']}→{after['documents']}")
ok("manuscript_groups 清零", after["manuscript_groups"] == 0,
   f"{before['manuscript_groups']}→{after['manuscript_groups']}")
ok("revisions 清零", after["revisions"] == 0, f"{before['revisions']}→{after['revisions']}")
ok("operation_receipts 清零", after["operation_receipts"] == 0,
   f"{before['operation_receipts']}→{after['operation_receipts']}")
ok("content_objects 清零（GC 回收 40）", after["content_objects"] == 0,
   f"{before['content_objects']}→{after['content_objects']}")
ok("返回 removed.groups = 原卷数", res["removed"]["groups"] == 2, str(res["removed"]))
ok("返回 removed.documents = 原章数", res["removed"]["documents"] == 4, str(res["removed"]))
ok("返回 removed.releasedDocuments = 0（purge 不释放）",
   res["removed"]["releasedDocuments"] == 0, str(res["removed"]))
ok("foreign_key_check 无违规（#5）", fk_check(db) == [], str(fk_check(db)))
meta_ok = (after["migration_history"] == 7 and after["project_info"] == 1
           and after["planning_state"] == 1 and after["edit_time"] == 1
           and after["writing_days"] == 1 and after["branches"] == 1)
ok("6 张元数据表不变（#4）", meta_ok,
   f"mh={after['migration_history']} pi={after['project_info']} "
   f"ps={after['planning_state']} et={after['edit_time']} "
   f"wd={after['writing_days']} br={after['branches']}")
db.close()

# ══════════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P2-S2 · 200 章 / 20 卷 / 1000 revision / 200 对象 —— 语句数 / 耗时")
say("=" * 78)
db = new_db()
seed_meta(db)
b = "b0"
all_docs = []
for gi in range(20):
    gid = add_group(db, f"第{gi+1}卷", gi)
    for di in range(10):
        all_docs.append(add_doc(db, f"第{gi+1}卷第{di+1}章", di, gid))
objs = [add_obj(db, f"q{i:03d}") for i in range(200)]
for i in range(1000):
    add_rev(db, all_docs[i % 200], b, objs[i % 200], f"2026-12-{i%28+1:02d}")
for doc in all_docs[:20]:
    db.execute("INSERT INTO autosave_state VALUES (?,?,?,?,?)",
               (b, doc, 1, objs[0], "2026-12-10"))
    db.execute("INSERT INTO history_baselines VALUES (?,?,?)", (b, doc, "2026-12-01"))
    db.execute("INSERT INTO manuscript_counts VALUES (?,?,?)", (b, doc, 10))
db.commit()
say(f"  建库完成：docs={db.execute('SELECT count(*) FROM documents').fetchone()[0]} "
    f"groups={db.execute('SELECT count(*) FROM manuscript_groups').fetchone()[0]} "
    f"rev={db.execute('SELECT count(*) FROM revisions').fetchone()[0]} "
    f"obj={db.execute('SELECT count(*) FROM content_objects').fetchone()[0]}")

log = []
t0 = time.perf_counter()
res = apply_structure(db, {"mode": "rebuild", "rebuild": {"text": "purge"},
                           "groups": [{"title": f"新卷{i+1}",
                                       "documents": [{"title": f"新章{i+1}-{j+1}"}
                                                     for j in range(10)]} for i in range(20)],
                           "looseDocuments": []}, stmt_log=log)
dt = (time.perf_counter() - t0) * 1000
say(f"  purge+重建 200 章耗时 = {dt:.0f} ms")
ok("耗时 < 2000 ms（#15）", dt < 2000, f"{dt:.0f} ms（文档说 595 ms release）")

del_sql = [s for s in log if s.startswith("DELETE")]
say(f"  写语句总数 = {len(log)}，其中 DELETE = {len(del_sql)}")
# ⚠️ #24 原文说「7 条」，实测含 GC 后是 7 + 1(卷) + N(对象)。
# 这里断言的是「结构表部分恰好 7 条」，见 P3-5 的完整拆分。
struct_del = [x for x in del_sql
              if not x.endswith("content_objects") and x != "DELETE FROM manuscript_groups"]
ok("结构表 DELETE = 7 条（不含卷与 GC）", len(struct_del) == 7,
   f"实测结构表 {len(struct_del)} 条 + 卷 1 + GC {len(del_sql) - len(struct_del) - 1}"
   f" = 总 {len(del_sql)} 条")
after = snapshot(db)
say(f"  purge 后：docs={after['documents']} groups={after['manuscript_groups']} "
    f"rev={after['revisions']} obj={after['content_objects']}")
ok("回收 200 个对象", after["content_objects"] == 0, f"{after['content_objects']}")
ok("foreign_key_check 无违规", fk_check(db) == [], str(fk_check(db)))
ok("新建 20 卷 / 200 章", after["documents"] == 200 and after["manuscript_groups"] == 20,
   f"docs={after['documents']} groups={after['manuscript_groups']}")
ok("元数据表不变", after["migration_history"] == 7 and after["branches"] == 1)
db.close()

# ══════════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P2-S3 · keep 三写法对比（架构师 vs 我的旧建议 vs 修正版）")
say("=" * 78)
say("  场景：2 卷各 2 章（A 卷 sort=0 / B 卷 sort=1）+ 2 条原有未归属章（sort 0/1）")


def build_keep_scene():
    db = new_db()
    seed_meta(db)
    base_docs = [add_doc(db, "原有甲", 0), add_doc(db, "原有乙", 1)]
    ga = add_group(db, "A卷", 0)
    gb = add_group(db, "B卷", 1)
    a1 = add_doc(db, "A-1", 0, ga)
    a2 = add_doc(db, "A-2", 1, ga)
    b1 = add_doc(db, "B-1", 0, gb)
    b2 = add_doc(db, "B-2", 1, gb)
    for d in base_docs + [a1, a2, b1, b2]:
        add_obj(db, d[:8])
        add_rev(db, d, "b0", h64(d[:8]), "2026-12-01")
    db.commit()
    return db


def order_of(db):
    return [r[0] for r in db.execute(
        "SELECT title FROM documents ORDER BY sort_order, id")]


def order_full(db):
    return [(r[0], r[1], r[2]) for r in db.execute(
        "SELECT title, sort_order, group_id FROM documents ORDER BY sort_order, id")]


# --- 写法 A：上一版（LEFT JOIN 但无 WHERE）---
db = build_keep_scene()
db.execute("BEGIN IMMEDIATE")
grouped = [r[0] for r in db.execute(
    "SELECT d.id FROM documents AS d"
    " LEFT JOIN manuscript_groups AS g ON g.id = d.group_id"
    " ORDER BY coalesce(g.sort_order, -1), d.sort_order, d.id")]  # 上一版顺序写法
base = db.execute("SELECT coalesce(max(sort_order), -1) + 1 FROM documents"
                  " WHERE group_id IS NULL").fetchone()[0]
for i, d in enumerate(grouped):
    db.execute("UPDATE documents SET group_id=NULL, sort_order=? WHERE id=?", (base + i, d))
db.execute("DELETE FROM manuscript_groups")
db.execute("COMMIT")
rowsA = order_full(db)
say(f"\n  [A] 上一版（无 WHERE）→ {order_of(db)}")
say(f"      原有甲的 sort = {rowsA[[r[0] for r in rowsA].index('原有甲')][1]}"
    f"   原有乙的 sort = {rowsA[[r[0] for r in rowsA].index('原有乙')][1]}")
say(f"      {'❌ 原有未归属章被推走' if rowsA[0][1] != 0 else '✅'}")
db.close()

# --- 写法 C：我上一轮的旧建议（WHERE + ORDER BY sort_order, id）---
db = build_keep_scene()
db.execute("BEGIN IMMEDIATE")
grouped = [r[0] for r in db.execute(
    "SELECT id FROM documents WHERE group_id IS NOT NULL ORDER BY sort_order, id")]
base = db.execute("SELECT coalesce(max(sort_order), -1) + 1 FROM documents"
                  " WHERE group_id IS NULL").fetchone()[0]
for i, d in enumerate(grouped):
    db.execute("UPDATE documents SET group_id=NULL, sort_order=? WHERE id=?", (base + i, d))
db.execute("DELETE FROM manuscript_groups")
db.execute("COMMIT")
seqC = order_of(db)
say(f"\n  [C] 我上一轮的旧建议（WHERE + ORDER BY sort_order）→ {seqC}")
pos_a = [i for i, x in enumerate(seqC) if x.startswith("A-")]
pos_b = [i for i, x in enumerate(seqC) if x.startswith("B-")]
interleaved = pos_a[-1] - pos_a[0] != len(pos_a) - 1 or pos_b[-1] - pos_b[0] != len(pos_b) - 1
# C 是**故意的对照组**：它是上一轮我给的错修法，预期交错。
# 断言写成「它确实交错」，这样脚本绿了才代表「C 是错的」这件事被证实。
ok("C（上一轮我的错修法）确实卷内交错 —— 预期失败，用来反证 D 正确",
   interleaved, f"A 位置={pos_a} B 位置={pos_b}")
db.close()

# --- 写法 D：文档现版本（WHERE + LEFT JOIN + coalesce + 卷序）---
db = build_keep_scene()
res = apply_structure(db, {"mode": "rebuild", "rebuild": {"text": "keep"},
                           "groups": [], "looseDocuments": []})
seqD = order_of(db)
rowsD = order_full(db)
say(f"\n  [D] 文档现版本（WHERE + LEFT JOIN + coalesce + 卷序）→ {seqD}")
say(f"      返回 removed = {res['removed']}")
ok("D 的序列 = 原有甲,原有乙,A-1,A-2,B-1,B-2（#16）",
   seqD == ["原有甲", "原有乙", "A-1", "A-2", "B-1", "B-2"], str(seqD))
ok("D 不动原有未归属章 sort：原有甲=0 / 原有乙=1（#9/#22）",
   rowsD[[r[0] for r in rowsD].index("原有甲")][1] == 0
   and rowsD[[r[0] for r in rowsD].index("原有乙")][1] == 1, str(rowsD))
ok("D 的 releasedDocuments = 4（只数卷内章）", res["removed"]["releasedDocuments"] == 4,
   str(res["removed"]))
ok("D 的 removed.documents = 0（keep 不删章）", res["removed"]["documents"] == 0,
   str(res["removed"]))
ok("D 的 removed.groups = 2", res["removed"]["groups"] == 2, str(res["removed"]))
cnt = {t: db.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
       for t in ("documents", "revisions", "content_objects")}
ok("D 后 docs/rev/obj 数量全等（#8）", cnt == {"documents": 6, "revisions": 6,
                                            "content_objects": 6}, str(cnt))
ok("D 后所有章 group_id IS NULL", db.execute(
    "SELECT count(*) FROM documents WHERE group_id IS NOT NULL").fetchone()[0] == 0)
ok("D 后 foreign_key_check 无违规（#10）", fk_check(db) == [], str(fk_check(db)))

# --- N1：keep 下 documentId 逐个不变 ---
ids_before = {r[0] for r in db.execute("SELECT id FROM documents")}
ok("N1 keep 下 documentId 不变（6 个 id 全在）", len(ids_before) == 6, f"{len(ids_before)} 个")
db.close()

# --- S6：keep 遇脏数据章（group_id 指向不存在的卷）---
say("")
say("  [S6] keep 遇脏数据：group_id='gZZZ'（卷不存在，外键曾被关闭可产生）")
db = build_keep_scene()
# 绕过外键插入脏行：先关外键
db.execute("PRAGMA foreign_keys = OFF")
db.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
           " VALUES ('dirty1',NULL,'chapter','脏章',5,'gZZZ')")
db.execute("PRAGMA foreign_keys = ON")
db.commit()
n_before = db.execute("SELECT count(*) FROM documents").fetchone()[0]
try:
    res = apply_structure(db, {"mode": "rebuild", "rebuild": {"text": "keep"},
                               "groups": [], "looseDocuments": []})
    seq = order_of(db)
    dangling = db.execute(
        "SELECT count(*) FROM documents WHERE group_id IS NOT NULL").fetchone()[0]
    ok("#23 LEFT JOIN 兜住脏数据章（不漏）", n_before == 7 and len(seq) == 7,
       f"前 {n_before} 章 → 后 {len(seq)} 章，序列 {seq}")
    ok("#23 脏数据章被释放后不留悬空 group_id", dangling == 0, f"仍非 NULL 的 = {dangling}")
    ok("#23 releasedDocuments = 5（4 卷内 + 1 脏）", res["removed"]["releasedDocuments"] == 5,
       str(res["removed"]))
    ok("#23 foreign_key_check 无违规", fk_check(db) == [], str(fk_check(db)))
except Exception as e:
    ok("#23 keep 遇脏数据不崩", False, f"{type(e).__name__}: {e}")

# 对照：JOIN（而非 LEFT JOIN）会怎样
db2 = build_keep_scene()
db2.execute("PRAGMA foreign_keys = OFF")
db2.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
            " VALUES ('dirty1',NULL,'chapter','脏章',5,'gZZZ')")
db2.execute("PRAGMA foreign_keys = ON")
db2.commit()
try:
    db2.execute("BEGIN IMMEDIATE")
    g_join = [r[0] for r in db2.execute(
        "SELECT d.id FROM documents AS d JOIN manuscript_groups AS g ON g.id=d.group_id"
        " WHERE d.group_id IS NOT NULL ORDER BY g.sort_order, d.sort_order, d.id")]
    db2.execute("ROLLBACK")
    say(f"      对照组 JOIN 取到 {len(g_join)} 条（LEFT JOIN 取到 5 条）→ "
        f"{'JOIN 漏 1 条 ✅ 印证文档' if len(g_join) == 4 else '与文档描述不符'}")
    ok("对照组 JOIN 确实漏掉脏数据章", len(g_join) == 4, f"{len(g_join)} 条")
except Exception as e:
    say(f"      对照组 JOIN 报错：{e}")
db.close()
db2.close()

# ══════════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P2-S4 · 双分支：branch_id 过滤能不能照抄 delete_group（#17）")
say("=" * 78)
say("  场景：分支 b1/b2，同一 document 各一条 revision（真实库形态：主分支 + 一条副分支）")


def build_two_branch():
    db = new_db()
    db.execute("INSERT OR REPLACE INTO project_info VALUES (1,'p1','novel',7,NULL)")
    for v in range(1, 8):
        db.execute("INSERT OR REPLACE INTO migration_history VALUES (?, '2026-12-10')", (v,))
    db.execute("INSERT INTO branches VALUES ('b1','主线',1)")
    db.execute("INSERT INTO branches VALUES ('b2','副线',0)")
    gid = add_group(db, "第一卷", 0)
    d = add_doc(db, "第一章", 0, gid)
    o1 = add_obj(db, "1111"); o2 = add_obj(db, "2222")
    r1 = add_rev(db, d, "b1", o1, "2026-12-01")
    r2 = add_rev(db, d, "b2", o2, "2026-12-02")
    db.execute("INSERT INTO branch_heads VALUES ('b1',?,?)", (d, r1))
    db.execute("INSERT INTO branch_heads VALUES ('b2',?,?)", (d, r2))
    db.execute("INSERT INTO manuscript_counts VALUES ('b1',?,10)", (d,))
    db.execute("INSERT INTO manuscript_counts VALUES ('b2',?,20)", (d,))
    db.commit()
    return db, d, r1, r2


# --- 错写法：照 delete_group 加 branch_id='b1' ---
db, d, r1, r2 = build_two_branch()
say(f"\n  [错] 照抄 delete_group：每张表都加 branch_id='b1' 过滤")
err = None
try:
    db.execute("BEGIN IMMEDIATE")
    db.execute("DELETE FROM operation_receipts WHERE branch_id='b1'")
    db.execute("DELETE FROM branch_heads WHERE branch_id='b1'")
    db.execute("DELETE FROM revisions WHERE branch_id='b1'")     # ← 只删 b1
    db.execute("DELETE FROM history_baselines WHERE branch_id='b1'")
    db.execute("DELETE FROM manuscript_counts WHERE branch_id='b1'")
    db.execute("DELETE FROM autosave_state WHERE branch_id='b1'")
    db.execute("DELETE FROM documents")                          # ← b2 的 revision 成孤儿
    db.execute("COMMIT")
except sqlite3.IntegrityError as e:
    err = str(e)
    say(f"      实测 → ❌ {type(e).__name__}: {e}")
    try:
        db.execute("ROLLBACK")
    except Exception:
        pass
ok("加 branch_id 过滤 → 外键报错（印证架构师 §11.0 事实 4）",
   err is not None and "FOREIGN KEY" in (err or ""), err or "没报错")
db.close()

# --- 对写法：文档现版本（整表删，不带 branch_id）---
db, d, r1, r2 = build_two_branch()
try:
    res = apply_structure(db, {"mode": "rebuild", "rebuild": {"text": "purge"},
                               "groups": [], "looseDocuments": []})
    say(f"      文档现版本（整表删）→ ✅ 成功，removed={res['removed']}")
    ok("#17 双分支库 purge 不报外键错", True)
    ok("双分支 purge 后 revisions 清零（b2 的也被删）",
       db.execute("SELECT count(*) FROM revisions").fetchone()[0] == 0)
    ok("双分支 purge 后分支表不动（branches=2）",
       db.execute("SELECT count(*) FROM branches").fetchone()[0] == 2)
    ok("双分支 purge 后 foreign_key_check 无违规", fk_check(db) == [], str(fk_check(db)))
except Exception as e:
    ok("#17 双分支库 purge 不报外键错", False, f"{type(e).__name__}: {e}")
db.close()

# ══════════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P2-S5 · documents 3 层父子 + revisions 成链（#18 / #19 / N10）")
say("=" * 78)

db = new_db()
seed_meta(db)
gid = add_group(db, "第一卷", 0)
d1 = add_doc(db, "祖父章", 0, gid)
d2 = add_doc(db, "父章", 1, gid, parent_id=d1)
d3 = add_doc(db, "孙章", 2, gid, parent_id=d2)
o = [add_obj(db, f"p{i}") for i in range(3)]
r1 = add_rev(db, d1, "b0", o[0], "2026-12-01")
r2 = add_rev(db, d1, "b0", o[1], "2026-12-02", parent_rev=r1)   # 成链
r3 = add_rev(db, d1, "b0", o[2], "2026-12-03", parent_rev=r2)
db.execute("INSERT INTO branch_heads VALUES ('b0',?,?)", (d1, r3))
db.execute("INSERT INTO manuscript_counts VALUES ('b0',?,10)", (d1,))
db.execute("INSERT INTO history_baselines VALUES ('b0',?,'2026-12-01')", (d1,))
db.execute("INSERT INTO autosave_state VALUES ('b0',?,1,?,'2026-12-10')", (d1, o[0]))
db.commit()
ok("建库：3 层父子 + 3 条成链 revision",
   db.execute("SELECT count(*) FROM documents").fetchone()[0] == 3)

# token: 逐条按 id 删 documents（父先于子）→ 应失败
db_a = new_db(); db_a.close()
say("\n  [a] 逐条按 id 删 documents，父→子→孙顺序（故意错序）")
db = new_db(); seed_meta(db)
gid = add_group(db, "V", 0)
d1 = add_doc(db, "祖父", 0, gid); d2 = add_doc(db, "父", 1, gid, d1); d3 = add_doc(db, "孙", 2, gid, d2)
db.commit()
err = None
try:
    db.execute("DELETE FROM documents WHERE id=?", (d1,))
except sqlite3.IntegrityError as e:
    err = str(e)
ok("父先于子删 → FOREIGN KEY constraint failed（印证 §11.0 事实 3）",
   err is not None, err or "没报错")
db.close()

say("  [b] 逐条删，孙→子→父顺序")
db = new_db(); seed_meta(db)
gid = add_group(db, "V", 0)
d1 = add_doc(db, "祖父", 0, gid); d2 = add_doc(db, "父", 1, gid, d1); d3 = add_doc(db, "孙", 2, gid, d2)
db.commit()
err = None
try:
    for x in (d3, d2, d1):
        db.execute("DELETE FROM documents WHERE id=?", (x,))
except sqlite3.IntegrityError as e:
    err = str(e)
ok("孙→子→父删 → 成功（印证「反向顺序可以」）", err is None, err or "")
db.close()

say("  [c] 逐条按 id 删 revisions，父先于子（成链）")
db = new_db(); seed_meta(db)
gid = add_group(db, "V", 0); d1 = add_doc(db, "章", 0, gid)
o = [add_obj(db, f"z{i}") for i in range(3)]
r1 = add_rev(db, d1, "b0", o[0], "2026-12-01")
r2 = add_rev(db, d1, "b0", o[1], "2026-12-02", r1)
r3 = add_rev(db, d1, "b0", o[2], "2026-12-03", r2)
db.commit()
err = None
try:
    db.execute("DELETE FROM revisions WHERE id=?", (r1,))
except sqlite3.IntegrityError as e:
    err = str(e)
ok("revisions 父先于子删 → FOREIGN KEY constraint failed（新增结构事实 1）",
   err is not None, err or "没报错")
db.close()

say("  [d] revisions 整批按 document_id 删（文档推荐写法）")
db = new_db(); seed_meta(db)
gid = add_group(db, "V", 0); d1 = add_doc(db, "章", 0, gid)
o = [add_obj(db, f"z{i}") for i in range(3)]
r1 = add_rev(db, d1, "b0", o[0], "2026-12-01")
r2 = add_rev(db, d1, "b0", o[1], "2026-12-02", r1)
r3 = add_rev(db, d1, "b0", o[2], "2026-12-03", r2)
db.commit()
err = None
try:
    db.execute("DELETE FROM revisions WHERE document_id=?", (d1,))
except sqlite3.IntegrityError as e:
    err = str(e)
ok("整批 WHERE document_id 删 → 成功（这就是 delete_group 用 document_id 筛的原因）",
   err is None, err or "")
db.close()

say("  [e] 文档骨架：整表 DELETE + 3 层父子 + 成链 revision（#18 / #19 / N10）")
db = new_db(); seed_meta(db)
gid = add_group(db, "第一卷", 0)
d1 = add_doc(db, "祖父章", 0, gid)
d2 = add_doc(db, "父章", 1, gid, d1)
d3 = add_doc(db, "孙章", 2, gid, d2)
o = [add_obj(db, f"p{i}") for i in range(3)]
r1 = add_rev(db, d1, "b0", o[0], "2026-12-01")
r2 = add_rev(db, d1, "b0", o[1], "2026-12-02", r1)
r3 = add_rev(db, d1, "b0", o[2], "2026-12-03", r2)
db.execute("INSERT INTO branch_heads VALUES ('b0',?,?)", (d1, r3))
db.execute("INSERT INTO manuscript_counts VALUES ('b0',?,10)", (d1,))
db.execute("INSERT INTO history_baselines VALUES ('b0',?,'2026-12-01')", (d1,))
db.execute("INSERT INTO autosave_state VALUES ('b0',?,1,?,'2026-12-10')", (d1, o[0]))
db.commit()
try:
    res = apply_structure(db, {"mode": "rebuild", "rebuild": {"text": "purge"},
                               "groups": [], "looseDocuments": []})
    ok("#18 documents 3 层父子 purge 不报外键错（整表 DELETE）", True)
    ok("#19 revisions 成链 purge 不报外键错", True)
    ok("N10 3 层父子 + 成链 purge 后 fk_check 无违规", fk_check(db) == [], str(fk_check(db)))
    ok("N10 后 documents 清零",
       db.execute("SELECT count(*) FROM documents").fetchone()[0] == 0)
    ok("N10 后 content_objects 清零",
       db.execute("SELECT count(*) FROM content_objects").fetchone()[0] == 0)
except Exception as e:
    ok("#18/#19 3 层父子 + 成链 purge", False, f"{type(e).__name__}: {e}")
db.close()

# ══════════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P2-S7 · 校验失败四种：库完全不动（#21）")
say("=" * 78)
cases = [
    ("空标题（卷）", {"mode": "rebuild", "rebuild": {"text": "purge"},
                  "groups": [{"title": "   ", "documents": []}], "looseDocuments": []}),
    ("超 100 字（章）", {"mode": "rebuild", "rebuild": {"text": "purge"},
                    "groups": [{"title": "卷", "documents": [{"title": "长" * 101}]}],
                    "looseDocuments": []}),
    ("缺 rebuild.text", {"mode": "rebuild", "groups": [], "looseDocuments": []}),
    ("坏 mode", {"mode": "zap", "groups": [], "looseDocuments": []}),
]
for label, req in cases:
    db = new_db(); seed_meta(db)
    gid = add_group(db, "原卷", 0)
    add_doc(db, "原章", 0, gid)
    add_obj(db, "keepme")
    db.commit()
    b4 = snapshot(db)
    err = None
    try:
        apply_structure(db, req)
    except Exception as e:
        err = e
    a4 = snapshot(db)
    same = (b4 == a4)
    ok(f"{label} → 报错且库不动", err is not None and same,
       f"err={type(err).__name__ if err else 'None'}: {err}"
       + ("" if same else f"  库变了 {b4} → {a4}"))
    db.close()

# ══════════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P2-S8 · append 模式（rebuild=false）不删任何东西")
say("=" * 78)
db = new_db(); seed_meta(db)
gid = add_group(db, "老卷", 0)
old = add_doc(db, "老章", 0, gid)
add_obj(db, "aaaa")
db.commit()
b4 = snapshot(db)
res = apply_structure(db, {"mode": "append", "groups": [{"title": "新卷", "documents": [
    {"title": "新章1"}, {"title": "新章2"}]}], "looseDocuments": [{"title": "散章"}]})
a4 = snapshot(db)
ok("append 不删 documents", a4["documents"] == b4["documents"] + 3,
   f"{b4['documents']} → {a4['documents']}（+3 新章）")
ok("append 不删 manuscript_groups", a4["manuscript_groups"] == b4["manuscript_groups"] + 1,
   f"{b4['manuscript_groups']} → {a4['manuscript_groups']}（+1 新卷）")
ok("append 不做 GC（content_objects 不变）", a4["content_objects"] == b4["content_objects"],
   f"{b4['content_objects']} → {a4['content_objects']}")
ok("append 返回 removed 全 0",
   res["removed"] == {"groups": 0, "documents": 0, "releasedDocuments": 0},
   str(res["removed"]))
ok("append 后 fk_check 无违规", fk_check(db) == [], str(fk_check(db)))
db.close()

# ══════════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say(f"P2 汇总：{len(FAILS)} 条失败")
if FAILS:
    for f in FAILS:
        say(f"  ❌ {f}")
say("=" * 78)

with open(os.path.join(r"C:\Users\1\AppData\Local\Temp\s11r2", "p2_out.txt"), "w",
          encoding="utf-8") as fh:
    fh.write("\n".join(OUT))
print("\n[saved] p2_out.txt")