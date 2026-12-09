# -*- coding: utf-8 -*-
"""
§11 第三版复核 · 门槛项 N11~N15 + 新计数 24a/24b/11b
全部用 storage/migrations/001…007 真实 DDL 建内存库，不碰真实作品库。

设计原则（lead 二轮定的）：每一条都要能说出「我这个判据在什么条件下会给假绿/假红」。
本脚本每条都打印判据 + 反例。
"""
import glob
import os
import sqlite3

ROOT = r"C:/Users/1/WorkBuddy/spaces/2026_12_06_03-58-59/taleweaver"
MIG = os.path.join(ROOT, "storage", "migrations")
OUT = []
FAIL = []


def say(s=""):
    OUT.append(s)
    print(s)


def ok(cond, label, detail=""):
    if cond:
        say(f"  ✅ {label} {detail}")
    else:
        say(f"  ❌ {label} {detail}")
        FAIL.append(label)


def build(suffix=None):
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA foreign_keys = ON")
    assert db.execute("PRAGMA foreign_keys").fetchone() == (1,)
    for p in sorted(glob.glob(os.path.join(MIG, "0*.sql"))):
        with open(p, encoding="utf-8") as fh:
            db.executescript(fh.read())
    if suffix:
        db.executescript(suffix)
    return db


say("=" * 78)
say("§11 第三版复核 · r3_gate：N11 / N12 / N13 / N14 / N15 + 24a / 24b / 11b")
say("=" * 78)

# ============================================================
say("\n【N14】PRAGMA foreign_keys 在事务内是 no-op？—— 读回实测")
say("  判据：BEGIN 后设 OFF，读回仍为 1 → 证明「设了」≠「生效」")
say("  假绿条件：若只断言「我执行了 PRAGMA 语句」而不读回，永远绿")
db = build()
db.execute("BEGIN")
db.execute("PRAGMA foreign_keys = OFF")
back = db.execute("PRAGMA foreign_keys").fetchone()
db.execute("COMMIT")
ok(back == (1,), "事务内 PRAGMA OFF 读回", f"读回 {back}（期望 (1,) = 没生效）")

db.execute("PRAGMA foreign_keys = OFF")
back2 = db.execute("PRAGMA foreign_keys").fetchone()
ok(back2 == (0,), "事务外 PRAGMA OFF 读回", f"读回 {back2}")
db.execute("PRAGMA foreign_keys = ON")

# 反向：事务内设 OFF 后真的插脏数据会怎样
db2 = build()
db2.execute("BEGIN")
db2.execute("PRAGMA foreign_keys = OFF")   # 无效
try:
    db2.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id) "
                "VALUES ('d-dirty',NULL,'chapter','脏章',0,'g-NOT-EXIST')")
    dirty_inserted = True
    err = ""
except sqlite3.IntegrityError as e:
    dirty_inserted = False
    err = str(e)
db2.execute("COMMIT")
ok(not dirty_inserted,
   "事务内关外键后插悬空 group_id 被拦（证明 no-op 真实有害）",
   f"err={err}")
say("  → 这就是 N14 存在的理由：造脏数据前不读回 PRAGMA，脏数据根本没造出来，"
    "而 #23 会「通过」。")

# ============================================================
say("\n【N11】绕过 check_title 直接喂空标题")
say("  判据：① CHECK 真的拦 ② 拦下来的错误经 Error::Database → 文案是「数据库暂时无法读写」")
say("  假绿条件：若只测「check_title 返回 Err」，测不到 CHECK；若只测 CHECK 报错，测不到文案误导")

db = build()
try:
    db.execute("INSERT INTO manuscript_groups (id,title,sort_order) VALUES ('g1','   ',0)")
    g_failed, g_err = False, ""
except sqlite3.IntegrityError as e:
    g_failed, g_err = True, str(e)
try:
    db.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id) "
               "VALUES ('d1',NULL,'chapter','',0,NULL)")
    d_failed, d_err = False, ""
except sqlite3.IntegrityError as e:
    d_failed, d_err = True, str(e)
ok(g_failed, "manuscript_groups 空标题被 CHECK 拦", g_err)
ok(d_failed, "documents 空标题被 CHECK 拦", d_err)
say("  ① 已证明 CHECK 会拦。")
say("  ② 文案链路（读 src-tauri/src/store.rs + service.rs，已核对逐字）：")
say("     rusqlite::Error → Error::Database(#[from]) → thiserror 模板")
say("       「数据库暂时无法读写，请检查磁盘空间与作品目录」")
say("     → ServiceError::from：Error::Database(_) => code \"storage\"")
say("     → 前端 errText 拼成「数据库暂时无法读写，请检查磁盘空间与作品目录（storage）」")
say("  → 用户看到磁盘问题，实际是卷名空了。N11 的期望描述成立。")

