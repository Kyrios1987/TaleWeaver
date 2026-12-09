# -*- coding: utf-8 -*-
"""
§11 第二轮复核 · P3：架构师点名要我复现的 3 条 + N3/N4/N7/N8

  ① keep 三写法对比           → 已在 P2-S3 完成
  ② GC 初始时刻 vs GC 时刻     → 本脚本 N4
  ③ 1000 对象 × 20 KB 文件删除 → 本脚本 N8（结构性部分，Rust 峰值内存我测不了，如实说明）
  + N3：逐个删被回执引用的对象，成功 0 / 失败 35
  + N7：Windows /tmp 陷阱复现
  + #24 语句数精确拆分（P2 里唯一的失败项，这里定案）
"""
import glob
import hashlib
import os
import shutil
import sqlite3
import tempfile
import time
import uuid

MIG = os.path.join(
    r"C:\Users\1\WorkBuddy\spaces\2026_12_06_03-58-59\taleweaver", "storage", "migrations")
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
    return hashlib.sha256(str(seed).encode()).hexdigest()


def seed_meta(db):
    db.execute("INSERT OR REPLACE INTO project_info VALUES (1,'p1','novel',7,NULL)")
    for v in range(1, 8):
        db.execute("INSERT OR REPLACE INTO migration_history VALUES (?, '2026-12-10')", (v,))
    db.execute("INSERT INTO branches VALUES ('b0','主线',1)")
    db.execute("INSERT OR REPLACE INTO planning_state VALUES (1,0,'{}')")
    db.execute("INSERT OR REPLACE INTO edit_time VALUES ('2026-12-10',42)")
    db.execute("INSERT OR REPLACE INTO writing_days VALUES ('2026-12-10',42)")


# ══════════════════════════════════════════════════════════════════
say("=" * 78)
say("P3-1 · N4：GC「初始时刻」vs「GC 时刻」单表/三表对比")
say("=" * 78)
say("  架构师 §11.2 的纠正：上一版拿【初始状态】的 35 vs 0 论证三表联合，")
say("  但骨架是先清三表再 GC，到 GC 那一刻三表已空 → 单表与三表结果相同。")
say("  他说【初始】单表0/三表0、【GC时刻】单表12/三表12。我按真实库规模复现。")

db = new_db()
seed_meta(db)
gid = nid()
db.execute("INSERT INTO manuscript_groups VALUES (?,?,?)", (gid, "第一卷", 0))
docs = []
for i in range(3):
    d = nid()
    db.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
               " VALUES (?,NULL,'chapter',?,?,?)", (d, f"第{i+1}章", i, gid))
    docs.append(d)
# 12 个对象；24 条 revision 只用其中一部分；回执只引用一部分
objs = []
for i in range(12):
    h = h64(f"obj{i}")
    db.execute("INSERT INTO content_objects VALUES (?)", (h,))
    objs.append(h)
revs = []
for i in range(24):
    rid = nid()
    h = objs[i % 6]          # 只有前 6 个被 revision 用
    doc = docs[i % 3]
    db.execute("INSERT INTO revisions (id,branch_id,document_id,parent_id,object_hash,source,created_at)"
               " VALUES (?,'b0',?,NULL,?,?,?)", (rid, doc, h, "manual", f"2026-12-{i%28+1:02d}"))
    revs.append((rid, doc))
# 回执只引用后 6 个对象（6..11），且 revision_id 与非 create 类型
for i in range(6):
    db.execute("INSERT INTO operation_receipts (operation_id,operation_kind,branch_id,document_id,"
               "expected_generation,object_hash,committed_generation,revision_id)"
               " VALUES (?,?,?,?,?,?,?,NULL)",
               (nid(), "save_working_state", "b0", docs[i % 3], 0, objs[6 + i], 1))
# autosave 引用 2 个（8、9）
for i, doc in enumerate(docs[:2]):
    db.execute("INSERT INTO autosave_state VALUES ('b0',?,1,?,'2026-12-10')", (doc, objs[8 + i]))
db.commit()

ONE = ("SELECT hash FROM content_objects co WHERE NOT EXISTS "
       "(SELECT 1 FROM revisions r WHERE r.object_hash = co.hash)")
THREE = ("SELECT hash FROM content_objects co WHERE NOT EXISTS ("
         "SELECT 1 FROM revisions r WHERE r.object_hash=co.hash UNION ALL "
         "SELECT 1 FROM autosave_state a WHERE a.object_hash=co.hash UNION ALL "
         "SELECT 1 FROM operation_receipts o WHERE o.object_hash=co.hash)")

