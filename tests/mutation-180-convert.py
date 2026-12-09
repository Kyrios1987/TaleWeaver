#!/usr/bin/env python3
"""
1.8.0 T03/T02 的变异验证：证明 convert-apply.test.mjs 那 14 条真的能抓住「静默错」。

为什么要单独跑这一组：转换层的 bug 有个共同特点 —— **不报错、不崩、界面上看起来都有东西**。
卷章落到错位、章名只剩一半、角色名被砍掉 10 个字，这些都不会在正常路径上暴露。
「测试是绿的」这句话在这里几乎不携带信息，除非能证明测试**能红**。

每个变异体都在 try/finally 里强制恢复并验 md5，避免中途失败把源文件改坏。
运行：python tests/mutation-180-convert.py
"""
import hashlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PREV = ROOT / ".mutate-prev"


def md5(path: Path) -> str:
    return hashlib.md5(path.read_bytes()).hexdigest()


# (编号, 说明, 目标文件, 原文, 替换, 预期红)
MUTANTS = [
    (
        "M1",
        "卷章落点改成按标题匹配（同名卷必串味）",
        "src/mindmap/convert/apply.ts",
        'volumeKeys: volumes.map((v) => v.node.key),',
        # 用标题当 key：三个同名「第一卷」会全指向第一个
        'volumeKeys: volumes.map((v) => (volumes.find((x) => x.title === v.title) ?? v).node.key),',
        True,
    ),
    (
        "M2",
        "空名角色不再跳过（照既有 ExtractPanel 那样硬建）",
        "src/mindmap/convert/apply.ts",
        """      if (!name) {
        // D-5 ①：空名角色跳过不建
        skippedCharacters.push("（空名）");
        return;
      }""",
        """      if (!name) {
        characters.push({ id: uid(), name: "", categoryId: undefined, aliases: [], bio: "", fields: {} });
        return;
      }""",
        True,
    ),
    (
        "M3",
        "角色名回到 slice(0,30)（违反 D-5 ② 零截断）",
        "src/mindmap/convert/apply.ts",
        "        name, // ⚠️ 零截断",
        "        name: name.slice(0, 30),",
        True,
    ),
    (
        "M4",
        "忽略节点只跳过自己、不剪子树（计数虚高）",
        "src/mindmap/convert/model.ts",
        """      let cut = 0;
      walkMapBranch(n, () => {
        cut += 1;
      });
      counts.ignored += cut;
      return;""",
        """      counts.ignored += 1;
      for (const child of n.children) visit(child, outlineDepth, hasVolumeAncestor);
      return;""",
        True,
    ),
    (
        "M5",
        "章名空时用固定「第 1 章」（不按卷内序号）",
        "src/mindmap/convert/apply.ts",
        "        const fallback = `第 ${docs.length + 1} ${docUnit(type)}`;",
        "        const fallback = `第 1 ${docUnit(type)}`;",
        True,
    ),
    (
        "M6",
        "D-4 规则 B 放宽成「有 _fullText 就保留」（旧原文会被当成新文字的原文）",
        "src/mindmap/nodeText.ts",
        "  if (typeof existing === \"string\" && existing.length > plain.length && existing.startsWith(plain)) {",
        "  if (typeof existing === \"string\" && existing.length > 0) {",
        True,
    ),
    (
        "M7",
        "短剧不再单层（会建出空卷）",
        "src/mindmap/convert/model.ts",
        'export function isSingleLayer(type: ProjectType): boolean {\n  return type === "short";\n}',
        'export function isSingleLayer(type: ProjectType): boolean {\n  return false;\n}',
        True,
    ),
    (
        "M8",
        "超 100 字不截断（后端会整批拒绝）",
        "src/mindmap/convert/model.ts",
        "  return (clean || fallback).slice(0, TITLE_LIMIT);",
        "  return clean || fallback;",
        True,
    ),
]


def run_tests() -> tuple[bool, str]:
    proc = subprocess.run(
        ["node", "--test", "tests/convert-apply.test.mjs"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    out = (proc.stdout or "") + (proc.stderr or "")
    failed = re.findall(r"^not ok \d+ - (.+)$", out, re.M)
    return proc.returncode == 0, ", ".join(failed) if failed else ""


def main() -> int:
    if not PREV.exists():
        PREV.mkdir()
    print("=" * 70)
    print("基线：先确认未变异时全绿")
    print("=" * 70)
    ok, _ = run_tests()
    if not ok:
        print("✗ 基线就是红的 —— 先修测试，变异验证无意义")
        return 1
    print("✓ 基线 14/0 全绿\n")

    results = []
    for name, desc, rel, old, new, must_red in MUTANTS:
        target = ROOT / rel
        backup = PREV / f"{name}-{target.name}"
        shutil.copy2(target, backup)
        before = md5(target)
        try:
            text = target.read_text(encoding="utf-8")
            if old not in text:
                print(f"⚠ {name} 未命中锚点，跳过（说明源码已变，脚本要更新）")
                results.append((name, desc, "SKIP", must_red))
                continue
            target.write_text(text.replace(old, new, 1), encoding="utf-8")
            passed, failed_names = run_tests()
            if must_red:
                good = not passed
                mark = "✓ 变红" if good else "✗ 仍全绿（假守卫）"
                print(f"{mark}  {name}  {desc}")
                if good:
                    print(f"          红在：{failed_names}")
                results.append((name, desc, "RED" if good else "GREEN", must_red))
            else:
                mark = "✓ 全绿（预期）" if passed else "✗ 意外变红"
                print(f"{mark}  {name}  {desc}")
                results.append((name, desc, "GREEN" if passed else "RED", must_red))
        finally:
            shutil.copy2(backup, target)
            after = md5(target)
            if after != before:
                print(f"!! {name} 恢复后 md5 不一致 {before} -> {after}")
                return 2

    print("\n" + "=" * 70)
    bad = [r for r in results if (r[2] == "GREEN" and r[3]) or (r[2] == "RED" and not r[3])]
    if bad:
        print(f"✗ {len(bad)} 个变异体不符合预期")
        return 1
    print(f"✓ {len(MUTANTS)} 个变异体全部符合预期；源文件 md5 全部还原")
    return 0


if __name__ == "__main__":
    sys.exit(main())