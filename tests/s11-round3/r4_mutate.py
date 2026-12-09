# -*- coding: utf-8 -*-
"""
§11 第三版复核 · 变异测试：逐条破坏 §11 的关键约束，看落盘测试能否拦住。

## 为什么用变异测试而不是读代码

读代码只能回答「测试里有没有提到这件事」，回答不了「这件事坏掉时测试会不会红」。
本轮已经抓到两条「提到了但没在验」：
  - #24 语句数：测试名与注释都说「7 条」，实现里零计数
  - N13 迁移腐化守卫：断言比的是「数据库 vs 测试里硬编码的三表」，从未读 store.rs

变异测试把这个问题变成可判定的：**破坏约束 → 跑测试 → 红了才算真的在守。**

## 用法

    python tests/s11-round3/r4_mutate.py            # 跑全部变异体
    python tests/s11-round3/r4_mutate.py --list     # 只列变异体

输出写 `r4_mutate_out.txt`。脚本跑完必定把 store.rs 恢复原状（try/finally）。

## 假绿条件（本条纪律要求每条判据都写）

「测试红了」不代表「守对了」：可能是编译失败、也可能是别的测试顺带红了。
所以每个变异体都记三项：编译是否过、红的是哪条测试、是否「正确的测试红」。
编译失败一律标记为 INVALID（不计入拦截成功），避免把编译器报警当成测试有效。
文件头「假绿条件」两条 05:05 补记（跑出假绿之后写的）：
  - **「没验成」也是假绿**：第一版汇总只判 `NOT_CAUGHT` 为空就打印
    「✅ 所有变异体都被拦住了」，于是 3 个 INVALID（`link.exe` 抢锁）被算进了全绿。
    把「我没验」说成「验过了、没问题」，与本轮批评别人的假绿同型。
    现在三态分开判，任一非空则退出码 2。
  - **基线会过期**：第一版 `restore()` 无条件用备份覆盖 store.rs。若备份之后
    有人改了 store.rs，恢复会把别人的改动**静默抹掉**，且文件仍是可编译的、
    谁都不会发现。现在只有「当前内容 == 我写进去的变异体」才恢复，否则拒绝并报警。
"""
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parents[2]
STORE = ROOT / "src-tauri" / "src" / "store.rs"
CARGO_DIR = ROOT / "src-tauri"
OUT_FILE = pathlib.Path(__file__).resolve().parent / "r4_mutate_out.txt"

BASELINE = pathlib.Path(tempfile.gettempdir()) / "store_baseline_r4.rs"
# 本次进程写进 STORE 的变异体内容。`restore()` 靠它认出「现在文件里是我的变异」，
# 从而区分「该恢复」与「有人（工程师）中途改了，别覆盖」。
LAST_MUTANT: list[str] = []

OUT = []


def say(s=""):
    OUT.append(s)
    print(s)