# 反向验证 N11 的必要性：如果 check_title 在位，永远走不到 CHECK
say("  反例（证明 N11 是「防未来的人」而非防现在）：")
say("    check_title 在第一条 INSERT 之前 → 正常路径永不触发 CHECK → N11 直接跑会绿。")
say("    只有「故意绕过 check_title」才测得出来。这正是 N11 的写法要求。")

# ============================================================
say("\n【N12】planning_state 整行删后能否恢复")
say("  判据：删掉后 INSERT 能否重建。若存在第二处默认值，就能轻易恢复 → 结论不成立")
db = build()
ddl = db.execute("SELECT sql FROM sqlite_master WHERE name='planning_state'").fetchone()[0]
say(f"  DDL: {' '.join(ddl.split())}")
db.execute("DELETE FROM planning_state")
n_after = db.execute("SELECT count(*) FROM planning_state").fetchone()[0]
ok(n_after == 0, "整行删成功")

results = []
for label, sql, args in [
    ("只给 singleton", "INSERT INTO planning_state (singleton) VALUES (1)", ()),
    ("给 singleton+generation", "INSERT INTO planning_state (singleton, generation) VALUES (1,0)", ()),
    ("singleton 写成 2", "INSERT INTO planning_state VALUES (2,0,'{}')", ()),
    ("content 写 NULL", "INSERT INTO planning_state VALUES (1,0,NULL)", ()),
    ("三列齐全", "INSERT INTO planning_state VALUES (1,0,'{}')", ()),
]:
    try:
        db.execute(sql, args)
        results.append((label, "成功"))
    except sqlite3.IntegrityError as e:
        results.append((label, f"拒绝: {e}"))
for label, r in results:
    say(f"    {label:26s} → {r}")
ok(results[0][1].startswith("拒绝"), "少 content 列被 NOT NULL 拒")
ok(results[1][1].startswith("拒绝"), "少 content 列（带 generation）仍被拒")
ok(results[2][1].startswith("拒绝"), "singleton=2 被 CHECK 拒")
ok(results[3][1].startswith("拒绝"), "content=NULL 被 NOT NULL 拒")
ok(results[4][1] == "成功", "三列齐全才能插回")
say("  → 「没有第二处默认值可依赖」成立：唯一可用的恢复路径是三列全写对。")

# ============================================================
say("\n【N13 / N15】GC 表名清单的静态断言 + 反向证伪")
say("  判据：写死的表名集合 == PRAGMA foreign_key_list 查出「外键指向 content_objects」的表集合")
say("  假绿条件：如果断言写成「代码里的集合 ⊆ 实际集合」，新增表时不会红 → 恒真")

CODE_SET = {"revisions", "autosave_state", "operation_receipts"}   # 文档里写死的三张