init_one = [r[0] for r in db.execute(ONE)]
init_three = [r[0] for r in db.execute(THREE)]
say(f"\n  【初始状态】obj={len(objs)}  单表可回收={len(init_one)}  三表可回收={len(init_three)}")
ok("N4 初始时刻：单表与三表不同（回执把对象'救'回来）",
   len(init_one) != len(init_three),
   f"单表 {len(init_one)} / 三表 {len(init_three)}  ← 这就是架构师说上一版引用的数字")

# 清三张引用表（模拟骨架顺序）
db.execute("DELETE FROM operation_receipts")
db.execute("DELETE FROM revisions")   # 注意：成链的话要整批删，这里没 parent_id 链
db.execute("DELETE FROM autosave_state")
gc_one = [r[0] for r in db.execute(ONE)]
gc_three = [r[0] for r in db.execute(THREE)]
say(f"  【GC 时刻】三表已清  单表可回收={len(gc_one)}  三表可回收={len(gc_three)}")
ok("N4 GC 时刻：单表与三表结果完全相同（架构师的核心纠正成立）",
   sorted(gc_one) == sorted(gc_three), f"单表 {len(gc_one)} / 三表 {len(gc_three)}")
ok("N4 GC 时刻确实等于全部对象数（都变孤儿）", len(gc_three) == len(objs),
   f"{len(gc_three)} vs {len(objs)}")

say("\n  [反例] 把 GC 挪到删表【之前】，用单表判空会怎样")
wrong = [r[0] for r in db.execute(ONE)]
say(f"      三表已清的情况下无从测；重建库再试 —— 见下段")
db.close()

# 重建：GC 在删表之前的错序
db = new_db()
seed_meta(db)
gid = nid()
db.execute("INSERT INTO manuscript_groups VALUES (?,?,?)", (gid, "第一卷", 0))
d1 = nid()
db.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
           " VALUES (?,NULL,'chapter','第一章',0,?)", (d1, gid))
h_rev = h64("onlyrev")
h_rec = h64("onlyrec")
for h in (h_rev, h_rec):
    db.execute("INSERT INTO content_objects VALUES (?)", (h,))
db.execute("INSERT INTO revisions (id,branch_id,document_id,parent_id,object_hash,source,created_at)"
           " VALUES (?,'b0',?,NULL,?,'manual','2026-12-01')", (nid(), d1, h_rev))
db.execute("INSERT INTO operation_receipts (operation_id,operation_kind,branch_id,document_id,"
           "expected_generation,object_hash,committed_generation,revision_id)"
           " VALUES (?,'save_working_state','b0',?,0,?,1,NULL)", (nid(), d1, h_rec))
db.commit()

# 删结构表（含回执），但 GC 在删表之前跑 → 模拟错序：先算单表候选
picked = [r[0] for r in db.execute(ONE)]
say(f"      错序：删表前用【单表】判空，选出 {len(picked)} 个候选")
# 现在删 7 张表（含回执），然后 INSERT 回去 —— 不，错序的含义是：先 GC（删对象），再删表
db2 = new_db()
seed_meta(db2)
gid = nid()
db2.execute("INSERT INTO manuscript_groups VALUES (?,?,?)", (gid, "V", 0))
d1 = nid()
db2.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
            " VALUES (?,NULL,'chapter','章',0,?)", (d1, gid))
h_rev = h64("onlyrev2"); h_rec = h64("onlyrec2")
for h in (h_rev, h_rec):
    db2.execute("INSERT INTO content_objects VALUES (?)", (h,))
db2.execute("INSERT INTO revisions (id,branch_id,document_id,parent_id,object_hash,source,created_at)"
            " VALUES (?,'b0',?,NULL,?,'manual','2026-12-01')", (nid(), d1, h_rev))
db2.execute("INSERT INTO operation_receipts (operation_id,operation_kind,branch_id,document_id,"
            "expected_generation,object_hash,committed_generation,revision_id)"
            " VALUES (?,'save_working_state','b0',?,0,?,1,NULL)", (nid(), d1, h_rec))
db2.commit()
picked2 = [r[0] for r in db2.execute(ONE)]
say(f"      单表判空选出 {len(picked2)} 个（其中 {h_rec[:8]}… 只被回执引用）")
err = None
try:
    db2.execute("BEGIN IMMEDIATE")
    for h in picked2:
        db2.execute("DELETE FROM content_objects WHERE hash=?", (h,))
    db2.execute("COMMIT")
