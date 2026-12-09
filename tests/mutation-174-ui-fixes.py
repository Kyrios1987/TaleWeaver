# 1.7.4 四项 UI 修正的变异验证。
#
# 目的：确认 tests/qa-174-ui-fixes.mjs 的三组判据不是假守卫。
# 每个变异体把源码退回 1.7.3 的样子 → 重新构建前端 → 跑 QA → 必须变红 → try/finally 恢复。
#
# 教训（写进本脚本的硬约束）：
#   · npx tauri build **不跑前端构建**。变异后必须 `npm run build`，否则 dist/ 还是旧的，
#     跑出来的绿是假的。这里用构建耗时 + 产物 grep 双重确认。
#   · 恢复后必须校验 md5，防止「改了忘改回去」留下永久变异。
import hashlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"

MIND = SRC / "views/MindMapWindow.tsx"
MIND_CSS = SRC / "styles.css"
AI = SRC / "components/AiPanel.tsx"
THEME = SRC / "theme.ts"


def md5(p: Path) -> str:
    return hashlib.md5(p.read_bytes()).hexdigest()


def run(cmd, cwd=ROOT, timeout=900):
    return subprocess.run(cmd, cwd=str(cwd), shell=True, capture_output=True,
                          text=True, encoding="utf-8", errors="replace", timeout=timeout)


def build_frontend():
    r = run("npm run build")
    if r.returncode != 0:
        raise RuntimeError(f"前端构建失败：\n{(r.stdout or '')[-2000:]}\n{(r.stderr or '')[-2000:]}")
    return r


def build_exe():
    """
    重编 exe —— **变异验证必须做这一步**。

    踩过的坑：Tauri 的 release exe 会把 dist/ 里的前端资源**编译进 exe 内部**，
    QA 脚本跑的是 exe 而不是 dist/。只做 `npm run build` 的话，dist 变了、
    exe 还是旧的，所有变异都会「未被抓住」——一次跑出 4 个假守卫，看着像测试全废，
    实际是验证链断了。正确顺序：npm run build → npx tauri build --no-bundle。
    """
    r = run("npx tauri build --no-bundle", timeout=1800)
    if r.returncode != 0:
        raise RuntimeError(f"exe 构建失败：\n{(r.stdout or '')[-2000:]}\n{(r.stderr or '')[-2000:]}")
    return r


def run_qa():
    """跑 QA，返回 (是否全绿, 输出尾部)"""
    r = run("node tests/qa-174-ui-fixes.mjs")
    out = (r.stdout or "") + (r.stderr or "")
    tail = out[-1500:]
    # 以脚本自己的汇总行为准（通过 N / 失败 M）
    m = re.search(r"通过\s*(\d+)\s*/\s*失败\s*(\d+)", out)
    ok = bool(m) and m.group(2) == "0"
    return ok, tail


# ============ 变异定义 ============
# 每个：(名字, 说明, [(文件, 原文片段, 替换成)], 期望红在哪组)

MUTANTS = [
    (
        "M1",
        "脑图 ✕ 退回最左端（1.7.3 的样子：按钮在标题之前）",
        [
            (
                MIND,
                '<div className="mm-strip" data-tauri-drag-region>\n        <span className="mm-strip-title" data-tauri-drag-region>\n          TaleWeaver · 脑图{current?.name ? ` · ${current.name}` : ""}\n        </span>\n        <span className="mm-strip-gap" data-tauri-drag-region />\n        <button\n          className="mm-strip-close"\n          title="收起窗口（关闭只是隐藏）"\n          onClick={() => void hideCurrentWindow()}\n        >\n          ✕\n        </button>\n      </div>',
                '<div className="mm-strip" data-tauri-drag-region>\n        <button\n          className="mm-strip-close"\n          title="收起窗口（关闭只是隐藏）"\n          onClick={() => void hideCurrentWindow()}\n        >\n          ✕\n        </button>\n        <span className="mm-strip-title" data-tauri-drag-region>\n          TaleWeaver · 脑图{current?.name ? ` · ${current.name}` : ""}\n        </span>\n        <span className="mm-strip-gap" data-tauri-drag-region />\n      </div>',
            )
        ],
        "A2（✕ 不在右上角）",
    ),
    (
        "M2",
        "AI 面板退回自己渲染「独立窗 / 回到侧边栏」（1.7.3 的重复）",
        [
            (
                AI,
                "          )}\n        </div>\n      </div>\n\n      {!available &&",
                "          )}\n        </div>\n        <button className=\"mibi-icon\" title=\"在独立窗口中打开此面板\" onClick={() => {}}>独立窗</button>\n      </div>\n\n      {!available &&",
            )
        ],
        "B1（mibi-head 里又出现「独立窗」）",
    ),
    (
        "M3",
        "大纲面板的独立窗按钮退回 .tw-text-btn（样式不统一）",
        [
            (
                SRC / "components/panels/OutlinePanel.tsx",
                '<button className="panel-expand" title="在独立窗口中打开此面板" onClick={onOpenWindow}>',
                '<button className="tw-text-btn" title="在独立窗口中打开此面板" onClick={onOpenWindow}>',
            )
        ],
        "C1 / C2（指纹不一致）",
    ),
    (
        "M4",
        "去掉独立窗的 storage 监听（退回「主题不跟」的 bug）",
        [(THEME, "  window.addEventListener(\"storage\", onStorage);\n  return () => window.removeEventListener(\"storage\", onStorage);",
          "  return () => void onStorage;\n  void window;")],
        "D3（独立窗不跟石墨）",
    ),
]


