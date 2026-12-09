"""外键事故模型实测：漏查一张表，是「静默删掉 + 事后报错」还是「当场报错 + 整批回滚」？

## 为什么要有这个脚本

2026-12-10 我（工程师）对 lead 说：「只查 revisions 就 GC，会删掉仍被 operation_receipts
引用的对象，回执重放时报 `Error::Corrupt`」。

QA 实测推翻了这个说法。lead 的纠正：「别把『数据损坏』和『功能失败』混为一谈 —— 前者要
靠防御设计，后者只要顺序对就没事。」

两个事故模型指向完全不同的工程动作：
  模型 A（我的，错的）→ 工程师会去做「事后校验 / 补偿 / 修复机制」
  模型 B（QA 的，对的）→ 工程师会知道「写错了就是功能做不成，别指望外键兜着你」

我的错误在于**推演方式**：数出「三表引用 content_objects」就下了「不联合就会删掉」的结论，
中间隔着外键这一层，我没验。lead 的原话：「以后这类推演，多问一句『那外键会拦吗』。」

## 这个脚本验什么

1. `PRAGMA foreign_keys` 是否真为 ON（store.rs 的 apply 逻辑）
2. `content_objects` 被几张表引用（不靠数 SQL，靠 `PRAGMA foreign_key_list` 让 SQLite 自己说）
3. 构造「只被 operation_receipts 引用、不被 revisions/autosave_state 引用」的对象，
   逐个 DELETE，看成功 0 还是失败 0
4. 断言事务回滚后数据**逐行原样**、`foreign_key_check` 干净
5. 顺手验 keep 三条件（QA 那版 `ORDER BY sort_order, id` 会卷内交错）
6. 顺手验 purge 整表删（含自引用 parent_id 三层嵌套）是否一次过

## 用法

    python tests/verify-fk-accident-model-180.py

**全程在 `tempfile.gettempdir()` 下的临时副本，绝不碰真实作品库。**
⚠️ 不用 Git Bash 的 `/tmp`：在 Windows 上它会映射到 `C:\tmp`，路径不存在时 sqlite3
会**静默新建一个空库**，`PRAGMA foreign_keys` 照样返回 1，看起来一切正常 —— 架构师
踩过这个坑。故本脚本用 `tempfile.gettempdir()` 并断言库非空。
"""
import os
import re
import sqlite3
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MIGRATIONS = ROOT / "storage" / "migrations"

PASS = []
FAIL = []


def check(name, ok, detail=""):
    """`detail` 允许传**可调用对象**，这样它只在失败时求值。

    这不是洁癖：`rot_hint()` 会去读 `store.rs` 并做一趟比对，如果 PASS 时也跑，
    它的输出会出现在 PASS 行里 —— 读日志的人会看到「PASS ... 新增表 X 未纳入 GC」，
    分不清那是真的红了还是在解释守卫口径。
    """
    detail = detail() if callable(detail) else detail
    (PASS if ok else FAIL).append((name, detail))
    mark = "PASS" if ok else "FAIL"
    print(f"[{mark}] {name}" + (f" — {detail}" if detail else ""))


def gc_hardcoded_tables():
    """从 `src-tauri/src/store.rs` 的 `collect_garbage` 里**读出来**它写死了哪几张引用表。

    ⚠️ 不在这里另抄一份清单。抄一份等于「测试自己验自己」：生产代码漏了一张表、
    测试里那份也跟着漏（或者测试改了生产没改），守卫会绿着撒谎。
    守卫的价值全在「它读的是被保护对象本身」。

    抽取方式：`FROM x AS y` —— 这个函数里每张表都带别名，写法统一。
    排除 `content_objects`（那是被扫描的表，不是引用者）。
    """
    source = (ROOT / "src-tauri" / "src" / "store.rs").read_text(encoding="utf-8")
    start = source.index("fn collect_garbage")
    end = source.index("\nfn ", start + 1)
    names = re.findall(r"FROM\s+([A-Za-z_][A-Za-z0-9_]*)\s+AS\s+", source[start:end])
    return sorted(set(name for name in names if name != "content_objects"))