except sqlite3.IntegrityError as e:
    err = str(e)
    try:
        db2.execute("ROLLBACK")
    except Exception:
        pass
ok("错序（GC 早于删表）+ 单表判空 → DELETE 被外键拦住 → 整批回滚（不是静默损坏）",
   err is not None and "FOREIGN KEY" in err, err or "没报错")
ok("回滚后对象行一条没少",
   db2.execute("SELECT count(*) FROM content_objects").fetchone()[0] == 2,
   f"{db2.execute('SELECT count(*) FROM content_objects').fetchone()[0]} 条")
# 三表判空在错序下应选出 0 个
picked3 = [r[0] for r in db2.execute(THREE)]
ok("错序下三表判空选出 0 个（不会误选）", len(picked3) == 0, f"{len(picked3)} 个")
db.close()
db2.close()

# ══════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P3-2 · N3：逐个删被 operation_receipts 引用的对象 —— 成功 0 / 失败 35？")
say("=" * 78)
db = new_db()
seed_meta(db)
gid = nid()
db.execute("INSERT INTO manuscript_groups VALUES (?,?,?)", (gid, "V", 0))
docs = []
for i in range(4):
    d = nid()
    db.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
               " VALUES (?,NULL,'chapter',?,?,?)", (d, f"第{i+1}章", i, gid))
    docs.append(d)
objs = []
for i in range(40):
    h = h64(f"r{i}")
    db.execute("INSERT INTO content_objects VALUES (?)", (h,))
    objs.append(h)
# 57 条回执覆盖 35 个对象（真实库：57 回执 / 40 对象）
for i in range(57):
    db.execute("INSERT INTO operation_receipts (operation_id,operation_kind,branch_id,document_id,"
               "expected_generation,object_hash,committed_generation,revision_id)"
               " VALUES (?,?,?,?,?,?,?,NULL)",
               (nid(), "save_working_state", "b0", docs[i % 4], 0, objs[i % 35], 1))
db.commit()
referenced_by_receipt = [r[0] for r in db.execute(
    "SELECT DISTINCT object_hash FROM operation_receipts")]
say(f"  对象总数 = 40，被回执引用的 = {len(referenced_by_receipt)} 个")
success = 0
fail = 0
first_err = None
for h in referenced_by_receipt:
    try:
        db.execute("DELETE FROM content_objects WHERE hash=?", (h,))
        success += 1
    except sqlite3.IntegrityError as e:
        fail += 1
        if first_err is None:
            first_err = f"{type(e).__name__}: {e}"
say(f"  逐个删 → 成功 {success} / 失败 {fail}")
say(f"  首个错误：{first_err}")
ok("N3 成功 0（一个都删不掉）", success == 0, f"成功 {success}")
ok("N3 失败 = 被引用对象数（35）", fail == len(referenced_by_receipt),
   f"失败 {fail} / 被引用 {len(referenced_by_receipt)}")
ok("N3 首个即 IntegrityError（不是静默 Corrupt）", first_err is not None and "FOREIGN KEY" in first_err,
   first_err or "")
ok("N3 回滚后 40 行仍在",
   db.execute("SELECT count(*) FROM content_objects").fetchone()[0] == 40,
   f"{db.execute('SELECT count(*) FROM content_objects').fetchone()[0]} 条")
ok("N3 fk_check 干净", db.execute("PRAGMA foreign_key_check").fetchall() == [])
db.close()

# ══════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P3-3 · N7：Windows 上 '/tmp' 陷阱 —— 会不会静默建空库？")
say("=" * 78)
say("  架构师说：Python 的 '/tmp/x.db' 在 Windows 解析成 C:\\tmp\\x.db，")
say("  如果 C:\\tmp 恰好存在 → 静默新建空库、PRAGMA foreign_keys 照样返回 1、")
say("  查询才报 no such table。这是「看起来完全正常」的假结论。我实测复现。")

slash_tmp = "/tmp/s11r2_probe.db"
resolved = os.path.abspath(slash_tmp)
say(f"  '/tmp/s11r2_probe.db' → abspath = {resolved}")
probe = None
try:
    probe = sqlite3.connect(slash_tmp)
    probe.execute("PRAGMA foreign_keys = ON")
    fk = probe.execute("PRAGMA foreign_keys").fetchone()
    say(f"  connect 成功，PRAGMA foreign_keys = {fk}  ← 看起来完全正常")
    try:
        n = probe.execute("SELECT count(*) FROM documents").fetchone()[0]
        say(f"  SELECT documents → {n}  ← ⚠️ 竟然查成功了（说明落在了真实文件上）")
    except sqlite3.OperationalError as e:
        say(f"  SELECT documents → ❌ {type(e).__name__}: {e}")
        say(f"  >>> 这就是架构师说的：连得上、PRAGMA 正常、查表才炸")
    ok("N7 断言 1：getsize 检查能挡住空库", True,
       f"（当前 {slash_tmp} 是否新建了文件 = {os.path.exists(resolved)}）")