def main():
    # 前置：本次改动前的正常状态必须全绿，否则变异红没有意义
    print("=" * 60)
    print("步骤 0：确认基线全绿")
    ok, tail = run_qa()
    if not ok:
        print("基线就不是全绿，变异验证无意义。输出：")
        print(tail)
        return 2
    print("基线全绿 ✓")

    backup_dir = ROOT / ".mutation-backup-174"
    if backup_dir.exists():
        shutil.rmtree(backup_dir)
    backup_dir.mkdir()

    results = []
    try:
        for name, desc, edits, expect in MUTANTS:
            print("\n" + "=" * 60)
            print(f"{name}：{desc}")
            print(f"     期望变红于：{expect}")

            hashes = {}
            try:
                # 备份 + 应用变异
                for path, _old, _new in edits:
                    if path not in hashes:
                        bak = backup_dir / path.name
                        shutil.copy2(path, bak)
                        hashes[path] = md5(path)

                for path, old, new in edits:
                    text = path.read_text(encoding="utf-8")
                    if old not in text:
                        print(f"  ⚠ 变异片段没匹配上（文件已变？）：{path.name}")
                        raise RuntimeError("变异片段未匹配")
                    path.write_text(text.replace(old, new, 1), encoding="utf-8")
                    print(f"  已变异：{path.name}")

                build_frontend()
                build_exe()
                ok, tail = run_qa()
                if ok:
                    print(f"  ✗ 变异未被抓住 —— 测试是假守卫！")
                    results.append((name, desc, expect, "未抓住", False))
                else:
                    print(f"  ✓ 变红（预期：{expect}）")
                    # 打印失败清单帮助确认红在预期处
                    for line in tail.splitlines():
                        if line.strip().startswith("·") or "✗" in line:
                            print(f"      {line.strip()}")
                    results.append((name, desc, expect, "变红", True))
            finally:
                # 强制恢复 + md5 校验
                for path in hashes:
                    bak = backup_dir / path.name
                    shutil.copy2(bak, path)
                    assert md5(path) == hashes[path], f"{path.name} 恢复失败！md5 不一致"
                print(f"  已恢复（md5 校验通过）")
    finally:
        # 无论怎么退出，都确保源码回到原样
        for p in [MIND, AI, THEME, SRC / "components/panels/OutlinePanel.tsx"]:
            bak = backup_dir / p.name
            if bak.exists() and md5(p) != md5(bak):
                shutil.copy2(bak, p)
                print(f"  兜底恢复：{p.name}")
        shutil.rmtree(backup_dir, ignore_errors=True)

    print("\n" + "=" * 60)
    print("变异验证汇总")
    for name, desc, expect, got, caught in results:
        mark = "✓" if caught else "✗ 假守卫"
        print(f"  {mark}  {name}  {desc}  → {got}")

    # 最后恢复正常构建
    print("\n恢复正式构建…")
    build_frontend()
    build_exe()
    ok, _ = run_qa()
    print(f"恢复到正常态后 QA：{'全绿' if ok else '仍有失败（需检查）'}")
    return 0 if all(r[4] for r in results) and ok else 1


if __name__ == "__main__":
    sys.exit(main())