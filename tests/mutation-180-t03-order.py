#!/usr/bin/env python
# T03 第二批变异：apply_structure 的 7 条删除语句顺序（反向拓扑序）。
#
# 上一批（mutation-180-t03.py）验的是 collect_garbage 的 3 个分支与标题校验。
# 这一批专门验「顺序」——7 条 DELETE 的顺序是硬约束，任何一条被挪动，
# 都必须在真实外键下报 FOREIGN KEY constraint failed，从而让 purge 整批回滚。
#
# 关键前提（已在 store.rs 注释里实测记录）：7 张外键表全无 ON DELETE CASCADE，
# 且 Project::open 显式开了 PRAGMA foreign_keys。所以这个顺序不是风格，是可执行约束。
#
# 跑法：python tests/mutation-180-t03-order.py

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

# 7 条语句的原样（含缩进），用来整体重排
STMT = {
    "receipts": '                tx.execute("DELETE FROM operation_receipts", [])?;',
    "heads": '                tx.execute("DELETE FROM branch_heads", [])?;',
    "revisions": '                tx.execute("DELETE FROM revisions", [])?;',
    "baselines": '                tx.execute("DELETE FROM history_baselines", [])?;',
    "counts": '                tx.execute("DELETE FROM manuscript_counts", [])?;',
    "autosave": '                tx.execute("DELETE FROM autosave_state", [])?;',
    "documents": '                tx.execute("DELETE FROM documents", [])?;',
}
CORRECT_ORDER = ["receipts", "heads", "revisions", "baselines", "counts", "autosave", "documents"]


def block(order):
    return "\n".join(STMT[k] for k in order)


def md5(p):
    return hashlib.md5(p.read_bytes()).hexdigest()


def run_tests():
    proc = subprocess.run(["cargo", "test", "--lib"], cwd=CARGO,
                          capture_output=True, text=True, encoding="utf-8", errors="replace")
    out = (proc.stdout or "") + (proc.stderr or "")
    m = re.search(r"test result: \w+\. (\d+) passed; (\d+) failed", out)
    if not m:
        return None, None, out
    return int(m.group(1)), int(m.group(2)), out


MUTANTS = [
    ("O1", "把 autosave_state 挪到 documents 之后 —— 自动保存行还在指已删的章",
     ["receipts", "heads", "revisions", "baselines", "counts", "documents", "autosave"],
     ["purge_succeeds_with_parent_child_documents", "purge_succeeds_on_a_two_branch_project"]),
    ("O2", "把 revisions 挪到 operation_receipts 之前 —— 回执的复合外键会拦住",
     ["revisions", "receipts", "heads", "baselines", "counts", "autosave", "documents"],
     ["purge_succeeds_on_a_two_branch_project"]),
    ("O3", "把 revisions 挪到 branch_heads 之前 —— 分支头的三元组外键会拦住",
     ["receipts", "revisions", "heads", "baselines", "counts", "autosave", "documents"],
     ["purge_succeeds_on_a_two_branch_project"]),
    ("O4", "把 documents 提到最前 —— 所有引用它的 4 张表全部悬空",
     ["documents", "receipts", "heads", "revisions", "baselines", "counts", "autosave"],
     ["purge_succeeds_with_parent_child_documents", "purge_succeeds_on_a_two_branch_project"]),
    ("O5", "把 history_baselines 挪到 documents 之后",
     ["receipts", "heads", "revisions", "counts", "autosave", "documents", "baselines"],
     []),
    ("O6", "把 manuscript_counts 挪到 documents 之后",
     ["receipts", "heads", "revisions", "baselines", "autosave", "documents", "counts"],
     []),
]


def main():
    backup = Path(tempfile.gettempdir()) / "store-order-t03.rs"
    shutil.copy2(STORE, backup)
    origin = md5(STORE)
    print(f"原始 md5 = {origin}\n")

    src = backup.read_text(encoding="utf-8")
    correct = block(CORRECT_ORDER)
    if correct not in src:
        print("找不到 7 条语句的原样块，源码可能已改，先人工核对：")
        print(correct)
        return 3

    print("基线……")
    p, f, _ = run_tests()
    print(f"  {p} passed / {f} failed")
    if f:
        print("基线红，停。")
        return 1
    print()

    results = []
    for mid, desc, order, expect in MUTANTS:
        print(f"── {mid} {desc}")
        mutated = src.replace(correct, block(order), 1)
        try:
            STORE.write_text(mutated, encoding="utf-8")
            p2, f2, out = run_tests()
            if p2 is None:
                print("   编译失败")
                results.append((mid, desc, "编译失败", []))
                continue
            names = re.findall(r"^test (\S+) \.\.\. FAILED", out, re.M)
            verdict = "变红 ✓" if f2 > 0 else "全绿（此顺序在现有数据下不触发外键）"
            print(f"   {p2} passed / {f2} failed → {verdict}")
            for n in names:
                print(f"      红：{n.split('::')[-1]}")
            if f2 > 0 and expect:
                missed = [e for e in expect if not any(e == n.split("::")[-1] for n in names)]
                if missed:
                    print(f"      ⚠ 预期红但没红：{missed}")
            results.append((mid, desc, verdict, names))
        finally:
            shutil.copy2(backup, STORE)
            if md5(STORE) != origin:
                print("   !!! 恢复失败，中止 !!!")
                return 2

    print("\n" + "=" * 70)
    for mid, desc, verdict, names in results:
        flag = "✓" if verdict.startswith("变红") else "·"
        print(f"{flag} {mid} {verdict:34} {', '.join(n.split('::')[-1] for n in names) or '—'}")
    print(f"\n源码已恢复，md5 = {md5(STORE)}（{'一致' if md5(STORE)==origin else '不一致！'}）")
    return 0


if __name__ == "__main__":
    sys.exit(main())