# 每个变异体：(名称, old, new, 期望红的测试名片段)
MUTANTS = [
    (
        "M1 keep 去掉 WHERE（只取卷内章 → 全取）",
        """                         LEFT JOIN manuscript_groups AS g ON g.id = d.group_id
                         WHERE d.group_id IS NOT NULL
                         ORDER BY coalesce(g.sort_order, 2147483647), d.sort_order, d.id\"""",
        """                         LEFT JOIN manuscript_groups AS g ON g.id = d.group_id
                         ORDER BY coalesce(g.sort_order, 2147483647), d.sort_order, d.id\"""",
        "keep_does_not_renumber_existing_loose_documents",
    ),
    (
        "M2 keep 去掉卷序 ORDER BY",
        """                         ORDER BY coalesce(g.sort_order, 2147483647), d.sort_order, d.id\"""",
        """                         ORDER BY d.sort_order, d.id\"""",
        "keep_releases_documents_to_the_end_and_preserves_their_order",
    ),
    (
        "M3 keep 用 JOIN 替代 LEFT JOIN",
        """                         LEFT JOIN manuscript_groups AS g ON g.id = d.group_id""",
        """                         JOIN manuscript_groups AS g ON g.id = d.group_id""",
        "keep_catches_orphan_group_references_without_dangling_foreign_keys",
    ),
    (
        "M4 注释掉 check_title（模拟「为性能简化」）",
        """        for group in &req.groups {
            check_title(&group.title)?;
            for doc in &group.documents {
                check_title(&doc.title)?;
            }
        }
        for doc in &req.loose_documents {
            check_title(&doc.title)?;
        }""",
        """        // 变异：校验被注释掉""",
        "invalid_requests_are_rejected_before_any_write",
    ),
    (
        "M5 整表 DELETE 改回逐章循环（1400 条，#24 明确禁止）",
        """                tx.execute("DELETE FROM operation_receipts", [])?;
                tx.execute("DELETE FROM branch_heads", [])?;
                tx.execute("DELETE FROM revisions", [])?;
                tx.execute("DELETE FROM history_baselines", [])?;
                tx.execute("DELETE FROM manuscript_counts", [])?;
                tx.execute("DELETE FROM autosave_state", [])?;
                tx.execute("DELETE FROM documents", [])?;""",
        """                // 变异：逐章循环 + 子先于父（能过 #18，语句数仍 1400）
                let per_chapter: Vec<String> = {
                    let mut stmt = tx.prepare(
                        "WITH RECURSIVE depth(id, d) AS (
                             SELECT id, 0 FROM documents WHERE parent_id IS NULL
                             UNION ALL
                             SELECT c.id, depth.d + 1 FROM documents c JOIN depth ON c.parent_id = depth.id
                         )
                         SELECT d.id FROM documents d LEFT JOIN depth ON depth.id = d.id
                         ORDER BY coalesce(depth.d, 0) DESC")?;
                    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
                    rows.collect::<rusqlite::Result<Vec<_>>>()?
                };
                for doc in &per_chapter {
                    for table in ["operation_receipts", "branch_heads", "revisions",
                                  "history_baselines", "manuscript_counts", "autosave_state"] {
                        tx.execute(&format!("DELETE FROM {table} WHERE document_id = ?1"), [doc])?;
                    }
                    tx.execute("DELETE FROM documents WHERE id = ?1", [doc])?;
                }""",
        # 工程师 01:53 版新补了 trace 计数测试；本轮复跑就是要验它是否真的在数
        "purge_statement_counts_split_structural_from_garbage",
    ),
    (
        "M6 删文件挪到 commit 之前（N8 要防的形态）",
        """        tx.commit()?; // ← 到此结构层原子性达成""",
        """        // 变异：删文件提前到 commit 之前
        {
            let objects_dir = self.root.join("history/objects");
            for hash in &garbage {
                let _ = fs::remove_file(objects_dir.join(format!("{hash}.json")));
            }
        }
        tx.commit()?;""",
        "purge_keeps_object_files_when_commit_fails",
    ),
    (
        "M7 GC 漏掉 autosave_state（N13 要防的迁移腐化）",
        """             UNION ALL
             SELECT 1 FROM autosave_state AS a WHERE a.object_hash = co.hash
""",
        "",
        "gc_table_list_matches_the_schema",
    ),
]


def restore():
    """把 store.rs 恢复成基线（`guarded_restore` 的底层实现，勿直接调用）。

    ⚠️ 这里必须防「覆盖别人的改动」。踩过的坑：我在 01:48 备份了基线，
    工程师在 01:53 和 01:58 继续改了 store.rs（+72 行新测试）。
    如果 `restore()` 无条件用 01:48 的基线覆盖，工程师那些改动会被**静默抹掉**，
    而且文件看起来「正常」（因为基线本身是可编译的），谁都不会发现。

    判据：只有确认「当前文件就是我写进去的那个变异体」时才恢复。
    对不上说明有人改过 → 拒绝覆盖，报出来让人处理。
    """
    if not BASELINE.exists():
        return
    if not STORE.exists():
        shutil.copyfile(BASELINE, STORE)
        return
    current = STORE.read_text(encoding="utf-8")
    base = BASELINE.read_text(encoding="utf-8")
    if current == base:
        return  # 已经是基线，无需恢复
    if LAST_MUTANT and current == LAST_MUTANT[0]:
        shutil.copyfile(BASELINE, STORE)
        return


