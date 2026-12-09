# -*- coding: utf-8 -*-
"""
§11 第二轮复核 · P4 修订：白名单重建到底丢什么？—— 架构师举的例子对不上他的机制

架构师 §11.3 原文（1490-1507）：
  「真实库的 planning_state 顶层键只有 8 个（列出 8 个，无 characterColumns），
    而 OWNED_KEYS 列了 8 个**含 characterColumns**。
    …如果实现成「按白名单重建整个 planning_state」，或者「用 {...白名单键} 覆盖」：
    - 用户配过自定义角色列（characterColumns 有值）→ 整个键凭空消失」

我实测发现：**这两句话的「白名单」指的不是同一个东西**，所以症状对不上机制。
  · 若白名单 = OWNED_KEYS      → characterColumns **保住**（它就在里面），丢的是 mindmaps + 未知键
  · 若白名单 = 真实库那 8 个键  → characterColumns **丢失**，mindmaps 反而保住

两种写法都「静默丢键」，但**丢的东西不同**。他的结论（禁止白名单重建）成立且比他说得更强，
但「按 OWNED_KEYS 重建会丢 characterColumns」这句是错的 —— 这会造成两个后果：
  1. T03 若照此写断言「重建后 characterColumns 必须还在」，用 OWNED_KEYS 实现会**通过**，
     于是这条断言测不出任何问题（假绿）；
  2. 真正的风险（未知键 / 未来新增键）反而没被写成必测项。
"""
import json
import sqlite3
import os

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


OWNED_KEYS = ["characters", "characterCategories", "characterColumns", "settings",
              "settingCategories", "outline", "inspiration", "typography"]

REAL = (r"C:\Users\1\Documents\TaleWeaver\473944da-6361-44e9-b031-6835dafd32c9"
        r"\database\project.db")
ro = sqlite3.connect(f"file:///{REAL.replace(os.sep, '/')}?mode=ro", uri=True)
real_content = json.loads(ro.execute(
    "SELECT content FROM planning_state WHERE singleton=1").fetchone()[0])
ro.close()
REAL_KEYS = list(real_content.keys())

ORIGINAL = {
    "characters": [{"id": "c1", "name": "林雾"}],
    "characterCategories": [{"id": "cat1", "name": "主角"}],
    "characterColumns": [{"key": "age", "label": "年龄"}, {"key": "goal", "label": "目标"}],
    "settings": [{"id": "s1", "name": "雾都"}],
    "settingCategories": [{"id": "sc1", "name": "地理"}],
    "inspiration": [{"id": "i1", "text": "钟声", "tags": [], "created_at": "x",
                     "anchor": {"document_id": "old-doc-id", "text": "雨声"}}],
    "typography": {"fontFamily": "serif", "fontSize": 18},
    "outline": {
        "chapters": {"old-doc-1": {"summary": "一"}, "old-doc-2": {"summary": "二"}},
        "groups": {"old-grp-1": {"summary": "旧卷纲"}},
        "trees": {"c:old-doc-1": {"nodes": []}, "g:old-grp-1": {"nodes": []},
                  "total": {"nodes": [{"id": "root"}]}},
        "total": "全书总纲文字",
    },
    "mindmaps": [{"id": "m1", "title": "脑图一"}],
    "futureKeyV2": {"something": "下一版才会有的键"},
    "anotherUnknown": 42,
}


def clean_outline(out):
    ol = out.get("outline") or {}
    ol["chapters"] = {}
    ol["groups"] = {}
    ol["trees"] = {k: v for k, v in (ol.get("trees") or {}).items() if k == "total"}
    out["outline"] = ol
    return out


def whitelist(content, keys):
    """白名单重建：只用 keys 拼一个新对象，整份覆盖"""
    out = {k: content[k] for k in keys if k in content}
    return clean_outline(out)


def fixed(content):
    out = json.loads(json.dumps(content))
    return clean_outline(out)


say("=" * 78)
say("P4-0 · 键集对照（真实库 vs OWNED_KEYS）")
say("=" * 78)
say(f"  真实库（{len(REAL_KEYS)} 键）：{sorted(REAL_KEYS)}")
say(f"  OWNED_KEYS（{len(OWNED_KEYS)} 键）：{sorted(OWNED_KEYS)}")
only_real = sorted(set(REAL_KEYS) - set(OWNED_KEYS))
only_owned = sorted(set(OWNED_KEYS) - set(REAL_KEYS))
say(f"  只在真实库：{only_real}")
say(f"  只在 OWNED_KEYS：{only_owned}")
ok("两个 8 键集合不相同（各有 1 个独有）",
   only_real == ["mindmaps"] and only_owned == ["characterColumns"],
   "→ 所以「白名单」指哪个，结论会不同")

say("")
say("=" * 78)
say("P4-1 · 四种写法 × 人造 content（含 characterColumns + 2 个未知键）")
say("=" * 78)
say(f"  人造 content 顶层 {len(ORIGINAL)} 键")

W1 = whitelist(ORIGINAL, OWNED_KEYS)        # 白名单 = OWNED_KEYS
W2 = whitelist(ORIGINAL, REAL_KEYS)         # 白名单 = 真实库当前 8 键
W3 = fixed(ORIGINAL)                        # outline 定点更新（文档要求）
patch = {k: W3[k] for k in OWNED_KEYS if k in W3}
W4 = {**ORIGINAL, **patch}                  # saveMerged

