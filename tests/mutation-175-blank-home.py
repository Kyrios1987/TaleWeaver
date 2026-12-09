# 1.7.5「覆盖安装后主页空白」的变异验证。
#
# 目的：确认 tests/qa-175-blank-home.mjs 不是假守卫。
#
# ⚠️ 硬约束（1.7.4 踩过，写进脚本让下次不会再错）：
#   Tauri 的 release exe 把 dist/ 前端资源**编译进 exe 内部**，QA 跑的是 exe 不是 dist。
#   所以每个变异体必须 `npm run build` **然后** `npx tauri build --no-bundle`。
#   只 build 前端会让所有变异体「未被抓住」，看着像测试全废，其实是验证链断了。
import hashlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP = ROOT / "src/App.tsx"


def md5(p: Path) -> str:
    return hashlib.md5(p.read_bytes()).hexdigest()


def run(cmd, timeout=1800):
    return subprocess.run(cmd, cwd=str(ROOT), shell=True, capture_output=True,
                          text=True, encoding="utf-8", errors="replace", timeout=timeout)


def build_all():
    r = run("npm run build")
    if r.returncode != 0:
        raise RuntimeError(f"前端构建失败：\n{(r.stdout or '')[-1500:]}")
    r = run("npx tauri build --no-bundle")
    if r.returncode != 0:
        raise RuntimeError(f"exe 构建失败：\n{(r.stdout or '')[-1500:]}")


def run_qa():
    r = run("node tests/qa-175-blank-home.mjs", timeout=900)
    out = (r.stdout or "") + (r.stderr or "")
    m = re.search(r"通过\s*(\d+)\s*/\s*失败\s*(\d+)", out)
    ok = bool(m) and m.group(2) == "0"
    return ok, out[-1800:]


# ============ 变异体 ============
#
# ⚠️ 这组变异体与其它变异脚本的判读方式**不同**，别照搬「拆一处必须变红」的规则。
#
# 原因：这次是**冗余防御** —— 初始化收敛、启动校验判据、渲染兜底三处任意一处都能
# 独立挡住「空白」。所以拆掉单独一处时测试**仍然全绿是正确行为**，不是假守卫：
# 用户看到的确实不空白了。真正该红的是「三处全拆 = 退回 1.7.4」。
#
# 已实测确认（2026-12-10，逐处单独验，结果记录在此防止后人重跑）：
#   · 只留初始化收敛（拆渲染兜底）→ 10/0 全绿。证明初始化确实能独立修好。
#   · 只留渲染兜底（拆初始化+启动校验）→ 9/1，**B4 红**：
#       「activeTab 应被收敛为 home，实得 <作品 id>」
#     这条信息量最大：渲染兜底只保证**本次**不空白，脏值仍留在 localStorage，
#     下次启动还要再兜一次；只有初始化收敛能把脏值**永久清掉**。
#     所以两处不是重复劳动，各自负责不同的事 —— 别以为有兜底就能删初始化。
#
# 因此 M1-M3 记录为「预期不红（冗余生效）」，M4 为「必须红」。

FIXED_INIT = '''const [active, setActive] = useState<string>(() => {
    const saved = localStorage.getItem(ACTIVE_KEY) || "home";
    if (saved === "home") return "home";
    const known = loadTabs().some((t) => t.projectId === saved);
    if (!known) {
      localStorage.setItem(ACTIVE_KEY, "home");
      return "home";
    }
    return saved;
  });'''

BROKEN_INIT = '''const [active, setActive] = useState<string>(() => localStorage.getItem(ACTIVE_KEY) || "home");'''

FIXED_CHECK = '''setActive((cur) => {
            if (cur === "home") return cur;
            return next.some((t) => t.projectId === cur) ? cur : "home";
          });'''

BROKEN_CHECK = '''setActive((cur) => (cur === "home" || ids.has(cur) ? cur : "home"));'''

FIXED_VIS = '''const activeTabExists = active === "home" || tabs.some((t) => t.projectId === active);
  const showBookshelf = !activeTabExists || active === "home";'''

BROKEN_VIS = '''const showBookshelf = active === "home";'''

MUTANTS = [
    ("M1", "只拆初始化收敛（active 直接读 localStorage）",
     [(APP, FIXED_INIT, BROKEN_INIT)],
     "预期不红：启动校验或渲染兜底仍能挡住", False),
    ("M2", "只拆启动校验判据（退回 ids.has，按「作品是否存在」）",
     [(APP, FIXED_CHECK, BROKEN_CHECK)],
     "预期不红：初始化收敛与渲染兜底仍能挡住", False),
    ("M3", "只拆渲染兜底（书架可见性退回 active === home）",
     [(APP, FIXED_VIS, BROKEN_VIS)],
     "预期不红：初始化收敛会先把 active 纠回 home", False),
    ("M4", "三处全拆 = 完整退回 1.7.4",
     [(APP, FIXED_INIT, BROKEN_INIT), (APP, FIXED_CHECK, BROKEN_CHECK), (APP, FIXED_VIS, BROKEN_VIS)],
     "必须红：用户原始现场必须复现出空白", True),
]


def main():
    print("=" * 62)
    print("步骤 0：确认基线全绿")
    ok, out = run_qa()
    if not ok:
        print("基线不是全绿，变异验证无意义：")
        print(out)
        return 2
    print("基线全绿 ✓")

    backup = ROOT / ".mutation-backup-175"
    if backup.exists():
        shutil.rmtree(backup)
    backup.mkdir()
    origin = md5(APP)
    shutil.copy2(APP, backup / APP.name)

    results = []
    try:
        for name, desc, edits, expect, must_red in MUTANTS:
            print("\n" + "=" * 62)
            print(f"{name}：{desc}")
            print(f"     {expect}")
            try:
                text = APP.read_text(encoding="utf-8")
                for path, old, new in edits:
                    if old not in text:
                        print("  ⚠ 变异片段没匹配上（源码已变？）")
                        raise RuntimeError("片段未匹配")
                    text = text.replace(old, new, 1)
                APP.write_text(text, encoding="utf-8")
                print("  已变异")

                build_all()
                ok, out = run_qa()
                verdict = "变红" if not ok else "全绿"
                if must_red:
                    good = not ok
                    print(f"  {'✓' if good else '✗'} {verdict}（必须红）")
                else:
                    # 冗余防御：拆单独一处后仍然全绿，是**正确**行为
                    good = ok
                    print(f"  {'✓' if good else '✗'} {verdict}（预期全绿：另外两处仍生效）")
                if not ok:
                    for line in out.splitlines():
                        s = line.strip()
                        if s.startswith("✗") or s.startswith("·"):
                            print(f"      {s[:150]}")
                results.append((name, desc, expect, verdict, good))
            finally:
                shutil.copy2(backup / APP.name, APP)
                assert md5(APP) == origin, "恢复失败！md5 不一致"
                print("  已恢复（md5 校验通过）")
    finally:
        if md5(APP) != origin:
            shutil.copy2(backup / APP.name, APP)
            print("  兜底恢复 App.tsx")
        shutil.rmtree(backup, ignore_errors=True)

    print("\n" + "=" * 62)
    print("变异验证汇总")
    for name, desc, expect, got, good in results:
        print(f"  {'✓' if good else '✗'}  {name}  {desc}  → {got}")
    all_ok = all(r[4] for r in results)

    print("\n恢复正式构建…")
    build_all()
    ok, _ = run_qa()
    print(f"恢复正常态后 QA：{'全绿' if ok else '仍有失败（需检查）'}")
    return 0 if all_ok and ok else 1


if __name__ == "__main__":
    sys.exit(main())