def guarded_restore():
    """`restore()` 的安全版：拒绝覆盖时就明说，不要静默。"""
    if not BASELINE.exists() or not STORE.exists():
        return
    current = STORE.read_text(encoding="utf-8")
    base = BASELINE.read_text(encoding="utf-8")
    if current == base:
        return
    if LAST_MUTANT and current == LAST_MUTANT[0]:
        shutil.copyfile(BASELINE, STORE)
        return
    print(
        "\n🔴 拒绝恢复：store.rs 的内容既不是基线、也不是我写进去的变异体。\n"
        "   说明有人在本次运行期间改了它。**不覆盖**，请人工确认：",
        f"\n   当前 {len(current)} 字符 / 基线 {len(base)} 字符",
    )


def run_cargo_test(timeout=300):
    """跑 cargo test --lib，返回 (编译成功, 通过数, 失败数, 失败测试名列表)。"""
    proc = subprocess.run(
        ["cargo", "test", "--lib"],
        cwd=str(CARGO_DIR),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )
    out = (proc.stdout or "") + (proc.stderr or "")
    # `link.exe failed: exit code 1104` / `LNK1104` 是**环境**问题（并发编译抢同一个
    # target 目录的文件锁），不是被测代码有问题。归成 COMPILE_ERROR 会把「没验成」
    # 记成「变异无效」，凭空丢掉一个变异体 —— 本轮真实发生了 3 次（M3/M5/M6）。
    if re.search(r"LNK1104|link\.exe.*failed", out):
        return False, 0, 0, ["LINK_BUSY: 并发编译抢文件锁，非代码问题"]
    if "error[E" in out or "error: could not compile" in out:
        first = next((ln for ln in out.split("\n") if ln.startswith("error")), "")
        return False, 0, 0, [f"COMPILE_ERROR: {first[:120]}"]
    m = re.search(r"test result: (\w+)\. (\d+) passed; (\d+) failed", out)
    if not m:
        return False, 0, 0, ["NO_TEST_RESULT"]
    passed, failed = int(m.group(2)), int(m.group(3))
    names = re.findall(r"^test (\S+) \.\.\. FAILED", out, re.M)
    return True, passed, failed, names


def run_cargo_test_with_retry(timeout=300, attempts=4):
    """环境性失败（链接器抢锁）重试；真正的编译错误不重试，直接返回。"""
    for attempt in range(1, attempts + 1):
        ok, passed, failed, names = run_cargo_test(timeout)
        busy = names and names[0].startswith("LINK_BUSY")
        if not busy:
            return ok, passed, failed, names
        if attempt < attempts:
            time.sleep(5 * attempt)  # 让另一路编译先收尾
    return ok, passed, failed, names