def rot_hint(actual):
    """迁移腐化守卫失败时的报错文案。

    lead 的要求原话：「别只输出两个 Vec 的 diff —— 一年后看到这条红，得能立刻知道该改哪里。」
    所以这里把「缺了哪张、会导致什么、去哪改」写成一句人话。
    """
    try:
        hardcoded = gc_hardcoded_tables()
    except (OSError, ValueError) as error:
        return f"连 collect_garbage 都没读出来（{error}），守卫本身坏了，先修脚本"
    missing = [name for name in actual if name not in hardcoded]
    extra = [name for name in hardcoded if name not in actual]
    if missing:
        fix = "".join(
            f"\n    UNION ALL SELECT 1 FROM {name} AS x WHERE x.object_hash = co.hash"
            for name in missing)
        return (
            f"collect_garbage 写死的引用表为 {hardcoded}，数据库实际有 {actual}，"
            f"新增表 {missing} 未纳入 GC，会导致清空重建时（先删 7 张表、再 GC）"
            f"整批回滚，用户看到「数据库暂时无法读写，请检查磁盘空间与作品目录」——"
            f"指向磁盘、实际是漏了一张表。改 src-tauri/src/store.rs 的 collect_garbage，"
            f"在那三个 EXISTS 后面补上：{fix}"
        )
    if extra:
        return (
            f"collect_garbage 写死的引用表为 {hardcoded}，数据库实际有 {actual}，"
            f"多出的 {extra} 在当前库里已不存在（迁移删表了？）—— 查一下 store.rs 是否残留旧表名"
        )
    return f"写死 {hardcoded} / 实际 {actual}"


