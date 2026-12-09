"""1.8.0 变异测试：证明 convert-apply 的新增不变量测试真能抓错。

每个变异体植入 → 跑测试 → 必须变红 → try/finally 恢复 + md5 校验。

规矩（《交接与迭代指南》§2 第 9 条）：有意做的冗余防御，拆单独一处预期全绿，
只有全拆必须红。本文件的变异体逐个标注了预期。
"""
import hashlib
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODEL = ROOT / "src" / "mindmap" / "convert" / "model.ts"
APPLY = ROOT / "src" / "mindmap" / "convert" / "apply.ts"
TEST = ROOT / "tests" / "convert-apply.test.mjs"


def md5(path: Path) -> str:
    return hashlib.md5(path.read_bytes()).hexdigest()


def run_test() -> tuple[bool, str]:
    r = subprocess.run(
        ["node", "--test", str(TEST)],
        cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    out = r.stdout + r.stderr
    failed = [ln for ln in out.splitlines() if ln.startswith("not ok ")]
    return r.returncode != 0, "\n".join(failed[:12]) or "(no failing test lines)"


# 变异体如果只是把代码写坏（编译不过 / 变量没定义），测试当然会红 ——
# 但那种红**不证明测试有效**，只证明语法错误。这一类必须判为无效证据。
BROKEN_EVIDENCE = (
    "SyntaxError",
    "is not defined",
    "Cannot use import statement",
    "Transform failed",
)


def broke_compilation(out: str) -> str:
    for sig in BROKEN_EVIDENCE:
        if sig in out:
            return sig
    return ""


MUTATIONS = [
    {
        "name": "M1 遍历不再下探嵌套卷的子节点（回到旧行为：卷下卷里的章消失）",
        "file": MODEL,
        "old": "      const childVolume = land.dropped ? volumeKey : n.key;\n      const childChapter = land.dropped ? chapterKey : null;\n      for (const c of n.children) walk(c, false, childVolume, childChapter, null, 0);",
        "new": "      const childVolume = land.dropped ? volumeKey : n.key;\n      const childChapter = land.dropped ? chapterKey : null;\n      if (!land.dropped) for (const c of n.children) walk(c, false, childVolume, childChapter, null, 0);",
        "expect_red": True,
        "why": "旧实现里非顶层卷被丢时整枝都不看；改回后「卷2 里的章」不见了，嵌套测试必须红",
    },
    {
        "name": "M2 章不再下探子节点（旧行为：章下章消失）",
        "file": MODEL,
        "old": "      for (const c of n.children) walk(c, false, volumeKey, n.key, null, 0);",
        "new": "      // mutated: 不下探",
        "expect_red": True,
        "why": "章下挂章测试必须红",
    },
    {
        "name": "M3 character/setting 处继续下探（旧行为：子设定被建两遍）",
        "file": MODEL,
        "old": "    // character / setting：只记一项，子节点是卡片内容，不下探\n    items.push({\n      node: n,\n      land,\n      volumeKey: null,\n      chapterKey: null,\n      parentPlotKey: null,\n      outlineDepth: 0,\n    });",
        "new": "    // mutated: 下探\n    items.push({\n      node: n,\n      land,\n      volumeKey: null,\n      chapterKey: null,\n      parentPlotKey: null,\n      outlineDepth: 0,\n    });\n    for (const c of n.children) walk(c, false, null, null, null, 0);",
        "expect_red": True,
        "why": "子设定测试必须红（雾港 + 码头 + 灯塔都变成平级）",
    },
    {
        "name": "M4 scanPlan 不再整枝剪掉 ignore（角色/设定会从忽略子树里漏出来）",
        "file": MODEL,
        "old": '    if (n.level === "ignore" || n.level === "note") {\n      walkMapBranch(n, () => {\n        ignored += 1;\n      });\n      return;\n    }',
        "new": '    if (n.level === "ignore" || n.level === "note") {\n      items.push({\n        node: n,\n        land: { kind: "none", asLoose: false, dropped: false },\n        volumeKey: null,\n        chapterKey: null,\n        parentPlotKey: null,\n        outlineDepth: 0,\n      });\n      for (const c of n.children) walk(c, false, volumeKey, chapterKey, parentPlotKey, plotDepth);\n      return;\n    }',
        "expect_red": True,
        "why": "ignore 测试必须红（忽略节点下的角色被扫出来建卡、ignored 计数变 0）",
    },
    {
        "name": "M5 孤儿情节点不判 dropped（旧行为：谎报「并入第 1 层」）",
        "file": MODEL,
        "old": "      if (orphan) land = { kind: \"none\", asLoose: false, dropped: true };",
        "new": "      if (false && orphan) land = { kind: \"none\", asLoose: false, dropped: true };",
        "expect_red": True,
        "why": "顶层情节点测试必须红",
    },
    {
        "name": "M6 countPlan 偷偷多加 1 卷（证明等式不是恒真）",
        "file": MODEL,
        "old": "        case \"volume\":\n          counts.volumes += 1;",
        "new": "        case \"volume\":\n          counts.volumes += 2;",
        "expect_red": True,
        "why": "不变量测试必须红 —— 证明它真的在比对，不是两边同一个函数互相验证",
    },
    {
        "name": "M7 短剧单层失效（isSingleLayer 恒 false）",
        "file": MODEL,
        "old": "export function isSingleLayer(type: ProjectType): boolean {\n  return type === \"short\";\n}",
        "new": "export function isSingleLayer(type: ProjectType): boolean {\n  void type;\n  return false;\n}",
        "expect_red": True,
        "why": "短剧单层测试与不变量测试必须红",
    },
]


def main() -> int:
    originals = {p: (p.read_bytes(), md5(p)) for p in {m["file"] for m in MUTATIONS}}
    test_md5_before = md5(TEST)
    failures: list[str] = []

    # 先跑一次基线，必须绿
    red, detail = run_test()
    if red:
        print("!! 基线就是红的，变异无意义：\n" + detail)
        return 1
    print("基线：全绿 ✓\n")

    try:
        for mut in MUTATIONS:
            path: Path = mut["file"]
            original = originals[path][0]
            text = original.decode("utf-8")
            if mut["old"] not in text:
                failures.append(f'{mut["name"]}: 变异点没找到（代码已变，需重写变异体）')
                print(f'✗ {mut["name"]}\n    找不到变异点，跳过')
                continue
            path.write_bytes(text.replace(mut["old"], mut["new"], 1).encode("utf-8"))
            try:
                red, detail = run_test()
                # 完整输出要看一眼，判断是不是「写坏了」而不是「被测出来了」
                full = subprocess.run(
                    ["node", "--test", str(TEST)],
                    cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8", errors="replace",
                )
                sig = broke_compilation(full.stdout + full.stderr)
                if sig:
                    failures.append(
                        f'{mut["name"]}: 变异体把代码写坏了（{sig}），这条红是假证据'
                    )
                    print(f'✗ {mut["name"]}\n    变异体造成 {sig}，红是假证据（不是被断言抓出来的）')
                    continue

                if red == mut["expect_red"]:
                    print(f'✓ {mut["name"]}\n    预期{"红" if mut["expect_red"] else "绿"}，实测{"红" if red else "绿"}')
                    if red:
                        # 打印到具体断言，确认是「因为正确的原因」变红
                        lines = (full.stdout + full.stderr).splitlines()
                        for i, ln in enumerate(lines):
                            if ln.startswith("not ok "):
                                cause = ""
                                for j in range(i + 1, min(i + 10, len(lines))):
                                    if "error:" in lines[j]:
                                        cause = lines[j].strip()[:180]
                                        break
                                print(f"    失败：{ln[7:]}  {cause}")
                    else:
                        failures.append(f'{mut["name"]}: 预期红但实测绿（测试没抓到）')
                else:
                    failures.append(
                        f'{mut["name"]}: 预期{"红" if mut["expect_red"] else "绿"}，实测{"红" if red else "绿"}'
                    )
                    print(f'✗ {mut["name"]}\n    预期{"红" if mut["expect_red"] else "绿"}，实测{"红" if red else "绿"}')
            finally:
                path.write_bytes(original)
    finally:
        for p, (data, _) in originals.items():
            p.write_bytes(data)

    # 恢复校验
    print("\n--- 恢复校验 ---")
    for p, (_, want) in originals.items():
        got = md5(p)
        ok = "✓" if got == want else "✗"
        print(f'{ok} {p.name}  {got[:12]} (期望 {want[:12]})')
        if got != want:
            failures.append(f"{p.name} 恢复失败，md5 不符")
    if md5(TEST) != test_md5_before:
        failures.append("测试文件被误改")

    red, detail = run_test()
    print(f'\n恢复后重跑：{"红（异常！）" if red else "绿 ✓"}')
    if red:
        failures.append(f"恢复后测试仍红：{detail}")

    print()
    if failures:
        print("存在失败项：")
        for f in failures:
            print("  -", f)
        return 1
    print("全部变异体按预期表现，恢复后全绿。")
    return 0


if __name__ == "__main__":
    sys.exit(main())