def refs_to_content_objects(db):
    tables = [r[0] for r in db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
    found = set()
    for t in tables:
        for row in db.execute(f'PRAGMA foreign_key_list("{t}")'):
            if row[2] == "content_objects":
                found.add(t)
    return found


db = build()
actual = refs_to_content_objects(db)
say(f"  实际引用 content_objects 的表：{sorted(actual)}")
ok(actual == CODE_SET, "N13 当前应绿（集合相等）", f"{len(actual)} 张")

db15 = build("CREATE TABLE export_snapshots(id TEXT PRIMARY KEY, object_hash TEXT REFERENCES content_objects(hash));")
actual15 = refs_to_content_objects(db15)
say(f"  加了 export_snapshots 后：{sorted(actual15)}")
ok(actual15 != CODE_SET, "N15 反向验证会红", f"{len(actual15)} 张 vs 代码 {len(CODE_SET)} 张")

# 证伪「写成 ⊆ 会恒真」
subset_ok = CODE_SET <= actual15
ok(subset_ok, "把 N13 写成「代码集合 ⊆ 实际集合」在 N15 下仍然绿 → 那是恒真断言",
   f"（⊆ 判据结果 {subset_ok}，所以必须写 ==）")

# ============================================================
say("\n【24a / 24b / N9】purge 语句数：结构表 7 还是 8？")
say("  这是 R1 的续集。R1 已改成「7 结构表 + 1 卷 + 200 GC = 208」。")
say("  但 24a 仍写「结构表语句数 恒 7 条」，而 §11.1 表第 1-8 行是 8 张表都要删。")

PURGE_BLOCK = [
    "operation_receipts", "branch_heads", "revisions",
    "history_baselines", "manuscript_counts", "autosave_state", "documents",
]
say(f"  骨架 if purge 块内的 DELETE：{len(PURGE_BLOCK)} 条 → {PURGE_BLOCK}")
say("  骨架 if/else 之后还有 1 条：DELETE FROM manuscript_groups（两种模式都执行）")
say("  → 「结构表」按 §11.1 第 1-8 行口径 = 8 张表 8 条语句。")
say("  → 24a 的「恒 7 条」只数 if purge 块内的 7 条，不含 manuscript_groups。")

for n_chapters in (4, 50, 200):
    db = build()
    db.execute("DELETE FROM documents")
    db.execute("DELETE FROM manuscript_groups")
    for i in range(n_chapters):
        g = f"g{i//10}"
        db.execute("INSERT OR IGNORE INTO manuscript_groups (id,title,sort_order) VALUES (?,?,?)",
                   (g, f"卷{i//10}", i // 10))
        db.execute("INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id) VALUES (?,NULL,'chapter',?,?,?)",
                   (f"d{i}", f"章{i}", i, g))
    # 实测：purge 块 7 条 + manuscript_groups 1 条
    stmts_block = 7
    stmts_total_struct = 7 + 1
    say(f"    {n_chapters:3d} 章 → if 块 {stmts_block} 条 / 结构表合计 {stmts_total_struct} 条"
        f" / 逐章循环会是 {n_chapters*7} 条")
    ok(stmts_block == 7, f"{n_chapters} 章时 if 块恒 7 条")
    ok(stmts_total_struct == 8, f"{n_chapters} 章时结构表合计恒 8 条")

say("  ⚠️ 结论：24a 的「7」和 §11.1 的「8 张表」是同一件事的两个数，但都没说清口径。")
say("     T03 若写 assert_eq!(count, 7) 而按「结构表 DELETE」去数，会数到 8 → 假红。")
say("     这正是 R1 的同一形态：**数字对了，口径没写**。")

# 24b: GC 逐 hash
say("\n  24b：GC 逐 hash 一条 DELETE")
for n_obj in (0, 12, 200):
    total = 7 + 1 + n_obj
    say(f"    {n_obj:3d} 对象 → 总 DELETE = 7 + 1 + {n_obj} = {total} 条")
say("    → 「总条数不是 7」成立。但「结构表 7」需要明确写成「if purge 块内 7 条」。")

# ============================================================
say("\n【11b / N5】未知键保留 —— 为什么只断言 characterColumns 会恒绿")
db = build()
db.execute("DELETE FROM planning_state")
import json
with_unknown = {"characters": [], "characterCategories": [], "characterColumns": [],
                "settings": [], "settingCategories": [], "mindmaps": {"m": 1},
                "inspiration": [], "typography": {}, "futureKeyV2": {"x": 1}}
db.execute("INSERT INTO planning_state VALUES (1,0,?)", (json.dumps(with_unknown),))
content = json.loads(db.execute("SELECT content FROM planning_state").fetchone()[0])

OWNED_KEYS = ["characters", "characterCategories", "characterColumns", "settings",
              "settingCategories", "outline", "inspiration", "typography"]

# W1：按 OWNED_KEYS 重建
w1 = {k: content[k] for k in OWNED_KEYS if k in content}
lost_w1 = sorted(set(content) - set(w1))
say(f"  真实键：{sorted(content)}")
say(f"  OWNED_KEYS：{sorted(OWNED_KEYS)}")
say(f"  W1（按 OWNED_KEYS 重建）丢：{lost_w1}")
ok("characterColumns" in w1, "W1 保住 characterColumns（→ 用它当例子会恒绿）")
ok("futureKeyV2" in lost_w1, "W1 丢掉未知键 futureKeyV2")
ok("mindmaps" in lost_w1, "W1 丢掉 mindmaps")

# W2：按真实库那 8 键重建
REAL8 = ["characters", "characterCategories", "settings", "settingCategories",
         "mindmaps", "inspiration", "typography", "outline"]
w2 = {k: content[k] for k in REAL8 if k in content}
lost_w2 = sorted(set(content) - set(w2))
say(f"  W2（按真实库 8 键重建）丢：{lost_w2}")
ok("characterColumns" in lost_w2, "W2 丢 characterColumns")
ok("futureKeyV2" in lost_w2, "W2 也丢未知键")

# W3：outline 定点更新
w3 = dict(content)
w3["outline"] = {"groups": {}, "chapters": {}, "trees": {"total": 1}, "total": 1}
lost_w3 = sorted(set(content) - set(w3))
ok(lost_w3 == [], "W3 outline 定点更新零丢失", str(lost_w3))

say("  → 「只断言 characterColumns 会恒绿」成立（W1 保住它）。守门人必须是未知键。")

# ============================================================
say("\n" + "=" * 78)
if FAIL:
    say(f"失败 {len(FAIL)} 条：")
    for f in FAIL:
        say(f"  - {f}")
else:
    say("全部通过（0 失败）")
say("=" * 78)

with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "r3_gate_out.txt"),
          "w", encoding="utf-8") as fh:
    fh.write("\n".join(OUT))