def build_db(tag="main"):
    """用 storage/migrations 的**真实 DDL** 建库，不自造表结构。

    自造表结构只能证明「我写的约束能拦」，测不到真实约束。这个区别是关键 ——
    QA 复核架构师那次就是因为真造了数据，才挖出 keep 模式乱序那条 P0。

    `tag` 用于开独立子目录：同一进程里要建多个库比对时，固定路径会撞
    Windows 的文件占用锁（WinError 32）。
    """
    path = Path(tempfile.gettempdir()) / f"tw-fk-verify-180-{tag}" / "project.db"
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        path.unlink()
    conn = sqlite3.connect(str(path))
    conn.executescript("PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;")
    for sql in sorted(MIGRATIONS.glob("*.sql")):
        conn.executescript(sql.read_text(encoding="utf-8"))
    conn.commit()
    # 断言真建起来了，不是空库（Git Bash /tmp → C:\tmp 那个坑）
    assert path.stat().st_size > 0, f"库文件是空的：{path}"
    tables = [r[0] for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
    assert "content_objects" in tables and "documents" in tables, tables
    return conn, path, tables


def seed(conn):
    """造出真实形状的数据：1 篇正文 3 章、2 分支、revisions 成链、回执各自引用。"""
    # 显式列名：003 迁移给 project_info 加过 script_template，位置插入会被后续迁移打翻
    conn.execute(
        "INSERT INTO project_info (singleton,id,project_type,format_version,script_template) "
        "VALUES (1,'p1','novel',1,NULL)")
    conn.execute("INSERT INTO branches VALUES ('br-main','主分支',1)")
    conn.execute("INSERT INTO branches VALUES ('br-alt','副分支',0)")
    conn.execute("INSERT INTO manuscript_groups VALUES ('g1','第一卷',0)")
    for index, (doc_id, group) in enumerate(
            [("d1", "g1"), ("d2", "g1"), ("d3", None)]):
        conn.execute(
            "INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id) "
            "VALUES (?,NULL,'chapter',?,?,?)",
            (doc_id, f"第{index + 1}章", index, group))

    # 每个 hash 造一个 64 位小写十六进制串（表上有 CHECK 约束，假 hash 会被拒）
    objects = {}
    for doc in ("d1", "d2", "d3"):
        for branch in ("br-main", "br-alt"):
            for role in ("autosave", "rev", "receipt"):
                key = f"{doc}-{branch}-{role}"
                objects[key] = (key.encode().hex() + "0" * 64)[:64]

    for hash_value in objects.values():
        conn.execute("INSERT INTO content_objects VALUES (?)", (hash_value,))

    for doc in ("d1", "d2", "d3"):
        conn.execute(
            "INSERT INTO autosave_state VALUES ('br-main',?,1,?,'2026-12-10T00:00:00Z')",
            (doc, objects[f"{doc}-br-main-autosave"]))
        conn.execute(
            "INSERT INTO history_baselines VALUES ('br-main',?,'2026-12-10T00:00:00Z')", (doc,))
        conn.execute("INSERT INTO manuscript_counts VALUES ('br-main',?,100)", (doc,))

    # revisions 成链：每条 parent 指向上一条（验证「成链 revision 整表删」）
    for doc in ("d1", "d2", "d3"):
        for branch in ("br-main", "br-alt"):
            previous = None
            for seq in range(1, 4):
                rev_id = f"{doc}-{branch}-r{seq}"
                conn.execute(
                    "INSERT INTO revisions (id,branch_id,document_id,parent_id,"
                    "object_hash,source,created_at) VALUES (?,?,?,?,?,'automatic',?)",
                    (rev_id, branch, doc, previous,
                     objects[f"{doc}-{branch}-rev"], f"2026-12-10T0{seq}:00:00Z"))
                previous = rev_id
            conn.execute("INSERT INTO branch_heads VALUES (?,?,?)",
                         (branch, doc, previous))

    # 回执：**只被回执引用**的对象就在这里（revisions 用的是另一个 hash）
    seq = 0
    for doc in ("d1", "d2", "d3"):
        seq += 1
        conn.execute(
            "INSERT INTO operation_receipts (operation_id,operation_kind,branch_id,"
            "document_id,expected_generation,object_hash,committed_generation,revision_id) "
            "VALUES (?,?,?,?,?,?,?,NULL)",
            (f"op-{seq}", "save_working_state", "br-main", doc, 0,
             objects[f"{doc}-br-main-receipt"], 1))
    conn.commit()
    return objects


def counts(conn):
    tables = [r[0] for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
    return {t: conn.execute(f"SELECT count(*) FROM {t}").fetchone()[0] for t in tables}


def main():
    conn, path, tables = build_db()
    print(f"临时副本：{path}\n")

    # ---- 1) 外键真的开着吗 ----
    fk = conn.execute("PRAGMA foreign_keys").fetchone()[0]
    check("PRAGMA foreign_keys = 1（store.rs 的 apply 逻辑）", fk == 1, f"实际 {fk}")

    # ---- 2) content_objects 到底被几张表引用：让 SQLite 自己说 ----
    referrers = []
    for table in tables:
        for row in conn.execute(f"PRAGMA foreign_key_list({table})"):
            if row[2] == "content_objects":
                referrers.append(table)
    referrers = sorted(set(referrers))
    check("content_objects 的引用表 = 3 张（用 PRAGMA 让 SQLite 说，不靠数 SQL）",
          len(referrers) == 3, f"实际 {referrers}")

    objects = seed(conn)
    before = counts(conn)
    print(f"\n造数据完成：{before}\n")

    # ---- 3) 核心：只被 operation_receipts 引用的对象，删得掉吗 ----
    # 「只查 revisions」的 GC 会判定这些对象是孤儿 —— 因为 revisions 用的是别的 hash。
    only_receipt = [objects[f"{doc}-br-main-receipt"] for doc in ("d1", "d2", "d3")]
    genuinely_orphan = [objects[f"{doc}-br-main-receipt"] for doc in ()]  # 备用

    still_referenced = []
    for hash_value in only_receipt:
        in_rev = conn.execute(
            "SELECT 1 FROM revisions WHERE object_hash=?", (hash_value,)).fetchone()
        in_auto = conn.execute(
            "SELECT 1 FROM autosave_state WHERE object_hash=?", (hash_value,)).fetchone()
        in_receipt = conn.execute(
            "SELECT 1 FROM operation_receipts WHERE object_hash=?", (hash_value,)).fetchone()
        # 这三个断言证明「只查 revisions 会把它当孤儿」这个前提成立
        still_referenced.append((hash_value, bool(in_rev), bool(in_auto), bool(in_receipt)))
    check("前提成立：这些对象不在 revisions、不在 autosave_state、只在 operation_receipts",
          all(not rev and not auto and rec for _, rev, auto, rec in still_referenced),
          f"{len(still_referenced)} 个对象")

    # 逐个 DELETE，**每个独立事务**，模拟「照只查 revisions 的写法逐个回收」
    success = 0
    foreign_key_errors = 0
    messages = set()
    for hash_value, *_ in still_referenced:
        try:
            with conn:  # 成功才 commit，异常自动 rollback
                conn.execute("DELETE FROM content_objects WHERE hash=?", (hash_value,))
            success += 1
        except sqlite3.IntegrityError as error:
            foreign_key_errors += 1
            messages.add(str(error))
    check("逐个 DELETE：成功 0 / 失败 3（外键当场拦住）",
          success == 0 and foreign_key_errors == len(still_referenced),
          f"成功 {success} / 外键报错 {foreign_key_errors}：{sorted(messages)}")
    check("报错信息是 FOREIGN KEY constraint failed",
          any("FOREIGN KEY constraint failed" in m for m in messages), str(sorted(messages)))

    # ---- 4) 回滚后数据逐行原样 + foreign_key_check 干净 ----
    after = counts(conn)
    check("回滚后各表行数与造数据后**逐表相同**（不是「大概还在」）",
          after == before,
          f"差异 {({k: (before[k], after[k]) for k in before if before[k] != after.get(k)})}")
    violations = conn.execute("PRAGMA foreign_key_check").fetchall()
    check("PRAGMA foreign_key_check 无违规", not violations, f"{violations[:3]}")

    # ---- 5) keep 三条件：QA 那版会卷内交错，架构师那版不会 ----
    seed_keep(conn)
    arch = order_of(conn, """SELECT d.id FROM documents AS d
        LEFT JOIN manuscript_groups AS g ON g.id = d.group_id
        WHERE d.group_id IS NOT NULL
        ORDER BY coalesce(g.sort_order, 2147483647), d.sort_order, d.id""")
    qa = order_of(conn, """SELECT d.id FROM documents AS d
        LEFT JOIN manuscript_groups AS g ON g.id = d.group_id
        WHERE d.group_id IS NOT NULL
        ORDER BY d.sort_order, d.id""")
    check(
        "架构师版 keep：卷内不交错（a1,a2 相邻 / b1,b2 相邻）+ 脏数据章被 LEFT JOIN 保留",
        adjacent(arch, "a1", "a2") and adjacent(arch, "b1", "b2") and "dirty" in arch,
        f"{arch}")
    check(
        "QA 版（不带 g.sort_order）会卷内交错，确认会倒退",
        not adjacent(qa, "a1", "a2") and adjacent(qa, "a1", "b1"),
        f"{qa} —— a1 后面跟的是 b1 而不是 a2，卷内被打散")

    # 漏 WHERE 会把原有未归属章一起重排
    no_where = order_of(conn, """SELECT d.id FROM documents AS d
        LEFT JOIN manuscript_groups AS g ON g.id = d.group_id
        ORDER BY coalesce(g.sort_order, 2147483647), d.sort_order, d.id""")
    check("漏 WHERE 会把未归属章 u1/u2 一起卷进来（用户左栏顺序被改）",
          "u1" in no_where or "u2" in no_where, f"{no_where}")
    # 换成 JOIN 会漏掉脏数据章（group_id 指向不存在的卷）
    inner = order_of(conn, """SELECT d.id FROM documents AS d
        JOIN manuscript_groups AS g ON g.id = d.group_id
        WHERE d.group_id IS NOT NULL
        ORDER BY g.sort_order, d.sort_order, d.id""")
    check("改成 JOIN 会漏掉脏数据章（留悬空外键）", "dirty" not in inner, f"{inner}")

    # ---- 6_5) 顺序敏感性：GC 在「删表之前」还是「删表之后」跑，结论完全不同 ----
    #
    # 这一节是**因为我自己犯了一次错才加的**：
    # 我先是照着「对象仍被引用」的场景测出「外键会拦住」，然后把这条结论贴到骨架里
    # 「GC 在 7 张表删空之后跑」的场景上 —— 那个场景下引用表已空，三表联合和只查
    # revisions 结果一模一样，「漏查会报错」根本测不出来。
    #
    # 教训：**测之前先把代码里的实际执行顺序抄下来**。同一个查询，在两个顺序下
    # 语义完全不同；把 A 场景的实测结论贴到 B 场景，数据是真的，结论是假的。
    three = """SELECT hash FROM content_objects AS co WHERE NOT EXISTS (
        SELECT 1 FROM revisions AS r WHERE r.object_hash = co.hash
        UNION ALL SELECT 1 FROM autosave_state AS a WHERE a.object_hash = co.hash
        UNION ALL SELECT 1 FROM operation_receipts AS o WHERE o.object_hash = co.hash)"""
    only_rev = """SELECT hash FROM content_objects AS co WHERE NOT EXISTS (
        SELECT 1 FROM revisions AS r WHERE r.object_hash = co.hash)"""
    # 假想的「未来迁移新增的引用表」：验证写死表名会随迁移腐化
    extra = """SELECT hash FROM content_objects AS co WHERE NOT EXISTS (
        SELECT 1 FROM revisions AS r WHERE r.object_hash = co.hash
        UNION ALL SELECT 1 FROM autosave_state AS a WHERE a.object_hash = co.hash
        UNION ALL SELECT 1 FROM operation_receipts AS o WHERE o.object_hash = co.hash
        UNION ALL SELECT 1 FROM future_refs AS f WHERE f.object_hash = co.hash)"""

    def purge_then_gc(sql, tag):
        """复现骨架的真实顺序：先删 7 张表，再 GC。返回 (判为孤儿数, 删除失败数)。"""
        probe, probe_path, _ = build_db(tag)
        probe.executescript("""CREATE TABLE future_refs (
            id TEXT PRIMARY KEY NOT NULL,
            object_hash TEXT NOT NULL REFERENCES content_objects(hash)) STRICT;""")
        probe.execute(
            "INSERT INTO project_info (singleton,id,project_type,format_version,script_template) "
            "VALUES (1,'p1','novel',1,NULL)")
        probe.execute("INSERT INTO branches VALUES ('br','main',1)")
        probe.execute(
            "INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id) "
            "VALUES ('d1',NULL,'chapter','D1',0,NULL)")
        hash_value = "a" * 64
        probe.execute("INSERT INTO content_objects VALUES (?)", (hash_value,))
        # 只被这张「未来表」引用 —— 三表联合看不见它
        probe.execute("INSERT INTO future_refs VALUES ('s1',?)", (hash_value,))
        probe.commit()
        with probe:
            for statement in (
                "DELETE FROM operation_receipts", "DELETE FROM branch_heads",
                "DELETE FROM revisions", "DELETE FROM history_baselines",
                "DELETE FROM manuscript_counts", "DELETE FROM autosave_state",
                "DELETE FROM documents",
            ):
                probe.execute(statement)
        orphans = [row[0] for row in probe.execute(sql)]
        failed = 0
        for orphan in orphans:
            try:
                with probe:
                    probe.execute("DELETE FROM content_objects WHERE hash=?", (orphan,))
            except sqlite3.IntegrityError:
                failed += 1
        probe.close()
        return len(orphans), failed

    orphan_three, failed_three = purge_then_gc(three, "gc-three")
    orphan_four, failed_four = purge_then_gc(extra, "gc-four")
    check("骨架顺序下，漏查「未来新增表」会外键报错 → 整批回滚（这是三表联合的真实价值）",
          orphan_three == 1 and failed_three == 1,
          f"三表联合：判孤儿 {orphan_three} / 删失败 {failed_three}")
    check("把未来表纳入后不再误删（证明「漏查」而非「表不存在」是根因）",
          orphan_four == 0 and failed_four == 0,
          f"四表联合：判孤儿 {orphan_four} / 删失败 {failed_four}")
    # ⚠️ 两边必须是**独立来源**：`referrers` 来自 PRAGMA（库里真实存在的引用表），
    # `hardcoded` 来自读 `collect_garbage` 的函数体（代码里写死的表名）。
    # 若这里改成和字面量列表比，那就是「测试自己验自己」——代码漏了一张表，
    # 这条断言反而更容易恒真。这正是它在防的那种错。
    hardcoded = gc_hardcoded_tables()
    check("写死的表名清单必须与 PRAGMA 动态查出的完全一致（迁移腐化守卫）",
          hardcoded == referrers,
          lambda: rot_hint(referrers))

    # N15 的脚本版：临时加一张引用 content_objects 的表，上面对「写死 == 动态」的比较必须变红。
    # 只断言相等而没有这条，守卫会退化成一句恒真的话。
    probe, _probe_path, _ = build_db("gc-guard-rot")
    probe.executescript("""CREATE TABLE export_snapshots (
        id TEXT PRIMARY KEY NOT NULL,
        object_hash TEXT NOT NULL REFERENCES content_objects(hash)) STRICT;""")
    probe.commit()
    after_rot = sorted(
        table
        for table in [row[0] for row in probe.execute(
            "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
        if any(fk[2] == "content_objects" for fk in probe.execute(f"PRAGMA foreign_key_list({table})"))
    )
    probe.close()
    check("N15 反向验证：加一张假想表后，写死清单与动态清单必须不等（证明守卫能证伪）",
          gc_hardcoded_tables() != after_rot,
          lambda: f"加表后动态为 {after_rot}，写死仍是 {gc_hardcoded_tables()} —— 两者不等才算守卫有效")

    # ---- 6) purge 整表删：自引用父子嵌套一次过 ----
    seed_deep(conn)
    depth = conn.execute(
        "SELECT count(*) FROM documents").fetchone()[0]
    nested = conn.execute(
        "SELECT count(*) FROM documents WHERE parent_id IS NOT NULL").fetchone()[0]
    try:
        with conn:
            for statement in (
                "DELETE FROM operation_receipts", "DELETE FROM branch_heads",
                "DELETE FROM revisions", "DELETE FROM history_baselines",
                "DELETE FROM manuscript_counts", "DELETE FROM autosave_state",
                "DELETE FROM documents",
            ):
                conn.execute(statement)
        purged = conn.execute("SELECT count(*) FROM documents").fetchone()[0]
        # 3 层自引用链（n3→n2→n1）：整表单条 DELETE 由 SQLite 内部处理，与深度无关。
        # 逐条删（DELETE ... WHERE id=?）在这种结构上必失败，这正是架构师改整表删的原因。
        check("purge 整表删 7 条语句一次过（3 层自引用链）",
            purged == 0 and depth == 3 and nested == 2,
            f"节点 {depth} / 带 parent_id {nested} / 残留 {purged}")
        remaining = conn.execute("PRAGMA foreign_key_check").fetchall()
        check("purge 后 foreign_key_check 干净", not remaining, f"{remaining[:3]}")
    except sqlite3.IntegrityError as error:
        check("purge 整表删 7 条语句一次过（3 层自引用链）", False, str(error))

    conn.close()

    print(f"\n{'=' * 60}")
    print(f"PASS {len(PASS)} / FAIL {len(FAIL)}")
    if FAIL:
        for name, detail in FAIL:
            print(f"  FAIL: {name} — {detail}")
        return 1
    print("\n结论（三句，缺一句就会误事）：")
    print("  1. 对象**仍被引用**时逐个 DELETE 会 100% 被外键拦住 → 事务回滚 → 数据一行没少。")
    print("     不是「静默删掉、事后 Corrupt」。这是 §6 验的（对应 GC 在删表之前跑的场景）。")
    print("  2. 但骨架的真实顺序是「先删 7 张表、再 GC」——此时引用表已空，")
    print("     三表联合与只查 revisions 结果**完全相同**。所以「漏查会误删」在这个顺序下测不出来。")
    print("  3. 三表联合的真实价值是**防迁移腐化**：将来新增一张引用 content_objects 的表，")
    print("     写死的表名会静默漏掉它，用户点清空重建时炸出")
    print("     「数据库暂时无法读写，请检查磁盘空间与作品目录」——指向磁盘，实际是漏了一张表。")
    print("\n⚠️ 教训：同一个查询在「删表前」和「删表后」跑，语义完全不同。")
    print("   测之前先把代码里的实际执行顺序抄下来，别把 A 场景的实测结论贴到 B 场景。")
    return 0


def seed_keep(conn):
    """keep 场景：2 卷各 2 章 + 2 条原有未归属 + 1 条脏数据章。

    坑：`PRAGMA foreign_keys` 在事务内是 **no-op**（SQLite 明确行为，不报错、静默忽略）。
    所以必须先 commit 到自动提交态，再关外键插脏数据，插完恢复。
    """
    conn.execute("DELETE FROM operation_receipts")
    conn.execute("DELETE FROM branch_heads")
    conn.execute("DELETE FROM revisions")
    conn.execute("DELETE FROM history_baselines")
    conn.execute("DELETE FROM manuscript_counts")
    conn.execute("DELETE FROM autosave_state")
    conn.execute("DELETE FROM documents")
    conn.execute("DELETE FROM manuscript_groups")
    conn.execute("INSERT INTO manuscript_groups VALUES ('ga','A卷',0)")
    conn.execute("INSERT INTO manuscript_groups VALUES ('gb','B卷',1)")
    conn.commit()

    rows = [("a1", "ga", 0), ("a2", "ga", 1),
            ("b1", "gb", 0), ("b2", "gb", 1),
            ("u1", None, 0), ("u2", None, 1),
            ("dirty", "no-such-group", 0)]
    # dirty 那条故意指向不存在的卷，模拟真实库里的脏数据。
    # 关外键是为了**造出**这个状态，不是为了绕过我要验的约束。
    conn.execute("PRAGMA foreign_keys = OFF")
    try:
        for doc_id, group, sort in rows:
            conn.execute(
                "INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id) "
                "VALUES (?,NULL,'chapter',?,?,?)", (doc_id, doc_id.upper(), sort, group))
        conn.commit()
    finally:
        conn.execute("PRAGMA foreign_keys = ON")
    assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1


def seed_deep(conn):
    """三层自引用 + 成链 revision，验证整表删与层级深度无关。"""
    conn.execute("DELETE FROM documents")
    for doc_id, parent in [("n1", None), ("n2", "n1"), ("n3", "n2")]:
        conn.execute(
            "INSERT INTO documents (id,parent_id,kind,title,sort_order,group_id) "
            "VALUES (?,?,'chapter',?,0,NULL)", (doc_id, parent, doc_id.upper()))
    conn.commit()


def order_of(conn, sql):
    return [row[0] for row in conn.execute(sql)]


def adjacent(order, first, second):
    """判断 second 是否紧跟在 first 后面（用于「卷内是否交错」）。"""
    if first not in order:
        return False
    index = order.index(first)
    return index + 1 < len(order) and order[index + 1] == second


if __name__ == "__main__":
    raise SystemExit(main())