rows = [
    ("W1 白名单=OWNED_KEYS", W1),
    ("W2 白名单=真实库8键", W2),
    ("W3 outline 定点更新", W3),
    ("W4 saveMerged", W4),
]
say("")
say(f"  {'写法':26s} {'丢掉的键':48s} {'characterColumns'}")
say(f"  {'-'*26} {'-'*48} {'-'*17}")
for label, res in rows:
    lost = sorted(k for k in ORIGINAL if k not in res)
    cc = "保住" if "characterColumns" in res else "❌ 丢失"
    say(f"  {label:26s} {str(lost):48s} {cc}")

say("")
ok("W1（OWNED_KEYS 白名单）**保住** characterColumns —— 架构师举的例子对不上这个机制",
   "characterColumns" in W1, "→ 因为它本来就在 OWNED_KEYS 里")
ok("W1 丢的是 mindmaps + 2 个未知键",
   sorted(k for k in ORIGINAL if k not in W1) == ["anotherUnknown", "futureKeyV2", "mindmaps"],
   f"丢：{sorted(k for k in ORIGINAL if k not in W1)}")
ok("W2（真实库 8 键当白名单）才真的丢 characterColumns —— 这才是 mechanism 对得上的读法",
   "characterColumns" not in W2)
ok("W2 丢 characterColumns + 2 未知键，但保住 mindmaps",
   sorted(k for k in ORIGINAL if k not in W2)
   == ["anotherUnknown", "characterColumns", "futureKeyV2"],
   f"丢：{sorted(k for k in ORIGINAL if k not in W2)}")
ok("W3 一个键都不丢", [k for k in ORIGINAL if k not in W3] == [])
ok("W4 一个键都不丢", [k for k in ORIGINAL if k not in W4] == [])

say("")
say("  [N6] 非 outline 键是否有内容差异（不只是丢失）")
for label, res in rows:
    diffs = [k for k in ORIGINAL if k != "outline"
             and (k not in res or res[k] != ORIGINAL[k])]
    say(f"    {label:26s} 差异 = {diffs or '无'}")
ok("W3/W4 非 outline 键零差异",
   not [k for k in ORIGINAL if k != "outline"
        and (k not in W3 or W3[k] != ORIGINAL[k])]
   and not [k for k in ORIGINAL if k != "outline"
            and (k not in W4 or W4[k] != ORIGINAL[k])])

say("")
say("  [#12] outline 子树（W3/W4）")
for label, res in (("W3", W3), ("W4", W4)):
    ol = res["outline"]
    ok(f"{label} chapters/groups 清空、trees 只剩 total、total 保留",
       ol["chapters"] == {} and ol["groups"] == {}
       and sorted(ol["trees"]) == ["total"] and ol["total"] == "全书总纲文字",
       f"chapters={ol['chapters']} groups={ol['groups']} trees={sorted(ol['trees'])} "
       f"total={ol['total']!r}")

say("")
say("=" * 78)
say("P4-2 · 为什么这个差别在真实库上永远发现不了")
say("=" * 78)
R1 = whitelist(real_content, OWNED_KEYS)
R2 = whitelist(real_content, REAL_KEYS)
say(f"  真实库内容跑 W1（OWNED_KEYS 白名单）→ 丢 {sorted(k for k in real_content if k not in R1)}")
say(f"  真实库内容跑 W2（真实库键白名单）→ 丢 {sorted(k for k in real_content if k not in R2)}")
ok("真实库上 W2 一个键都不丢（白名单就是它自己的键集，同义反复）",
   [k for k in real_content if k not in R2] == [],
   "→ 这就是「用真实库验白名单重建」必然通过的原因：白名单是从它身上抄的")
ok("真实库上 W1 只丢 mindmaps（看起来完全合理，因为脑图归脑图窗）",
   sorted(k for k in real_content if k not in R1) == ["mindmaps"])

say("")
say("  >>> 「真实库永远验不出来」的准确含义（比架构师说的更强）：")
say("      · 用真实库的键集做白名单 → 同义反复，必然 0 丢失")
say("      · 用 OWNED_KEYS 做白名单   → 只丢 mindmaps，而 mindmaps 本来就不归它管，")
say("        于是症状被「合理地」解释掉，没人会去查")
say("      · 唯一能暴露问题的方式：往库里塞一个 **OWNED_KEYS 和真实库都没有的键**")
say("        （我塞的 futureKeyV2 / anotherUnknown），而「未来才有的键」是**永远枚举不完**的")
say("")
say("      所以正确的硬约束表述应是：")
say("        ❌ 不要写「按白名单重建会丢 characterColumns」（对不上机制，且用 OWNED_KEYS 实现反而保住）")
say("        ✅ 要写「任何白名单重建都会丢掉不在白名单里的键；白名单永远枚举不完未来键，")
say("           所以只能做 outline 定点更新」—— 这条不依赖任何具体键名，打不翻")

say("")
say("  >>> 对 §11.5 #11 的影响（重要，要告诉工程师）：")
say("      #11 现在是「planning_state 的 8 个键逐字节不变」，T03 若照此写断言，")
say("      用 OWNED_KEYS 白名单实现会**通过** —— 这是假绿。")
say("      必须补一条：**塞一个未知键（如 futureKeyV2），断言它逐字节保留**。")
say("      这条才是「禁止白名单重建」的真正守门人，而且它同时覆盖 characterColumns。")

say("")
say("=" * 78)
say(f"P4 汇总：{len(FAILS)} 条失败")
for f in FAILS:
    say(f"  ❌ {f}")
say("=" * 78)

with open(r"C:\Users\1\AppData\Local\Temp\s11r2\p4_out.txt", "w", encoding="utf-8") as fh:
    fh.write("\n".join(OUT))
print("\n[saved] p4_out.txt")