def main():
    if not BASELINE.exists():
        shutil.copyfile(STORE, BASELINE)
        say(f"基线备份：{BASELINE}")
    else:
        # 基线新鲜度检查：基线 ≠ 当前 store.rs 说明上次运行后有人改过。
        # 不刷新就会在**旧代码**上做变异，得到一份看起来完整、其实与被测版本无关的结论。
        current = STORE.read_text(encoding="utf-8")
        base = BASELINE.read_text(encoding="utf-8")
        if current != base:
            shutil.copyfile(STORE, BASELINE)
            say(f"⚠️ 基线已过期（基线 {len(base)} 字符 / 当前 {len(current)} 字符），已刷新")
            say("   说明上次运行之后有人改过 store.rs —— 本轮变异基于最新代码")

    say("=" * 78)
    say("r4_mutate · 变异测试：破坏约束，看测试是否真的红")
    say("=" * 78)

    # 先跑基线，确认起点是绿的
    say("\n[基线] 未变异状态下跑一次")
    ok, passed, failed, names = run_cargo_test_with_retry()
    say(f"  编译 {'成功' if ok else '失败'} / 通过 {passed} / 失败 {failed}")
    if not ok or failed != 0:
        say("  ❌ 基线不绿，后面的结论全部无意义，先修基线")
        OUT_FILE.write_text("\n".join(OUT), encoding="utf-8")
        return 1

    base_passed = passed
    results = []

    for name, old, new, expected in MUTANTS:
        say(f"\n[{name}]")
        baseline_text = BASELINE.read_text(encoding="utf-8")
        if old not in baseline_text:
            say("  ⚠️ 锚点没找到（代码结构变了？）—— 该变异体跳过，不算拦截成功")
            results.append({"name": name, "verdict": "ANCHOR_MISSING", "failed_tests": []})
            continue
        mutant_text = baseline_text.replace(old, new, 1)
        LAST_MUTANT[:] = [mutant_text]
        STORE.write_text(mutant_text, encoding="utf-8")
        try:
            ok, passed, failed, names = run_cargo_test_with_retry()
            if not ok:
                say(f"  编译失败 → INVALID（编译器报警不算测试有效）：{names[0][:90]}")
                results.append({"name": name, "verdict": "INVALID", "failed_tests": names})
                continue
            if failed == 0:
                say(f"  🔴 全部 {passed} 个测试仍通过 → **约束坏了没人管**")
                say(f"     期望拦住它的测试：{expected}")
                results.append({
                    "name": name, "verdict": "NOT_CAUGHT",
                    "expected": expected, "failed_tests": [],
                })
            else:
                hit = expected in names or any(expected in n for n in names)
                say(f"  🟢 {failed} 个测试红：{names[:4]}")
                say(f"     期望的「{expected}」{'在' if hit else '不在'}其列")
                results.append({
                    "name": name,
                    "verdict": "CAUGHT_BY_EXPECTED" if hit else "CAUGHT_BY_OTHER",
                    "failed_tests": names,
                })
        finally:
            guarded_restore()

    # ---- 汇总 ----
    say("\n" + "=" * 78)
    say("汇总")
    say("=" * 78)
    say(f"  基线通过数：{base_passed}")
    counts = {}
    for r in results:
        counts[r["verdict"]] = counts.get(r["verdict"], 0) + 1
    for k, v in sorted(counts.items()):
        say(f"  {k:20s} {v}")
    say("")

    # ⚠️ 这里必须区分「拦住了」「没拦住」「没验成」三态。
    # 上一版只判 `not_caught` 为空就打印「✅ 所有变异体都被拦住了」——
    # 于是 3 个 INVALID（链接器抢锁）被算进了「全绿」。
    # 那是**同一个假绿**：把「我没验」说成「验过了、没问题」。
    not_caught = [r for r in results if r["verdict"] == "NOT_CAUGHT"]
    unverified = [r for r in results
                  if r["verdict"] in ("INVALID", "ANCHOR_MISSING")]
    by_other = [r for r in results if r["verdict"] == "CAUGHT_BY_OTHER"]

    if not_caught:
        say("  🔴 约束被破坏但测试全绿（假绿）：")
        for r in not_caught:
            say(f"     - {r['name']}")
            say(f"       期望的守卫「{r['expected']}」不存在或没在验")
    if unverified:
        say("  ⚠️ 没验成（不计入拦截成功，也不算假绿）：")
        for r in unverified:
            say(f"     - {r['name']} [{r['verdict']}] {r['failed_tests'][:1]}")
    if by_other:
        say("  ⚠️ 有测试红了，但不是期望的那条（守卫可能守错了对象）：")
        for r in by_other:
            say(f"     - {r['name']} → 实际红的是 {r['failed_tests'][:3]}")

    caught = counts.get("CAUGHT_BY_EXPECTED", 0)
    total = len(results)
    if not not_caught and not unverified and not by_other:
        say(f"  ✅ 全部 {total} 个变异体都被期望的测试拦住了")
    else:
        say(f"  ❌ 结论不完整：{caught}/{total} 个变异体被期望的测试拦住")
        say("     「没验成」不等于「通过」—— 必须补齐后再下结论")

    OUT_FILE.write_text("\n".join(OUT), encoding="utf-8")
    say(f"\n输出已写 {OUT_FILE}")
    # 有任何未拦截或未验成，退出码非 0（让 CI / 调用方能据此判定）
    return 0 if (not not_caught and not unverified and not by_other) else 2


if __name__ == "__main__":
    if "--list" in sys.argv:
        for name, _, _, expected in MUTANTS:
            print(f"  {name}\n      期望守卫：{expected}")
        sys.exit(0)
    try:
        code = main()
    finally:
        guarded_restore()
        print(f"\n[收尾] store.rs 当前 {STORE.stat().st_size} B")
    sys.exit(code)