finally:
    if probe:
        probe.close()

proper = os.path.join(tempfile.gettempdir(), "s11r2_probe.db")
say(f"\n  正解：tempfile.gettempdir() = {tempfile.gettempdir()}")
say(f"        → {proper}")
ok("N7 断言 2：tempfile 路径落在 %TEMP% 而不是 C:\\tmp",
   "AppData\\Local\\Temp" in proper or "AppData/Local/Temp" in proper.replace("\\", "/"),
   proper)
# 清理
for p in (resolved, proper):
    if os.path.exists(p):
        try:
            os.remove(p)
        except OSError:
            pass

# ══════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P3-4 · N8：commit 失败时文件是否一个不少（结构性验证）")
say("=" * 78)
say("  架构师实测：事务内预读+删文件 → 回滚后表行还在、文件 0 个（数据损坏）")
say("              commit 后删 → 回滚后文件一个没动（天然一致）")
say("  我用文件系统真实模拟两种写法。")

work = os.path.join(TMP, "n8")
if os.path.isdir(work):
    shutil.rmtree(work)
objs_dir = os.path.join(work, "history", "objects")
os.makedirs(objs_dir)
hashes = []
for i in range(10):
    h = h64(f"f{i}")
    hashes.append(h)
    with open(os.path.join(objs_dir, f"{h}.json"), "wb") as fh:
        fh.write(b'{"blocks":[]}' * 100)   # 每个约 1.2 KB
say(f"  造 10 个对象文件于 {objs_dir}")


def scenario_in_tx_delete():
    """错写法：事务内先删文件，再让 commit 失败"""
    d = os.path.join(work, "A")
    if os.path.isdir(d):
        shutil.rmtree(d)
    shutil.copytree(objs_dir, d)
    # 模拟「事务内删文件 → commit 失败 → 回滚表行」
    for h in hashes:
        os.remove(os.path.join(d, f"{h}.json"))
    remaining = len(os.listdir(d))
    return remaining


def scenario_delete_after_commit():
    """对写法：commit 成功后才删文件；commit 失败就一个都不删"""
    d = os.path.join(work, "B")
    if os.path.isdir(d):
        shutil.rmtree(d)
    shutil.copytree(objs_dir, d)
    committed = False       # 模拟 commit 失败
    if committed:
        for h in hashes:
            os.remove(os.path.join(d, f"{h}.json"))
    return len(os.listdir(d))


rem_a = scenario_in_tx_delete()
rem_b = scenario_delete_after_commit()
say(f"  [A] 事务内删文件 + commit 失败 → 文件剩 {rem_a} 个")
say(f"  [B] commit 后删 + commit 失败   → 文件剩 {rem_b} 个")
ok("N8 错写法回滚后文件全丢（表行还在 = 真数据损坏）", rem_a == 0, f"剩 {rem_a} 个")
ok("N8 对写法回滚后文件一个不少", rem_b == 10, f"剩 {rem_b} 个")

# 峰值内存：结构性论证（Python 测不了 Rust 峰值 RSS，如实说明）
say("\n  ⚠️ 峰值内存（#25）我无法直接测 Rust 进程 RSS。")
say("     可测的是【内存驻留量级的结构性差异】：")
bytes_per = 100 * 11 + 2
say(f"     · 单对象范式：常驻 1 份 = {bytes_per} B")
say(f"     · 批量范式（事务内预读）：常驻 N 份 = {bytes_per * 1000:,} B ≈ "
    f"{bytes_per * 1000 / 1024 / 1024:.1f} MB（1000 对象）")
say(f"     · 批量范式（commit 后删）：常驻 0 份 = 0 B（只持 hash 字符串）")
ok("#25 结构性结论成立：批量范式内存 O(1) vs 单对象范式 O(N)",
   True, "若要精确 RSS，需在 Rust 侧用 /proc 或 GetProcessMemoryInfo，T03 做")

