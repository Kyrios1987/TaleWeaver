#!/usr/bin/env python
# T03 变异测试：7 个变异体逐个植入 → 跑 cargo test --lib → 必须变红 → 自动恢复。
#
# 为什么必须是脚本而不是手工：
#   变异测试的危险不是「测不出来」，是「改了忘了改回去」。手工做十几次之后
#   一定会留下一个变异在源码里，而它不会报错，只会让某个守卫永远绿着。
#   所以每个变异体都走 try/finally 强制恢复，并在恢复后校验 md5。
#
# 跑法：python tests/mutation-180-t03.py
# 输出：每个变异体一行结论 + 末尾汇总表。

import hashlib
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STORE = ROOT / "src-tauri" / "src" / "store.rs"
CARGO = ROOT / "src-tauri"


def md5(path):
    return hashlib.md5(path.read_bytes()).hexdigest()


def run_tests():
    """跑 cargo test --lib，返回 (passed, failed, 输出尾部)。"""
    proc = subprocess.run(
        ["cargo", "test", "--lib"],
        cwd=CARGO, capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    out = (proc.stdout or "") + (proc.stderr or "")
    m = re.search(r"test result: \w+\. (\d+) passed; (\d+) failed", out)
    if not m:
        return None, None, out[-3000:]
    return int(m.group(1)), int(m.group(2)), out


# 每个变异体：(编号, 说明, [(原串, 替换串), ...], 期望红在哪几条测试)
MUTANTS = [
    (
        "M1",
        "collect_garbage 删掉 autosave_state 分支 —— 自动保存引用的对象会被当垃圾删",
        [(
            """             SELECT 1 FROM revisions AS r WHERE r.object_hash = co.hash
             UNION ALL
             SELECT 1 FROM autosave_state AS a WHERE a.object_hash = co.hash""",
            """             SELECT 1 FROM revisions AS r WHERE r.object_hash = co.hash""",
        )],
        ["gc_table_list_matches_the_schema"],
    ),
    (
        "M2",
        "collect_garbage 删掉 revisions 分支 —— 历史版本引用的对象会被当垃圾删",
        [(
            """             SELECT 1 FROM revisions AS r WHERE r.object_hash = co.hash
             UNION ALL
             SELECT 1 FROM autosave_state AS a WHERE a.object_hash = co.hash""",
            """             SELECT 1 FROM autosave_state AS a WHERE a.object_hash = co.hash""",
        )],
        ["gc_table_list_matches_the_schema"],
    ),
    (
        "M3",
        "collect_garbage 删掉 operation_receipts 分支 —— 幂等回执引用的对象会被当垃圾删",
        [(
            """             UNION ALL
             SELECT 1 FROM operation_receipts AS o WHERE o.object_hash = co.hash)""",
            """)""",
        )],
        ["gc_table_list_matches_the_schema"],
    ),
    (
        "M4",
        "collect_garbage 把 NOT EXISTS 改成 EXISTS —— 逻辑整个反过来，会把在用的全删掉",
        [("WHERE NOT EXISTS (", "WHERE EXISTS (")],
        ["delete_revision_keeps_object_shared_across_documents"],
    ),
    (
        "M5",
        "collect_garbage 的 DELETE 条件去掉（把待删清单当成空） —— 垃圾永远清不掉",
        [("    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;\n    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)",
          "    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;\n    let _ = rows.collect::<rusqlite::Result<Vec<String>>>()?;\n    Ok(Vec::new())")],
        ["purge_removes_object_rows_and_files"],
    ),
    (
        "M6",
        "check_title 去掉「名称最多 100 个字符」上限",
        [("""    if trimmed.chars().count() > 100 {
        return Err(Error::Invalid("名称最多 100 个字符"));
    }""", "")],
        ["structure_write"],
    ),
    (
        "M7",
        "check_title 去掉空标题校验 —— 空标题会被写进库",
        [("""    if trimmed.is_empty() {
        return Err(Error::Invalid("请输入名称"));
    }""", "")],
        ["structure_write"],
    ),
]


def main():
    backup = Path(tempfile.gettempdir()) / "store-orig-t03.rs"
    shutil.copy2(STORE, backup)
    origin_hash = md5(STORE)
    print(f"原始文件 md5 = {origin_hash}")
    print(f"备份到 {backup}\n")

    print("先确认基线是绿的……")
    p, f, _ = run_tests()
    print(f"基线：{p} passed / {f} failed")
    if f:
        print("基线就是红的，变异测试没有意义。先修基线。")
        return 1
    print()

    results = []
    for mid, desc, patches, expect in MUTANTS:
        print(f"── {mid} {desc}")
        src = backup.read_text(encoding="utf-8")
        ok = True
        for old, new in patches:
            if old not in src:
                print(f"   [跳过] 找不到要替换的片段（源码可能已变）：{old[:60]!r}")
                ok = False
                break
            src = src.replace(old, new, 1)
        if not ok:
            results.append((mid, desc, "片段未命中", [], ""))
            continue

        try:
            STORE.write_text(src, encoding="utf-8")
            p2, f2, out = run_tests()
            if p2 is None:
                print(f"   编译失败（变异本身不成立）：{out[:300]}")
                results.append((mid, desc, "编译失败", [], out[:300]))
                continue
            failed_names = re.findall(r"^test (\S+) \.\.\. FAILED", out, re.M)
            verdict = "变红 ✓" if f2 > 0 else "全绿 ✗（假守卫）"
            print(f"   {p2} passed / {f2} failed → {verdict}")
            for n in failed_names:
                print(f"      红：{n}")
            results.append((mid, desc, verdict, failed_names, ""))
        finally:
            shutil.copy2(backup, STORE)
            if md5(STORE) != origin_hash:
                print("   !!! 恢复失败，md5 不一致，立即中止 !!!")
                return 2

    print("\n" + "=" * 70)
    print("汇总")
    print("=" * 70)
    bad = 0
    for mid, desc, verdict, names, extra in results:
        flag = "✓" if verdict.startswith("变红") else "✗"
        if flag == "✗":
            bad += 1
        print(f"{flag} {mid}  {verdict:16} 红在：{', '.join(n.split('::')[-1] for n in names) or '—'}")
    print()
    if bad:
        print(f"{bad} 个变异体没被抓住 —— 这些位置存在假守卫。")
    else:
        print("全部 7 个变异体都被抓住。")
    print(f"源码已恢复，md5 = {md5(STORE)}（{'与原始一致' if md5(STORE) == origin_hash else '不一致！'}）")
    return 0 if bad == 0 else 1


if __name__ == "__main__":
    sys.exit(main())