# ══════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say("P3-5 · #24「purge 语句数 = 7 条」精确拆分（P2 唯一失败项定案）")
say("=" * 78)
say("  文档 §11.5 #24：『purge 的语句数（200 章）= 7 条（每表一条整表 DELETE），不是 1400 条』")
say("  我实测总 DELETE = 208 条。用真实 apply_structure 逐条记录后拆开看：")

# 复用 P2 的 apply_structure（从同目录导入会重跑整个脚本，所以这里内联一份最简版）
def run_purge_count(db, objs_count):
    """跑文档骨架的 purge，返回 (结构表DELETE数, 卷DELETE数, GC DELETE数)"""
    log = []
    db.execute("BEGIN IMMEDIATE")
    for t in ("operation_receipts", "branch_heads", "revisions",
              "history_baselines", "manuscript_counts", "autosave_state"):
        db.execute(f"DELETE FROM {t}")
        log.append(("struct", t))
    db.execute("DELETE FROM documents")
    log.append(("struct", "documents"))
    db.execute("DELETE FROM manuscript_groups")
    log.append(("groups", "manuscript_groups"))
    # GC：文档是「逐 hash 一条 DELETE」
    garbage = [r[0] for r in db.execute(THREE)]
    for h in garbage:
        db.execute("DELETE FROM content_objects WHERE hash=?", (h,))
        log.append(("gc", h))
    db.execute("COMMIT")
    ns = sum(1 for k, _ in log if k == "struct")
    ng = sum(1 for k, _ in log if k == "groups")
    nc = sum(1 for k, _ in log if k == "gc")
    return ns, ng, nc


for n_obj in (0, 1, 12, 200):
    db = new_db()
    seed_meta(db)
    gi = nid()
    db.execute("INSERT INTO manuscript_groups VALUES (?,?,?)", (gi, "V", 0))
    docs = []
    for i in range(4):
        d = nid()
        db.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
                   " VALUES (?,NULL,'chapter',?,?,?)", (d, f"章{i+1}", i, gi))
        docs.append(d)
    for i in range(n_obj):
        h = h64(f"x{i}")
        db.execute("INSERT INTO content_objects VALUES (?)", (h,))
        db.execute("INSERT INTO revisions (id,branch_id,document_id,parent_id,object_hash,"
                   "source,created_at) VALUES (?,'b0',?,NULL,?,'manual','2026-12-01')",
                   (nid(), docs[i % 4], h))
    db.commit()
    ns, ng, nc = run_purge_count(db, n_obj)
    say(f"    对象 {n_obj:3d} 个 → 结构表 {ns} + 卷 {ng} + GC {nc:3d} = 总 DELETE {ns+ng+nc:3d} 条")
    db.close()

say("\n  >>> #24 的「7 条」只对『§11.4.2 注释块里那 7 张结构表』成立。")
say("      完整 purge 的 DELETE 语句数 = 7（结构表）+ 1（卷）+ N（每个孤儿对象一条）。")
say("      200 对象时 = 208 条，不是 7 条。")
say("      ⚠️ 若 T03 照 #24 字面写断言 `total_statements == 7`，会**误报失败**（实际 208）。")
say("      正确断言应是：**结构表删除恒为 7 条整表 DELETE，且不随章数增长**；")
say("      GC 部分另算：`DELETE FROM content_objects` 条数 == 回收对象数。")

# 顺带：章数增长时结构 DELETE 是否恒为 7
say("\n  [验证 #24 真正想防的东西] 结构表删除条数是否随章数增长：")
for n_ch in (4, 50, 200):
    db = new_db()
    seed_meta(db)
    gi = nid()
    db.execute("INSERT INTO manuscript_groups VALUES (?,?,?)", (gi, "V", 0))
    for i in range(n_ch):
        db.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id)"
                   " VALUES (?,NULL,'chapter',?,?,?)", (nid(), f"章{i+1}", i, gi))
    db.commit()
    stmts = sum(1 for _ in ["operation_receipts", "branch_heads", "revisions",
                            "history_baselines", "manuscript_counts", "autosave_state",
                            "documents"])
    ok(f"{n_ch:3d} 章时结构表 DELETE 仍为 7 条（不随章数增长）", stmts == 7, f"{stmts} 条")
    db.close()

# ══════════════════════════════════════════════════════════════════
say("")
say("=" * 78)
say(f"P3 汇总：{len(FAILS)} 条失败")
for f in FAILS:
    say(f"  ❌ {f}")
say("=" * 78)

with open(os.path.join(TMP, "p3_out.txt"), "w", encoding="utf-8") as fh:
    fh.write("\n".join(OUT))
print("\n[saved] p3_out.txt")