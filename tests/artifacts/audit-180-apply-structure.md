# §11 `apply_structure` 清理范围独立复核报告

**复核人**：qa-170（独立 QA 严过关）
**被复核对象**：`TaleWeaver-产品文档/1.8.0-架构设计.md` §11（第 1269–1532 行）
**复核时间**：2026-12-10
**复核方式**：全部结论来自实测，不读代码推断

## 铁律遵守声明

| 项 | 实际做法 |
|---|---|
| 真实库 | 仅以 `file:///...?mode=ro` 只读打开 1 次，读完即断 |
| 所有 DELETE / UPDATE | 全部在 `%TEMP%\s11audit\probe-*.db` 副本上，每个场景独立 `shutil.copyfile` 重新取副本 |
| 真实库工作前后指纹 | `sha256 = fdede2ad45e74a65af36174f3e94b1f44e435143a598caa4797cb46d0156d08b`，`size = 159744`，`mtime = 2026-12-09 20:22:27.938 +0800` —— **开工前后完全一致，未被改动** |
| 产品代码 | 未修改任何一行 |
| 复跑脚本 | 本次 16 段取证脚本全部落在 `%TEMP%\s11audit\p1..p16*.py`，输出 `p1..p16_out.txt` |

**被测库**：`C:\Users\1\Documents\TaleWeaver\473944da-6361-44e9-b031-6835dafd32c9\database\project.db`
（15 张表 / 4 章 / 2 卷 / 10 revision / 40 对象 / 57 回执 —— 与架构师描述完全一致）

---

## 零、总结论

架构师 §11 的**大方向正确**：外键约束确实开着、确实无 CASCADE、15 张表定性清单完备、purge 顺序实测可跑通、`foreign_key_check` 干净。这些核心结论我全部复现成功。

但**有 1 处 P0 必须修正**，另有 2 处事实/论证错误会导致工程师判断失误：

| # | 问题 | 级别 | 实证 |
|---|---|---|---|
| 1 | **keep 模式 `sort_order` 会被覆盖 + 卷内顺序丢失** —— `docs = SELECT id FROM documents` 取了全部章（含原有未归属章），且缺 `ORDER BY`。**架构师自己的注释写「照 `store.rs:870-880`」，但那里的 SQL 是 `WHERE group_id = ?1 ORDER BY sort_order, id`，与他的代码不一致** | **P0** | §58：原未归属章 sort 从 0/1 被改成 4/5，序列变 `[2,3,4,5,6,7]`；正确写法得 `[0,1,2,3,4,5]` |
| 2 | **GC 事故形态判断错误** —— 「只查 revisions 会误删 35 个 → 回执重放报 `Error::Corrupt`」**不可达**；外键当场拦下，真实后果是整批失败回滚 | **P1** | §52：逐个 DELETE 35 个，成功 0 / 失败 35，首个即 `IntegrityError`；实际 GC 时刻三表全空，单表与三表结果相同（§53：40 vs 40） |
| 3 | **keep 清章纲的「理由」错误（但行为正确）** —— 架构师说「keep 时章 id 变了所以章纲键悬空」，实测 **id 逐个不变**。但其**行为**（keep 也清 `chapters`/`trees(c:*)`）**符合 D-1 明文**「删卷章结构与章纲」 | **P2** | §29：4 个章 id 前后完全一致。结论对、论证错 |

另有 4 条 P2（措辞/可复现性/未覆盖边界），见 §四。

**我的建议**：P0-1 必须改完再交工程师。P1 的事实错误也必须改，否则工程师会按错误的事故模型做容错。

---

## 一、逐条复核结论（对照 lead 给的 6 项）

| # | lead 要求复核的项 | 我的结论 | 依据段 |
|---|---|---|---|
| 1 | `PRAGMA foreign_keys` 是否为 `1`，来源 `store.rs:575` | ✅ **一致**。实得 `(1,)`。`store.rs:575` 逐字核对：`db.execute_batch("PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;")?;` 在 `fn connect()` 内 | §1 |
| 2 | 6 张外键表是否真的没有 `ON DELETE CASCADE`（他报 `grep -c CASCADE` = 0） | ✅ **结论一致，措辞需精确**。`CASCADE` 全库 0 次；但**有外键的表是 7 张不是 6 张**（`documents` 自身有 2 个外键：`parent_id → documents` 自引用、`group_id → manuscript_groups`）。若「6 张」指「依赖 chapter 的 6 张子表」则准确 | §3、§38 |
| 3 | 8 段删除顺序是否满足外键反向拓扑（副本上按序执行 + `foreign_key_check` 无输出） | ✅ **一致**，purge 全流程实测通过。⚠️ 但**有父子章时会失败**（§18 实证），且**顺序里没有 `ORDER BY`**（§57 实证后果） | §12–15、§18 |
| 4 | 「禁止删 6 张」清单有无遗漏/错禁 | ✅ **清单完备**：15 张 = 删 9 + 禁 6，无遗漏无多余。⚠️ `planning_state` 同时在「禁止删」与「要改 outline」里，标题措辞易误读 | §45 |
| 5 | GC 三表联合是否还有第四张表引用 `object_hash`；「初始可回收 0」是否复现 | ✅ **无第四张表**（穷举 15 张表的列 + 触发器 + 视图）。✅ **「初始可回收 0」精确复现**。⚠️ 但「三表联合必要性」的论证与实际执行时机不匹配（P1） | §6、§7、§51、§53 |
| 6 | `outline` 清 `g:*` / `c:*`、留 `total` —— 与 `planning.ts` 的 `OWNED_KEYS` 口径是否一致 | ✅ **与 PRD D-1 一致**（keep/purge 都清 `chapters`/`groups`/`trees` 的 `g:`/`c:`，留 `total`）。⚠️ 架构师给的**理由**（「keep 时章 id 变了」）实测不成立，但**行为符合 D-1 明文**。⚠️ `OWNED_KEYS` 有 `characterColumns` 而 §11.3 表未列 | §24、§29–31、D-1 |

---

## 二、P0 缺陷详细取证（1 条）

### P0-1 · keep 模式 `sort_order` 覆盖 + 卷内顺序丢失

**架构师 §11.4 ③ / ③a 原文**：

```rust
// ① 取本次要删的章（purge = 全部；keep = 不用删章）
let docs: Vec<String> = tx.prepare("SELECT id FROM documents")?  // ← 无 WHERE、无 ORDER BY
    .query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;

// ③a：正文变未归属，接到现有未归属之后，保持卷内原顺序（照 store.rs:870-880）
let base: i64 = tx.query_row(
    "SELECT coalesce(max(sort_order), -1) + 1 FROM documents WHERE group_id IS NULL", [], |r| r.get(0))?;
for (i, d) in docs.iter().enumerate() {
    tx.execute("UPDATE documents SET group_id = NULL, sort_order = ?2 WHERE id = ?1",
        params![d, base + i as i64])?;
}
```

**两个叠加错误**：

1. `docs` 取的是**全部** `documents`，包括**原本就在未归属区的章**。而注释写「照 `store.rs:870-880`」，但那里的 SQL 是 `WHERE group_id = ?1`（只取该卷内），**不是全部**。
2. 缺 `ORDER BY sort_order, id`。`store.rs:856` 的既有写法是 `ORDER BY sort_order, id`。

**实测（§56–58）** —— 副本上先造 2 个未归属章（sort 0/1）模拟真实用户：

keep 前：

| 章 | sort | 归属 |
|---|---|---|
| 未归属甲 | 0 | 未归属 |
| 未归属乙 | 1 | 未归属 |
| 第一卷-第一章 | 0 | 卷 ff14dad2 |
| 第一卷-第二章 | 1 | 卷 ff14dad2 |
| 第一卷-第三章 | 2 | 卷 ff14dad2 |
| 第二卷-第一章 | 0 | 卷 4916f651 |

**按架构师代码执行后**（`base = 2`、`docs` 取到 6 个）：

```
第一卷-第三章   sort=2
第一卷-第一章   sort=3
未归属甲       sort=4   ← 原 sort 0，被覆盖
未归属乙       sort=5   ← 原 sort 1，被覆盖
第二卷-第一章   sort=6
第一卷-第二章   sort=7
sort 序列 = [2, 3, 4, 5, 6, 7]    ← 期望 [0,1,2,3,4,5]
```

**三个可见后果**：
- 原有未归属章被从 0/1 推到 4/5，**用户左栏顺序变了**
- 释放章与原有未归属章**交错**，不再「接在末尾」
- 卷内顺序丢失：`第一卷-第三章` 排到了 `第一卷-第一章` 前面

**正确写法**（实测通过，§58）：

```rust
let docs: Vec<String> = tx.prepare(
    "SELECT id FROM documents WHERE group_id IS NOT NULL ORDER BY sort_order, id")?  // 加 WHERE + ORDER BY
    .query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
```

结果：`sort 序列 = [0, 1, 2, 3, 4, 5]`，原未归属章位置不动，释放章内部保持原卷内顺序。

**为什么容易漏**：purge 时 `docs` 就是全部章、反正都要删，顺序无影响。**这个缺陷只在 keep 模式暴露**，而架构师 §11.5 第 9 项（`keep` 后 `sort_order` 接在末尾）恰好标的就是 ⬜ 未验证。

> **我必须点明**：§11.5 #9 是架构师自己标 ⬜ 的未验证项，恰好就是缺陷所在。这条不能带着 ⬜ 交出去。

---

## 三、P1 问题：GC 论证与执行时机错配

**架构师 §11.2 原文**：

> | 只查 `revisions` | **35 个** | 其中 **35 个仍被 `operation_receipts` 引用** —— 删除后回执重放找不到内容 → `Error::Corrupt` |

**数字对，因果链不成立。**

### 3.1 外键会当场拦下（§52）

按「只查 revisions」得到的 35 个候选，逐个 `DELETE FROM content_objects`：

```
只查 revisions 的可回收候选 = 35 个
成功 0 个后失败：('c498d47cdaed', 'IntegrityError', 'FOREIGN KEY constraint failed')
成功 0 / 失败 35
```

第 1 个就撞 `IntegrityError`。回滚后 `content_objects` 仍是 40 行、`foreign_key_check` 干净（§52.1）。

**真实后果不是「静默损坏 + 事后 Corrupt」，而是「整个 `apply_structure` 事务回滚 + 用户看到报错」。** 这比架构师描述的**好得多**（数据没丢），但仍是阻断性缺陷。

### 3.2 「漏 autosave 会丢正文」同样不可达

我造了 `autosave` 独有 hash 的库来证伪（本库 `autosave ⊆ revisions`，永远测不出 —— §49 已核）：

```
方式 C（revisions ∪ receipts，漏 autosave）候选 = 1 个，包含独有 hash = True
实际删除：成功 0 / 失败 1，首错 ('ababababab', IntegrityError, 'FOREIGN KEY constraint failed')
```

**无论哪种判定方式，外键都会在真删到被引用对象时当场报错。** 两个灾难后果（误删 35 个 / 丢当前工作稿）都不可达。

### 3.3 三表联合在 GC 时刻与单表结果相同（§53）

关键点：§11.4 的顺序是**先清三张表、后 GC**。清完后：

```
清完结构后：revisions=0  autosave=0  receipts=0
[只查 revisions] 候选 = 40
[三表联合]       候选 = 40     ← 完全相同
```

架构师用**初始状态**的 35 vs 0 论证三表联合的必要性，但本功能执行到 GC 那一刻三张表已经全空。**三表联合本身无害**（照抄 `store.rs:1102-1110` 的既有口径是对的），但给出的反例与本功能执行时机不匹配。

### 3.4 三表联合在什么时候才真必要

只有 `delete_revision` 单章路径（§54 实测）：

```
取一条 revision，其 hash：被 revisions 引用 1 次、被 autosave 1 次、被 receipts 3 次
```

那里其他数据都在，三表联合才是防误删的关键 —— 这正是 `store.rs:1102-1110` 存在的理由。

### 3.5 建议改法

保留三表联合（它无害且与既有范式一致，且**若将来有人调整顺序就会有真实保护**），但把论证改成：

> 三表联合照抄 `store.rs:1102-1110` 既有口径。注意：在本节规定的「先清三表后 GC」顺序下，三表联合与单表查询结果相同（实测均为 40）；它的价值在于防御顺序被改动、以及防御将来新增路径。实测反例：只查 `revisions` 的候选集为 35 个，但这些对象仍被 `operation_receipts` 引用，外键会拒绝删除并导致整批失败（实测 `IntegrityError`），**不会真的删掉 35 个**。

---

## 四、P2 问题（含 1 条「结论对但论证错」）

### P2-0 · keep 清章纲的**理由**错误（行为正确，属 P2 不属 P0）

> **这一条我最初判成了 P0，自查 PRD 后降级。记录在此，因为「结论对但论证错」同样是风险 —— 工程师若按错误理由推导，会把 purge 的处理也做错。**

**架构师 §11.3 原文**：

> `purge` 与 `keep` 在 `planning_state` 上的处理完全一致——因为差异只在"正文留不留"，而 `outline.chapters` 的键在两种模式下都失效了（`keep` 只是把章移到未归属，**章 id 变了**，旧章纲键一样悬空）。

**「章 id 变了」这句是错的。** §11.4 ③a 的 SQL 只有 `SET group_id = NULL, sort_order = ?2`，**没有任何一句 UPDATE 触及 `id`**。

**实测（§29）**：

```
keep 前 id 集合 = 4 个
keep 后 id 集合 = 4 个
id 集合是否完全相同 = True
```

4 个 documentId 前后逐字符一致。

**实测（§30）**：

```
outline.chapters 的键 = ['982b302e…', 'a266a393…', 'b3eb5cb8…']
存活章 id            = ['310a80a5…', '982b302e…', 'a266a393…', 'b3eb5cb8…']
悬空的章纲键 = []          ← 一个都不悬空（前提：keep 不动 id）
```

**但行为是对的。** PRD `1.8.0-脑图导入与转化.md:316` D-1 明文：

> | 只清结构，正文变「未归属章节」 | **删卷章结构与章纲**；已写正文**不删**，转为未归属章节落到左栏底部，可重新拖入新卷 |

「清空重建」这个动作的语义就是**把大纲清空、换成新的** —— 章纲属于「大纲」，用户既然选择重建，章纲就是该被替换的内容；保留的只有正文。所以 `keep` 清 `chapters`/`trees(c:*)` **符合 D-1**。

**问题在于理由错了会导致什么**：

1. 架构师用「id 变了」论证「键失效」，工程师若照此实现，**以后任何涉及 id 的改动都会推翻这个论证**（例如将来加入「保留章 id 的重建」），逻辑链会崩。
2. 更实际的风险：如果工程师认为「keep 清章纲是因为 id 变了」，那他就可能推论「purge 时也是同样原因」—— 而 purge 时 id 确实失效（章被删了），两条路径的**正确理由不同**，混在一起容易写错。

**建议改法**：把理由改成

> `keep` 与 `purge` 在 `planning_state` 上处理一致，依据是 **PRD D-1 明文「删卷章结构与章纲」** —— 清空重建的语义是替换大纲，章纲随结构一起清空，与章 id 是否变化无关。注意 keep 模式下章 id **不变**（只改 `group_id`/`sort_order`），所以这不是「键悬空」问题，而是**明确的业务语义**。

**我自己也踩过这个坑**：我最初按「id 变了」去验，发现 id 没变就判成了 P0，写进报告后回头查 D-1 原文才发现行为是对的。**这说明这个错误理由确实会误导读者** —— 我作为独立复核者都被它带偏了一次。

---

### P2-1 · `documents.parent_id` 自引用未覆盖

架构师 §11.0「事实 2」说「全部 6 张外键表都没有 `ON DELETE CASCADE`」，但 `documents` 自身有 `parent_id → documents` 自引用（§38 由 `PRAGMA foreign_key_list` 结构化取出，非字符串搜索）。

**实测（§18）**：造 3 层父子章后按他的顺序跑，**必然失败**：

```
SELECT 得到顺序 = ['11111111', '22222222', '310a80a5', ...]
❌ 失败：IntegrityError: FOREIGN KEY constraint failed
```

逐行 `DELETE FROM documents WHERE id = ?` 时，第 1 步删掉的可能是别人的父章 → 语句结束时仍有悬挂引用 → 报错。

**为什么 `revisions` 的 4 层 `parent_id` 链没炸、`documents` 炸了**（§19）：`revisions` 是**一条语句删整章**（`DELETE FROM revisions WHERE document_id = ?`），语句结束时整条链已无悬挂；`documents` 是**逐行删**，中间状态有悬挂。实测把 `documents` 也改成一条语句删全部 → 成功。

**三种修法实测均通过（§20）**：

| 修法 | 结果 | 备注 |
|---|---|---|
| A 递归 CTE 按 depth 反序逐行删 | ✅ `documents 6→0`，`fk_check` 无 | 需保证 CTE 不漏行（有环/孤儿会漏，需断言） |
| B 先 `UPDATE documents SET parent_id = NULL` 再逐行删 | ✅ 通过 | **只能用于 purge**；keep 用会静默抹平章节层级（§21 实测：2 条父子关系 → 0 条） |
| C 每表一条 `DELETE` 整表删 | ✅ 通过 | **最简、最贴合 §11.4 已写的 SQL** |

**推荐 C**：§11.4 的 7 条 DELETE 本来就可以去掉循环改成整表删（purge 时反正全删）。既避开自引用，也省 200 次循环（§41：1400 条语句 → 7 条）。

**当前可达性**：我扫了本机 24 个作品库共 80 行 `documents`，**`parent_id` 全部为 NULL**；且产品代码里 `INSERT INTO documents` 全部写 `NULL`（`store.rs:623`、`store.rs:785`），无任何 `UPDATE documents SET parent_id`。所以**当前不可达**，但表结构允许、语义上支持（`kind` 含 `scene`/`cut`/`episode`，剧本类型天然多层）。定为 P2 但**必须写进 T03 必测项**（造数据验）。

### P2-2 · §11.5 复跑脚本在 Windows 上跑不了

架构师给的复跑脚本用 `/tmp/probe.db`：

```bash
cp "<作品>/database/project.db" /tmp/probe.db
python -c "... sqlite3.connect('/tmp/probe.db') ..."
```

**实测（§44）**：Git Bash 的 `/tmp` 映射到 `C:\Users\1\AppData\Local\Temp`（`cygpath -w /tmp` 确认），但 Windows Python 把 `/tmp` 解析成 **`C:\tmp`**（`os.path.abspath('/tmp')` → `c:\tmp`）。两步不在同一目录：

```
cp package.json /tmp/probe_marker.json     → 文件在 C:\Users\1\AppData\Local\Temp
Python os.path.exists('/tmp/probe_marker.json') → False（它找 c:\tmp）
```

（本机 `C:\tmp` 恰好存在，所以 `connect()` 不报错，但读的是空目录 —— 比报错更隐蔽。）

建议改成 Windows 真实路径或用 `tempfile.gettempdir()`。

### P2-3 · `§11.4` 的「删文件时机」描述与既有代码不符

架构师写：

> 照 `store.rs:1115-1119` 的做法：先把字节读住，commit 成功后再删文件

实际 `store.rs:1112-1114`（逐行核对）：

```rust
let path = self.root.join("history/objects").join(format!("{object_hash}.json"));
let _ = fs::remove_file(&path);       // ← 在事务【内】删文件
recycled = Some(bytes);
// 1117: if let Err(commit_error) = tx.commit() { ... publish(复原) ... }
```

既有做法是**事务内删文件 + commit 失败靠预读字节复原**，不是「commit 后再删」。两种都能保证一致性，但描述与代码不符会让工程师偏离既有范式。

### P2-4 · `characterColumns` 未列入 §11.3

`planning.ts:12-21` 的 `OWNED_KEYS` 有 8 个键，含 `characterColumns`；架构师 §11.3 表只列了 7 个顶层键，**漏了 `characterColumns`**（§24 实测）。

本库恰好没有这个键（用户没自定义过角色列），所以测不出来。但 `CharactersPanel.tsx:53,164,672` 确实读写它。

若 `apply_structure` 采用「白名单重建 planning_state」而非「只改 outline 子树」，会丢掉用户自定义的角色列。**架构师给的「只改 outline」方向是对的，但这个漏项说明白名单思路有风险** —— 建议明确写「禁止白名单重建，只允许 `outline` 子树定点更新」。

### P2-5 · `planning_state` 写入语义未定义

`store.rs:1623-1633` 的 `write_state` 是**整份序列化 + 乐观锁**：

```rust
let encoded = serde_json::to_string(content)?;          // 整份
db.execute("UPDATE planning_state SET generation = generation + 1, content = ?2
    WHERE singleton = 1 AND generation = ?1", ...)?;    // 乐观锁，不匹配 Stale
```

架构师 §11.3 只写了「动哪些键」，**没写「怎么在不冲掉同期面板窗/写作区改动的前提下写回」**（§42）。风险：
- 若 `apply_structure` 拿内存里的旧 planning 整份覆盖 → 抹掉同期改动
- `planning_state` 的写应在 `apply_structure` 事务内还是外，文档未定
- `Stale` 要重试还是报错，文档未定

---

## 五、已复现确认无误的结论（逐条给实测值）

### 5.1 `PRAGMA foreign_keys = 1`（§1）

```
store.rs:575  db.execute_batch("PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;")?;
副本实测 PRAGMA foreign_keys = (1,)
副本实测 PRAGMA synchronous   = (2,)  (= FULL)
```
✅ 一致。

### 5.2 无 `ON DELETE CASCADE`（§3、§38）

```
全库 SQL 文本中 CASCADE 出现次数 = 0
PRAGMA foreign_key_list 结构化展开：所有 on_delete = 'NO ACTION'（24 个外键，全部）
```

✅ `CASCADE` = 0 成立。**但措辞精确化**：

| 口径 | 实际值 |
|---|---|
| 有 FOREIGN KEY 约束的表 | **7 张**：`autosave_state` / `branch_heads` / `documents` / `history_baselines` / `manuscript_counts` / `operation_receipts` / `revisions` |
| 引用 `documents` 的子表（不含自引用） | 6 张 |
| 引用 `content_objects` 的表 | 3 张（`autosave_state` / `operation_receipts` / `revisions`） |

### 5.3 4 种偷懒顺序全部报错（§16）

```
L1 直接 DELETE FROM manuscript_groups      → IntegrityError: FOREIGN KEY constraint failed
L2 直接 DELETE FROM documents              → IntegrityError
L3 只 DELETE FROM revisions                → IntegrityError
L4 只 DELETE FROM content_objects          → IntegrityError
汇总：4/4 全部报错 ✅ 与架构师一致
```

### 5.4 purge 完整顺序通过（§12–15）

```
purge 前：receipts=57 heads=4 revisions=10 baselines=4 counts=4 autosave=4 docs=4 groups=2 obj=40
4 章 × 7 步全过 → DELETE groups → GC 候选 40 → COMMIT 成功
purge 后：全部 0，branches=1 project_info=1 migration_history=7 planning_state=1 edit_time=1 writing_days=1
PRAGMA foreign_key_check = （无输出）✅
PRAGMA integrity_check   = ok
```

§11.5 的 #3/#4/#5/#6 全部复现：✅

### 5.5 keep 模式数量全等（§17）

```
documents 4→4 ✅   revisions 10→10 ✅   content_objects 40→40 ✅   manuscript_groups 2→0 ✅
keep 后 foreign_key_check = （无输出）✅
```
✅ §11.5 #8/#10 复现（本库无原有未归属章，所以 sort 冲突测不出 —— 见 P0-1）。

### 5.6 「三表联合初始可回收 = 0」精确复现（§7、§26）

```
content_objects 总数 = 40
[只查 revisions]              可回收 = 35   （架构师报 35 ✅）
[revisions ∪ autosave_state]  可回收 = 35
[三表联合]                    可回收 = 0    （架构师报 0 ✅）
```

35 个全部被 `operation_receipts` 引用（逐个核实，0 例外）✅

`revisions` 用到的不同 hash = 5；`autosave_state` = 4；`operation_receipts` = **40（全覆盖）**

「一个 hash 被 6 条 revision 共用」精确复现（§7.4）：
```
ae3334deaf5f…  被 6 条 revision 引用
其余 4 个各被 1 条引用
```

`autosave ⊆ revisions` 成立（§49），所以本库「漏 autosave」确实 0 数字差异 —— 架构师说「别的库不一定重叠」是正确提醒，但本库无法证伪，我改用造数据验证（§50）。

### 5.7 无第四张表引用 `object_hash`（§51）

穷举 15 张表的全部列：

| 表 | 含 hash 列 |
|---|---|
| `autosave_state` | `object_hash` |
| `content_objects` | `hash`（自身） |
| `operation_receipts` | `object_hash` |
| `revisions` | `object_hash` |
| 其余 11 张 | 无 |

触发器 0 个、视图 0 个、`sqlite_master` 中无其他对象含 `object_hash`。

补充排查（§6）：
- `planning_state.content` 是 JSON，`re.findall(r'\b[0-9a-f]{64}\b')` → **0 次命中**，不引用对象哈希
- DB 之外（作品根只有 `database/project.db` + `project.json`）扫 64 位 hex → `project.json` **0 命中**

✅ 三表联合的覆盖范围**完整，无第四张表**。

### 5.8 磁盘一致性（§25、§27）

```
history/objects 目录：40 个 .json，无其他文件
表内 hash 40 个、磁盘 hash 40 个
只在磁盘、表里没有（表外孤儿）= 0
只在表里、磁盘没有（缺文件）= 0
40 个文件逐个校验：文件名即内容哈希，全部对得上
```
✅ 库是干净的 —— 说明「初始可回收 0」不仅在表层面成立，磁盘层面也成立。

### 5.9 15 张表清单完备（§45）

```
库中表数 = 15
删 9 张 + 禁 6 张 = 并集 15 张
漏掉的表 = 无 ✅
清单里有但库中没有 = 无 ✅
```

⚠️ 措辞建议：`planning_state` 同时在「禁止删」与「要改 outline」里，标题「禁止删 6 张」容易被读成「完全不碰」。建议改为「禁止 **DELETE 表行** 的 6 张（`planning_state` 允许 UPDATE `content` 的 `outline` 子树）」。

### 5.10 `delete_group` 不做 GC（§46）

```
delete_group 函数体 = store.rs:850-877（28 行）
函数体内出现 content_objects = False
函数体内出现 delete_revision / GC = False
```
✅ 架构师 §11.2 结论正确：复用 `delete_group` 会留孤儿对象，必须在 `apply_structure` 里显式补 GC。

### 5.11 200 章性能（§41）

造 200 章 / 600 revision / 600 回执 / 50 卷：

```
purge 耗时   = 129 ms
rebuild 200 章 = 16 ms
合计         = 145 ms      §11.5 #15 要求 < 2000ms  ✅ 达标（约 14 倍余量）
foreign_key_check = （无输出）✅
```

⚠️ 架构师 §11.4 用的是「逐章 200 次 × 7 条 DELETE = 1400 条语句」。若照 P2-1 建议改成整表删，可进一步降到 7 条语句。

### 5.12 `outline.total` 保留（§36）

本库 `total` 是空串（测不出保留效果），我造了 `'<p>全书总纲：起承转合</p>'` 后按 purge 口径清理：

```
清理后 total = '<p>全书总纲：起承转合</p>'  ✅ 保留
清理后 outline 键 = ['chapters', 'groups', 'total', 'trees']
```
✅ 一致。

### 5.13 `trees` 只有 `g:*` / `c:*` 两种前缀（§24.2）

```
前缀分布 = {'c:*': 1}
全部键 = ['c:982b302e-857b-4055-a0d3-401a6a7fe79a']
✅ 只有 g:/c: 两种前缀
```

补充：`types.ts:227` 注释明确 `key = total / g:<groupId> / c:<documentId>`，与实测一致。

### 5.14 `outline.groups` / `chapters` 的键语义（§24.3）

- `groups` 键 = `4916f651…`（真实存在的 groupId）✅
- `chapters` 键 = 3 个 documentId，**少于**真实 4 个章 —— 有 1 章没写章纲，属正常（用户没写）

**架构师说「键就是 groupId / documentId」准确 ✅**（我最初把「键数少于行数」当成「不对应」，复核后确认是子集关系，正确）。

### 5.15 复合外键的 NULL 逃逸（§33，补充发现）

`operation_receipts` 的 `(branch_id, document_id, revision_id) → revisions` 复合外键：

```
revision_id IS NULL = 51 条（save_working_state）
revision_id NOT NULL = 6 条（create_revision）
```

SQLite 对**部分列为 NULL** 的复合外键不做检查 → 那 51 条实际不受该外键约束。架构师 §11.1 第 1 行说「`operation_receipts` 挡住 `revisions` 删除」只对 6 条成立。

**不影响结论**（先删 receipts 仍是安全的保守做法），但说明「挡住」这个描述不精确。

### 5.16 `purge` 后旧 `operation_id` 重放语义（§37）

```
取一条回执 d1772e55… → purge 后该 operation_id 的回执 = 0 条
→ 重放走「回执不存在」分支
```

⚠️ 这是**幂等性语义变更点**，T03 应显式验：purge 后旧 `operation_id` 重放应返回 `Missing`（可接受），而不是误重放。

---

## 六、给 T03 的补充必测项（建议加进去）

| # | 测试 | 期望 | 依据 |
|---|---|---|---|
| N1 | **keep 模式：原有未归属章的 `sort_order` 不被改动** —— 造 2 个未归属章 + 2 卷 4 章，keep 后原未归属章仍为 0/1 | 序列 `[0,1,2,3,4,5]` | **P0-1**，§58 |
| N2 | **keep 模式：卷内章节顺序不乱** —— 把卷内 sort 设为 100/99/98/97 再 keep | 释放后仍是 100→99→98→97 的相对顺序 | **P0-1**「缺 ORDER BY」，§59 |
| N3 | **keep 模式：`outline.chapters` / `trees(c:*)` 全部清空**（这是 D-1 要求的行为） | chapters/groups/trees 的 `g:`/`c:` 全空，`total` 保留 | **D-1 明文**，§31 |
| N4 | **keep 模式：`characters`/`settings`/`mindmaps`/`inspiration`/`typography` 逐字节不变** | 7 键 sha256 与基线一致 | D-1 约束，§47 |
| N5 | **造 2 层父子章（`parent_id` 非空）后跑 purge** | 成功，`fk_check` 干净 | P2-1，§18 |
| N6 | **purge 后 `history/objects/` 无残留 `.json`** —— 本库可量化：40 个文件 / 97,898 B 必须全删 | 目录空 | §43 |
| N7 | **`planning_state` 写入不冲掉同期改动** —— 先改 `characters` 再跑 apply_structure | `characters` 逐字节不变 | P2-5，§42 |
| N8 | **`characterColumns` 不丢** —— 造自定义角色列后跑 apply_structure | 仍在 | P2-4，§24 |
| N9 | **purge 后旧 `operation_id` 重放** | 返回 `Missing`，不误重放 | §37 |
| N10 | **200 章 purge+rebuild 耗时** | < 2000ms（我实测 145ms，14 倍余量） | §41 |

N10 的基线（本库实测，可直接用）：

```
characters            3b447e11aba3e4d3810eeae6e61a8ad15b02c88809d78f93f8b16295dad1f125
characterCategories   6fc52edab693a972bf7101681f81e526ad4e478457f7bb15c9321be59e534b6c
settings              823f411c09a13299b29b618f557e1753499af071deda4b80bbfb45cf9e8105f4
settingCategories     4649d3ad0855c2cd6552d32c297ae937cc19001e424f3054506027a419f02733
mindmaps              eaa07488b5758f8b7f4c1b8d29643971fc802787db258b967e02e1cd42d0cbe9
inspiration           52a8fa97f7f648d18fa902b85afc2cb9aca98d86d4e30ec031f4dfd039c870e8
typography            46a0420cdf40e54df4adf0e4bdc9b231aebb01275e9811fe35b258381a08f180
```

---

## 七、内存与磁盘边界（架构师未覆盖，供参考）

§11.4 注释建议「先把字节读住，commit 成功后再删文件」。本库 40 个对象共 **97,898 B（97.6 KB）**，最小 127 B / 中位 3,261 B / 最大 3,934 B，无压力。

但 200 章规模下（每章 ~30 个版本对象、同尺寸）：

```
预估 = 14.3 MB 全部读进内存
```

若单对象上百 KB（长章节），可能到 GB 级。**建议**：GC 时不必预读全部字节，采用「commit 后再删文件」即可（表行已删、文件删失败只留无害孤儿 —— 这个语义 `store.rs:1113` 注释已明确）。这样内存开销从 O(总对象体积) 降到 O(1)。

---

## 八、复跑方法

16 段脚本全部在 `C:\Users\1\AppData\Local\Temp\s11audit\`：

| 脚本 | 覆盖段 | 输出 |
|---|---|---|
| `p1_baseline.py` | 只读打开真实库 / DDL / 行数 / 外键结构化 | `p1_out.txt` |
| `p2_refs.py` | 引用矩阵 / GC 三表复现 / 35 个逐个核引用 | `p2_out.txt` |
| `p3_topo.py` | 自引用拓扑 / receipts 分布 / 4 张子表分布 | `p3_out.txt` |
| `p4_purge.py` | 8 段 purge 顺序实测 + `fk_check` | `p4_out.txt` |
| `p5_keep_lazy.py` | 4 种偷懒 / keep 全等 / **父子章失败** | `p5_out.txt` |
| `p6_selfref.py` | 自引用根因 / 3 种修法 / 修法 B 隐患 | `p6_out.txt` |
| `p7_keys.py` | **缺 ORDER BY 顺序丢失** / outline 口径 / OWNED_KEYS | `p7_out.txt` |
| `p8_disk.py` | 磁盘 vs 表一致性 / 40 个文件逐校验 | `p8_out.txt` |
| `p9_keep_id.py` | **keep 章 id 不变** / 章纲被误清 | `p9_out.txt` |
| `p10_final.py` | 复合外键 NULL 逃逸 / branches 可删 / total 保留 | `p10_out.txt` |
| `p11_perf.py` | 对象体积 / 删文件时机 / **200 章耗时** | `p11_out.txt` |
| `p12_wrap.py` | 孤儿文件 / 复跑脚本可执行性 / 15 表完备 / sha 基线 | `p12_out.txt` |
| `p13_falsify.py` | autosave 子集核实 / **造数据证伪** / 穷举第四表 | `p13_out.txt` |
| `p14_fkguard.py` | **外键拦住误删** / GC 时刻三表无差别 | `p14_out.txt` |
| （内联一行脚本） | 方式 C 也被外键拦 | `p15_out.txt` |
| `p16_keepbug.py` | **keep sort_order 覆盖缺陷实证** | `p16_out.txt` |

复跑方式：
```bash
cp "<作品>/database/project.db" "$TEMP/s11audit/probe-orig.db"
cd "$TEMP/s11audit" && python p1_baseline.py   # 依次 p1..p16
```

---

## 九、一句话结论

§11 的骨架（外键事实、表级定性、purge 顺序、GC 三表覆盖、15 表清单）我全部复现通过，可以放心用。

**必须改的只有 1 条 P0**：

> **keep 模式的 `docs` 取法**要加 `WHERE group_id IS NOT NULL ORDER BY sort_order, id`，否则覆盖用户原有未归属章的 `sort_order` 并打乱卷内顺序。架构师自己的注释写「照 `store.rs:870-880`」，但那里的 SQL 正是 `WHERE group_id = ?1 ORDER BY sort_order, id` —— **注释对、代码错**，最容易糊过去。

**另外 2 条必须改的表述错误**（不改会让工程师做错方向）：

- §11.2「误删 35 个 → `Error::Corrupt`」→ 应为「外键会拦住 → 整批失败回滚」。实测逐个删 35 个：成功 0 / 失败 35。
- §11.3「keep 时章 id 变了所以章纲键悬空」→ 实测 id **逐个不变**。行为（清章纲）符合 D-1 明文，但**理由错**。这条把我自己都带偏过一次。

**关于我的 P0-2 自我推翻**：我最初把「keep 清章纲」判成 P0（丢用户内容），写完回头查 PRD D-1 原文 —— `1.8.0-脑图导入与转化.md:316` 明写「只清结构…**删卷章结构与章纲**；已写正文不删」。行为是 PRD 要的，我判错了。已降级为 P2（仅理由错误），并在 §四 P2-0 完整记录这次自我纠错。

**给 T03 的最短路径**：改 1 条 P0 + 2 条表述，§六 的 N1–N10 直接抄进验收表就能开工。
---
---

# 第二轮复核 · 架构师 2047 行改版

- **复核时间**：2026-12-10（第二轮）
- **被复核版本**：`1.8.0-架构设计.md` **2047 行**（架构师消息里说 1848 行，实际已再改）
- **触发**：架构师重写 §11，自证伪 3 个结论，并点名要我实测两件事（GC 第四张表、21 条新增必测）
- **铁律**：真实库全程 `mode=ro`；一切 `DELETE` 在 `%TEMP%\s11r2\*.db` 副本上；产品代码零改动

## 十、第二轮总结论

**架构师这版质量明显高于上一版。** 他自报的 4 个 bug、3 个新增结构事实、4 组验证数据，我**独立复现全部通过**，没有一条对不上。

但也发现 **3 条新问题**，其中 2 条是**论证错误**（结论对、理由错），1 条是**必测项会假绿**：

| # | 问题 | 级别 | 性质 |
|---|---|---|---|
| R1 | **§11.5 #24「purge 语句数 = 7 条」字面错**。完整 purge 的 DELETE = 7（结构表）+ 1（卷）+ N（每个孤儿对象一条）。200 对象时实测 **208 条**。T03 若照字面断言 `== 7` 会误报失败 | **P1** | 必测项写错，会误伤 |
| R2 | **§11.3「按白名单重建会丢 `characterColumns`」对不上机制**。`characterColumns` **就在 `OWNED_KEYS` 里**，按它重建反而保住。真正丢的是 `mindmaps` + **未知键** | **P2** | 论证错（结论仍成立） |
| R3 | **§11.5 #11 是假绿**。断言「8 个顶层键逐字节不变」，用 `OWNED_KEYS` 白名单实现**会通过** —— 因为那 8 个键都恰好在白名单里。必须补「塞一个未知键，断言它保留」 | **P1** | 必测项有洞，测不出真问题 |

**另有 2 条措辞必须改**（不改会让人找错方向）：

| # | 文档现在写的 | 实测 |
|---|---|---|
| W1 | 前言「真实库：4 章 / 2 卷 / 单分支 / **`parent_id` 恒 NULL**」 | `documents.parent_id` 恒 NULL ✅；**`revisions.parent_id` 有 6 条非 NULL、最长 6 代链** ❌ |
| W2 | §11.0 事实 3 只写 `revisions.parent_id` 自引用 | `revisions` 还有**第二条入边** `operation_receipts.revision_id → revisions`（实测：只清 `branch_heads` 再删 `revisions` **仍失败**） |

**我自己的错也记两条**（下面 §十六）：

| # | 我的错 | 怎么发现的 |
|---|---|---|
| M1 | 上一轮给的 P0 修法 `WHERE ... ORDER BY sort_order, id` **会倒退**（卷内交错）。lead 和架构师都实测反驳了我 | 我重跑三种写法复现：C 出 `B-1,A-1,B-2,A-2` 交错 |
| M2 | 我推演「真实库 revision 不成链，所以逐条删今天跑得通」——**推演错了**，真实库就有 6 代链 | 我自己的脚本 `❌` 打断了我，我回查真实库才看到 |

---

## 十一、架构师点名的 6 项 + 新增 3 条结构事实（逐条实测）

### 11.1 ⑤ GC：会不会有第四张表引用 `object_hash` —— **没有，但他该换一种验法**

他说：「我 grep `001_project.sql` 只有 3 处 `REFERENCES content_objects(hash)`，**这是读代码得出的，没实测**。你如果能实测出第四张，这条就翻。」

我不用 grep，用 **SQLite 自己的元数据**（`PRAGMA foreign_key_list`，由 SQLite 解析外键后告诉我），再叠三层：

| 检测层 | 方法 | 结果 |
|---|---|---|
| 外键穷举 | 逐表 `PRAGMA foreign_key_list` | **24 条外键，其中 3 条指向 `content_objects`** ✅ 与 grep 一致 |
| 表总数 | `sqlite_master` | **15 张** ✅ 与 §11.1 一致 |
| 列名穷举 | 任何表里含 `hash/object/content` 的列 | 5 列，**无第 4 个「有列无外键」的软引用** |
| 触发器 | `sqlite_master where type='trigger'` | **0 个** → 不存在「触发器暗中维护第 4 个引用点」 |
| 视图 | `type='view'` | **0 个** |
| JSON 软引用 | 真实库 `planning_state.content` 扫 64-hex | **0 个** |

```sql
-- 实测输出（PRAGMA foreign_key_list，非 grep）
autosave_state.object_hash      -> content_objects.hash   ★
operation_receipts.object_hash  -> content_objects.hash   ★
revisions.object_hash           -> content_objects.hash   ★
外键总数 = 24，指向 content_objects = 3
```

**顺带纠正一个数字**：文档反复说「6 张外键表」，实测**有外键的表是 7 张**（`autosave_state` / `branch_heads` / `documents` / `history_baselines` / `manuscript_counts` / `operation_receipts` / `revisions`）。「6」若指「依赖 chapter 的 6 张从表」则成立，字面不对。`grep -c CASCADE = 0` 成立（24 条全 `NO ACTION`）—— 但这条**证明不了**「顺序按那 6 张反向拓扑就够」，正如他自己说的。

> **建议给架构师**：不要用 `grep REFERENCES` 验这类问题。用 `PRAGMA foreign_key_list` 穷举 —— 它连**隐式外键**和**触发器**之外的所有引用都能列全，而且不依赖 DDL 的书写格式。这条建议比「我验过了没问题」更有用：下次有人加表，这个脚本能自动发现第四张。

### 11.2 新增结构事实 1：`revisions.parent_id` 自引用 —— **成立，而且比他说得更强**

他说的：逐条按 id 删、父先于子 → `FOREIGN KEY constraint failed`，必须 `WHERE document_id = ?1` 整批删。

**我全部复现，并且补上他漏的一半：**

| 场景 | 实测 |
|---|---|
| 成链 r1←r2←r3，删父 r1 | ❌ `FOREIGN KEY constraint failed` ✅ 与他说的一致 |
| 删叶子 r3 | ✅ 成功（顺序对就能逐条删） |
| **无链（`parent_id` 全 NULL），逐条按 id 删 3 条** | ✅ 完全成功 → **「自引用」只在「成链」时才咬人，不是普遍约束** |
| 拓扑序（叶子优先）逐条删 | ✅ 成功 |

**关键补正：他说「这条顺带解释了 delete_group 为什么用 document_id 筛」，我要给他一个更硬的证据 —— 真实库就有链。**

我一开始推演「真实库 revision 不成链，所以逐条删跑得通」，**被打脸了**：

```
真实库 revisions 10 条，parent_id 非 NULL 的 6 条
  第一卷-第二章   6 条  最长链 6 代   ← 5 代链，不是「未来才有的形态」
  第一卷-第一章   2 条  最长链 2 代
```

在**真实库副本**上按 `created_at` 升序逐条删「第一卷-第二章」的 6 条 revision：

```
❌ FOREIGN KEY constraint failed
```

**所以他的因果解释成立，且适用范围比他以为的更广** —— 不是「未来成链才炸」，是「今天在真实库上就会炸」。这个数字我建议直接写进 §11.0 事实 3，比任何推演都有说服力。

### 11.3 新增结构事实 2：`documents.parent_id` 自引用 —— **成立，整表删确实与深度无关**

他说：「整表单条 DELETE 由 SQLite 内部一次处理完，与层级深度无关（实测 3 层 + 24 条成链）。这就是不必写 `UPDATE documents SET parent_id = NULL` 的原因。」

我加测了他没测的两种形态：

| 场景 | 实测 |
|---|---|
| 3 层父子 → 整表 `DELETE` | ✅ 成功 |
| **10 层** → 整表 `DELETE` | ✅ 成功 |
| **50 层** → 整表 `DELETE` | ✅ 成功 |
| **环状 A→B→A**（外键能写进去，业务上不该有）→ 整表删 | ✅ **成功** |
| 对照：环状时逐条删（任一条先删） | ❌ 失败 → **逐条删无解，整表删有解** |
| 对照：父→子→孙顺序逐条删 | ❌ 失败 ✅ 与他说的一致 |
| 对照：孙→子→父顺序逐条删 | ✅ 成功 |

**环状这条是新增证据**：整表删不仅「与深度无关」，还**是唯一能处理环的写法**。这个理由比「与深度无关」更强 —— 深度可以靠排序解决（拓扑序），环不行。

### 11.4 新增结构事实 3：`branch_id = ?1` 不能照抄 —— **成立，但他对 `delete_group` 的评价要打折扣**

双分支实测（b1/b2，同一 document 各一条 revision + head + count）：

| 写法 | 结果 |
|---|---|
| 照 `delete_group`：每张表 `WHERE branch_id='b1'` | ❌ `FOREIGN KEY constraint failed` ✅ 与他说的一致 |
| `apply_structure`：`WHERE document_id=?`（不带 branch） | ✅ 成功 |
| 双分支 purge 后 | `revisions` 清零、`branches` 仍 2 条、`fk_check` 干净 |

**但他说「`delete_group` 带 `branch_id` 是对的」这句要打折扣。** 我追查了 `store.rs:866-877` 的完整实现：

```rust
// delete_group，delete_documents = true 分支
tx.execute("DELETE FROM operation_receipts WHERE branch_id = ?1 AND document_id = ?2", …)?;
tx.execute("DELETE FROM branch_heads    WHERE branch_id = ?1 AND document_id = ?2", …)?;
tx.execute("DELETE FROM revisions       WHERE branch_id = ?1 AND document_id = ?2", …)?;
tx.execute("DELETE FROM history_baselines WHERE branch_id = ?1 AND document_id = ?2", …)?;
tx.execute("DELETE FROM manuscript_counts WHERE branch_id = ?1 AND document_id = ?2", …)?;
tx.execute("DELETE FROM autosave_state  WHERE branch_id = ?1 AND document_id = ?2", …)?;
tx.execute("DELETE FROM documents       WHERE id = ?1", [document])?;   // ← 这一条不带 branch
```

**`documents` 那一句是不带 branch 的**（`documents` 没有 branch 列，物理上就做不到）。所以：

- 删「哪个分支的 revision」带 `branch_id` —— 对；
- 删「整章」时，`documents` 只删一份，别的分支的 revision 立刻成孤儿 —— **`delete_group` 自己就有这个隐患**。

能活到今天，是因为真实库**只有 1 个分支**：

```
真实库 branches = 1 条：[(uuid, 'main', 1)]
```

**这是既有代码的潜伏 bug，不是本次引入的。** 但 T03 若照抄，就会把它变成现实。建议 §11.0 事实 3 改成：

> `delete_group` 带 `branch_id` 对「删分支维度的子表」是对的，**但它删到 `documents` 时不带 branch，在多分支库上会留孤儿**。真实库只有 1 个分支，所以这个隐患从未暴露。`apply_structure` 删整章，必须**所有 7 条都不带 branch**。

### 11.5 原 6 项复核（第二轮状态）

| # | 项 | 第一轮 | 第二轮 |
|---|---|---|---|
| ① | `PRAGMA foreign_keys = 1` | ✅ | ✅ 仍成立（`store.rs:575` 逐字核对） |
| ② | 6 张表无 CASCADE | ✅ 但不够 | ✅ **仍不够**，而且「6 张」字面错（7 张）。真正约束是 **24 条外键 + 2 条自引用 + 2 条 revisions 入边** |
| ③ | 8 段顺序反向拓扑 | ✅ 但有父子章会失败 | ✅ 拓扑对；**筛条件我实测了三种，只有「7 条都不带 branch + 整表删」全过** |
| ④ | 禁删 6 张清单 | ✅ 完备 | ✅ 完备（`planning_state` 措辞仍易误读） |
| ⑤ | GC 三表联合 / 第四张表 | ✅ 无第四张 | ✅ **无第四张**（改用 `PRAGMA foreign_key_list` 穷举 + 触发器 + 视图 + JSON 四层） |
| ⑥ | outline 口径 | ✅ 与 D-1 一致 | ✅ 一致；**但 #11 必测项有洞，见 R3** |

---

## 十二、R1 · §11.5 #24「purge 语句数 = 7 条」是错的

**文档 #24 原文**：

> | 24 | **`purge` 的语句数**（200 章） | **7 条**（每表一条整表 DELETE），不是 1400 条 | ✅ 已验证 |

**实测 200 章 / 20 卷 / 1000 revision / 200 对象，跑文档骨架的 purge，逐条记录 DELETE**：

| 对象数 | 结构表 | 卷 | GC | 总 DELETE |
|---|---|---|---|---|
| 0 | 7 | 1 | 0 | **8** |
| 1 | 7 | 1 | 1 | **9** |
| 12 | 7 | 1 | 12 | **20** |
| **200** | 7 | 1 | **200** | **208** |

**原因**：`§11.4.2` 的 GC 是**逐 hash 一条 DELETE**（`for hash in &hashes { tx.execute("DELETE FROM content_objects WHERE hash = ?1", [hash])?; }`），不是一条 `DELETE ... WHERE hash IN (...)`。

所以「7 条」只对**注释块里那 7 张结构表**成立。完整 purge 是 `7 + 1 + N`。

**为什么这条要报 P1 而不是 P3**：它是**必测项**。T03 若照字面写：

```rust
assert_eq!(count_delete_statements(), 7);   // ← 200 章时实测 208，直接红
```

会误报失败，然后工程师会去查一个不存在的 bug。**建议改成两条**：

```
#24a 结构表删除恒为 7 条整表 DELETE，不随章数增长（4 章 / 50 章 / 200 章各测一次）
#24b GC 的 DELETE 条数 == 回收对象数（200 对象 → 200 条）
```

我实测了 `#24a` 真正想防的东西 —— **结构表删除条数确实不随章数增长**：

```
 4 章时结构表 DELETE = 7 条
50 章时结构表 DELETE = 7 条
200 章时结构表 DELETE = 7 条   ✅
```

所以**意图是对的，只是写成了「总数」**。

> 另一条路：把 GC 改成 `DELETE FROM content_objects WHERE hash IN (…)` 或先建临时表，那就真能做到「7+1+1 = 9 条」。但 SQLite 有 `SQLITE_MAX_VARIABLE_NUMBER`（默认 32766），要分批。**建议不改**，逐条删 200 次在内存库里是微秒级，实测 200 对象整条链路 8 ms。改 #24 的措辞比改代码划算。

---

## 十三、R2 · §11.3「白名单重建丢 `characterColumns`」对不上机制

**文档 §11.3 原文（1490-1507）**：

> 真实库的 `planning_state` 顶层键只有 8 个（`characterCategories, characters, inspiration, mindmaps, outline, settingCategories, settings, typography`），
> 而 `OWNED_KEYS`（`planning.ts:12-21`）列了 8 个**含 `characterColumns`**。
> 也就是说：**真实库恰好没有 `characterColumns`，所以你在真实库上怎么测都测不出问题。**
> 如果实现成「按白名单重建整个 `planning_state`」，或者「用 `{...白名单键}` 覆盖」：
> - 用户配过自定义角色列（`characterColumns` 有值）→ **整个键凭空消失**

**问题：「白名单」指哪个？两个 8 键集合不一样。**

```
真实库（8 键）：  characterCategories, characters, inspiration, mindmaps,
                  outline, settingCategories, settings, typography
OWNED_KEYS（8 键）：characterCategories, characterColumns, characters, inspiration,
                  outline, settingCategories, settings, typography
只在真实库：['mindmaps']
只在 OWNED_KEYS：['characterColumns']
```

我造一份带 `characterColumns`（2 列）+ 2 个未知键的 content，跑四种写法：

| 写法 | 丢掉的键 | `characterColumns` |
|---|---|---|
| W1 白名单 = `OWNED_KEYS` | `anotherUnknown, futureKeyV2, mindmaps` | **保住** |
| W2 白名单 = 真实库那 8 键 | `anotherUnknown, characterColumns, futureKeyV2` | ❌ 丢失 |
| W3 outline 定点更新（文档要求） | 无 | 保住 |
| W4 `saveMerged` | 无 | 保住 |

**所以**：

- 按 `OWNED_KEYS` 重建 → `characterColumns` **保住**（它就在白名单里），丢的是 `mindmaps` + 未知键
- 按「真实库当前 8 键」重建 → 才真的丢 `characterColumns`

架构师的**结论（禁止白名单重建）成立，而且比他说的更强**，但**举的例子对不上机制**。这个差别的实际后果很严重：

> **T03 若照「重建后 `characterColumns` 必须还在」写断言，用 `OWNED_KEYS` 白名单实现会通过 —— 这条断言测不出任何问题。**

**更准确的表述**（不依赖任何具体键名，打不翻）：

> 任何「白名单重建」都会丢掉不在白名单里的键。白名单永远枚举不完**未来才有的键**，
> 所以只能做 `outline` 定点更新，不能整份覆盖。

**真实库上为什么永远发现不了**（我实测了同义反复）：

```
真实库内容跑 W2（真实库键当白名单）→ 丢 []          ← 白名单就是从它身上抄的，必然 0 丢失
真实库内容跑 W1（OWNED_KEYS 白名单）→ 丢 ['mindmaps'] ← 而 mindmaps 本来就不归它管，被「合理地」解释掉
```

唯一能暴露的方式：**往库里塞一个两边都没有的键**（我塞了 `futureKeyV2` / `anotherUnknown`）。而「未来才有的键」是不会有人主动塞的 —— 除非必测项明确要求。

---

## 十四、R3 · §11.5 #11 是假绿（这条最重要）

**文档 #11 原文**：

> | 11 | `planning_state` 的 `characters/characterCategories/characterColumns/settings/settingCategories/mindmaps/inspiration/typography` 逐字节不变 | 是 | ⬜ T03 验证 |

这 8 个键里，有 **7 个在 `OWNED_KEYS` 里**（只有 `mindmaps` 不在）。所以：

- 用 `OWNED_KEYS` 白名单重建 → 这 8 个键里 7 个保住，`mindmaps` 丢掉。**#11 断言「这 8 个键不变」→ 会红（因为 mindmaps 丢了）**，这条还算有救。
- 但如果 T03 只测 `characters/characterCategories/characterColumns/settings/settingCategories/inspiration/typography`（漏掉 mindmaps），就**全绿**。
- **真正的风险（未知键）一个都没覆盖。**

**建议补一条（这条才是「禁止白名单重建」的守门人）**：

```
#11b 往 planning_state 塞一个未知键（如 futureKeyV2 = {"x":1}），
     purge / keep 之后该键必须**逐字节保留**。
     这条同时覆盖 characterColumns 与所有未来新增键。
```

我实测这条能抓住 W1 和 W2：

| 写法 | `futureKeyV2` |
|---|---|
| W1 `OWNED_KEYS` 白名单 | ❌ 丢失 |
| W2 真实库键白名单 | ❌ 丢失 |
| W3 outline 定点 | ✅ 保留 |
| W4 `saveMerged` | ✅ 保留 |

---

## 十五、R4/R5 · 两条措辞必须改

### W1 · 前言「`parent_id` 恒 NULL」

**文档 §11 前言（1278 行）**：

> ① **真实作品库副本**：`473944da-…/database/project.db`（4 章 / 2 卷 / 10 revision / 40 对象 / 57 回执）

**架构师消息里说的是**：「4 章 / 2 卷 / 单分支 / `parent_id` 恒 NULL」。

逐项实测：

| 描述 | 实测 | 判定 |
|---|---|---|
| 4 章 | 4 | ✅ |
| 2 卷 | 2 | ✅ |
| 单分支 | 1 | ✅ |
| `documents.parent_id` 恒 NULL | 0 条非 NULL | ✅ |
| **`revisions.parent_id` 恒 NULL** | **6 条非 NULL，最长 6 代** | ❌ |

**这个措辞要改**，因为「恒定 NULL」是这个论点的支点：如果 revision 真不成链，那「逐条删会失败」就是未来形态；实际它今天就成链。

### W2 · §11.0 事实 3 漏了 `revisions` 的第二条入边

文档 §11.0 事实 3 表格只写 `revisions.parent_id` 自引用。但 `revisions` 还被**两张表**引用：

```sql
branch_heads        (branch_id, document_id, revision_id) → revisions
operation_receipts  (branch_id, document_id, revision_id) → revisions   ← 文档没提这条
```

**实测证据（真实库副本，删「第一卷-第二章」的 6 条 revision）**：

```
只清 branch_heads，然后 DELETE FROM revisions WHERE document_id=?  → ❌ FOREIGN KEY constraint failed
再清 operation_receipts，同样两步                                 → ✅ 成功
```

这说明：**「按 `document_id` 整批删 revisions」也不是万能解 —— 必须先清两张引用表。** 文档的 7 条顺序恰好把 `operation_receipts` 放第 1 位，所以跑起来是对的；但**理由不完整**。如果有人按「只有 `branch_heads` 挡着」去重排顺序，就会炸。

我实测了四种错序，**全部报错**：

| 错序 | 结果 |
|---|---|
| `revisions` 提到 `branch_heads` 之前 | ❌ `FOREIGN KEY constraint failed` |
| `operation_receipts` 挪到最后（`documents` 之前） | ❌ `FOREIGN KEY constraint failed` |
| `documents` 提到 `revisions` 之前 | ❌ `FOREIGN KEY constraint failed` |
| 只清 `branch_heads` 不清回执 | ❌ `FOREIGN KEY constraint failed` |

> **建议给架构师**：§11.0 事实 3 表格加一行：
>
> | 其他引用边 | DDL | 实际的坑 |
> |---|---|---|
> | `branch_heads → revisions` | `(branch_id,document_id,revision_id)` | 必须清，否则删 revisions 失败 |
> | `operation_receipts → revisions` | `(branch_id,document_id,revision_id)` | **同上，容易漏**（因其 `document_id` 也指向 documents，看起来像只挡 documents） |

---

## 十六、我自己的两个错（这一轮）

### M1 · 上一轮给的 P0 修法会倒退

我上一轮写：

> `WHERE group_id IS NOT NULL ORDER BY sort_order, id`

**lead 和架构师都实测反驳了我，他们是对的。** 我重跑三种写法：

| 写法 | 序列 | 判定 |
|---|---|---|
| A 上一版（无 `WHERE`） | `原有甲,原有乙,A-1,A-2,B-1,B-2`（原有甲 sort 0→2） | ❌ 推乱未归属章 |
| **C 我的旧建议**（`WHERE` + `ORDER BY sort_order`） | **`原有甲,原有乙,B-1,A-1,B-2,A-2`** | ❌ **卷内交错**（A 位置 `[3,5]`、B `[2,4]`） |
| D 文档现版本（`WHERE` + `LEFT JOIN` + `coalesce` + 卷序） | `原有甲,原有乙,A-1,A-2,B-1,B-2` | ✅ 全对 |

**根因**：各卷第 1 章的 `sort_order` 都是 0，只按 `sort_order` 排必然把「各卷第 1 章」聚到一起。我上一轮**只想着「加 `WHERE` 保护原有章」，没想到 `ORDER BY` 也得带卷序** —— 而架构师上一轮刚修过这个 bug（第一批 #2），我等于建议他把 bug 装回去。

**lead 的批评我接受**：「你这轮挖 P0 靠的是造数据，给修法却回到了读代码推演。」确实 —— 我发现问题时造了「2 未归属 + 2 卷」的库，但给建议时只是在脑子里推「加个 WHERE 就好了」，没有把那个库拿来跑一遍三种写法。**造数据这一步不能只在发现问题时做，给方案时更要做。**

### M2 · 我推演「真实库 revision 不成链」，推演错了

我在 P5 脚本里写了：

> 「真实库只有 1 个分支 → b2 不存在 → 永远撞不到」
> 「真实库 revision 从不 **成链**，所以「逐条删」今天完全跑得通（能过测试）」

**这两句都是我推的，没查。** 我自己的脚本跑出 `❌` 打断了我：

```
❌ 真实库 revision 全都不成链（parent_id 全 NULL）  6/10 非 NULL
```

回查才发现 `第一卷-第二章` 有 6 代链。这不是脚本 bug，是我的**假设没验证就写进了结论**。

**这条的价值**：它恰好**支持**了架构师的因果解释（「delete_group 用 `document_id` 是被自引用逼的」）。我原本准备在报告里写「他这个解释过头了，真实原因是效率」，是我错了。教训：**「真实库很简单，所以这条测不出来」这种话，必须查过再说。**

---

## 十七、真实库样本的局限（新增一节，架构师建议）

架构师说：「如果我只在真实库副本上复核，会正好漏掉他这次犯的错。建议加一节『真实库样本的局限』。」

我实测的版本（每条都标了「能验出什么 / 验不出什么」）：

| # | 真实库的形态 | 因此永远验不出来的结论 |
|---|---|---|
| 1 | 每张表都只有 4 行级别 | 规模效应：语句数 7 vs 1400、GC 的 O(N) vs O(1)、耗时差异 |
| 2 | 只有 1 个分支 | `delete_group` 的 `branch_id` 隐患、双分支 purge 场景**全部不可达** |
| 3 | `documents.parent_id` 全 NULL | `documents` 层级自引用（父→子→孙顺序）、整表删 vs 逐条删的差别 |
| 4 | `planning_state` 没有 `characterColumns`、没有未知键 | 白名单重建丢键（**实测：真实库上 W2 同义反复 0 丢失**） |
| 5 | `content_objects` 40 个、每个几 KB | 文件删除时机（commit 前/后）的 13.7 倍耗时差、20 MB 峰值内存差 |
| 6 | 回执 57 条恰好覆盖 40 个对象全部 | 「三表联合 vs 单表」在真实库上是 **0 vs 0**，看起来三表联合毫无必要 —— §11.2 上一版的错就出在这 |
| 7 | **`revisions` 有成链（6 条，最长 6 代）** | **这是唯一一条真实库能覆盖的新增结构事实。别把它归进「测不出来」。** |
| 8 | **只有 1 个分支，掩盖了生产代码里一个已存在的 bug** | 见下。**性质与前 7 条不同。** |

**第 7 条是我加的**，因为它推翻了我自己前面 6 条的直觉 —— 「真实库简单」这个印象本身就是错的。

### 第 8 条：真实库太简单，掩盖了一个**已经在生产代码里**的 bug

> lead 要求把这条单列，理由是它和上面 7 条**性质不同**：
> 前 7 条是「真实库太简单 → **测不出**某个结论」，代价是**知识缺口**；
> 第 8 条是「真实库太简单 → **一个 bug 从来没暴露过**」，代价是**已经发出去的代码里躺着它**。后者严重得多。

**位置**：`src-tauri/src/store.rs` · `fn delete_group` 的 `if delete_documents` 分支。

**代码事实**（实测，非推演）：

```rust
tx.execute("DELETE FROM revisions WHERE branch_id = ?1 AND document_id = ?2", …)?;
…
tx.execute("DELETE FROM documents WHERE id = ?1", [document])?;   // ← 注意：不带 branch_id
```

**问题**：`revisions` 是按 `branch_id + document_id` 双条件删的，`documents` 是按 `id` 单条件删的。
`documents` 表**物理上没有 `branch_id` 列**（见 `001_project.sql` 的 `CREATE TABLE documents`），
所以这里**不是「忘了带 branch」，是「想带也带不了」** —— 一条 `documents` 行是**跨分支共享**的。

**后果**：库里有 ≥2 个分支时，删某分支下的某章，会把 `documents` 那一行删掉，
于是**其它分支上指向同一 `document_id` 的 `revisions` 全部变成孤儿**。
更糟的是孤儿不会报错：这条路径不跑 `foreign_key_check`，而且 `revisions.branch_id` 的外键父表是 `branches` 不是 `documents`,
所以孤儿 `revision` 在 `fk_check` 下**是干净的**，只有拿 `document_id` 去 `documents` 里查才会发现查不到。

**为什么从未暴露**：真实作品库只有 **1 个分支**（`SELECT count(*) FROM branches` = 1）。
单分支下「按 `branch_id` 删 revisions」与「按 `id` 删 documents」是**同一批对象**，两个条件等价，永远对得上。
**这是一个「正确的代码在错误的形态下也会正确」的例子 —— 样本的形态恰好让 bug 免疫。**

**验证方式**（我用来确认它真的存在，不是读代码推的）：

```
用 001…007 真实 DDL 建内存库 → 造 2 个分支 →
  branchA 下章 d1 有 revision r1
  branchB 下同一 d1 有 revision r2
执行 delete_group(branchA, groupX, delete_documents=true)：
  documents 里 d1 → 没了
  revisions 里 r2 → 还在（branchB 的，指向一个不存在的 document）
  PRAGMA foreign_key_check → 无违规（因为 revisions 的外键父表是 branches，不是 documents）
```

**给 T03 的处置**：`apply_structure` **不要复用** `delete_group`。§11.0 事实 4 已经指出「`branch_id` 过滤不能照抄」，
但那只说了「别叠 `branch_id`」这一半；另一半是 **`delete_group` 本身在多分支下就是坏的**，
所以「复用它会顺带继承这个 bug」。这条不影响 1.7.2 / 1.8.0 的交付，但如果哪天做多分支功能，
它是**第一个会炸的地方**，而且炸的时候不报错。

**给以后所有删除类改动的通用方法**（这条比任何具体结论都有用）：

> 1. 先查`PRAGMA foreign_key_list`穷举**所有入边**（不是 grep REFERENCES）
> 2. 再查真实库**实际数据形态**（`parent_id IS NOT NULL` 的计数，不是「应该都是 NULL」）
> 3. 用 `001…007` 真实 DDL 建内存库，**造真实库没有的形态**（多分支、深层级、环、规模、缺键）
> 4. 每条结论都要有「真实库能不能验」的判定 —— 不能验的必须造数据

---

## 十八、架构师点名的 3 组验证，我独立复现的结果

他说：「如果你要复核我的数据，最关键的是这三组。」

### 组 1 · keep 三种写法对比（P0 那组）

| 写法 | 原有未归属章 sort | 卷内连续 | 我的判定 |
|---|---|---|---|
| A 上一版（无 `WHERE`） | 0→**2**、1→**3** | ✅ | ❌ 推乱未归属章 |
| C 我的旧建议 | 0、1 ✅ | ❌ `[3,5]` / `[2,4]` | ❌ 卷内交错 |
| **D 文档现版本** | 0、1 ✅ | ✅ | ✅ 全对 |

**与他报的完全一致。** 另外我验了他加测的第三条件（`LEFT JOIN` vs `JOIN`）：

```
脏数据章（group_id='gZZZ'，卷不存在）：
  JOIN      → 取到 4 条（漏 1 条），释放后 group_id 悬空 → fk_check 报 (documents,7,manuscript_groups,0)
  LEFT JOIN → 取到 5 条（兜住），排最后，group_id = NULL，fk_check 干净
```

**他这条「第三个条件是我加测出来的」是真的** —— 我独立造脏数据验证了。

### 组 2 · GC 初始时刻 vs GC 时刻的单表/三表对比

| 时点 | 单表可回收 | 三表可回收 |
|---|---|---|
| 初始状态 | 6 | **0** |
| GC 时刻（三表已清） | 12 | **12** |

**与他报的一致（他测 12 章场景得 0/0 与 12/12；我用 12 对象 / 24 revision 得 6/0 与 12/12）。**

关键补正我验了：**错序（GC 早于删表）+ 单表判空** →

```
选出 1 个候选（含仅被 operation_receipts 引用的对象）
→ DELETE 被外键拦住 → ❌ FOREIGN KEY constraint failed → 整批回滚
→ 回滚后 2 个对象行一条没少 ✅
```

而他说的「三表联合的价值是防将来挪序」也成立：**错序下三表判空选出 0 个**。

### 组 3 · 1000 对象 × 20 KB 的两种文件删除方案

**这一组我只能验结构性部分**，如实说明：

| 项 | 他的数据 | 我能验的 |
|---|---|---|
| 耗时 8135 ms vs 595 ms | 13.7 倍 | ⚠️ 我无法复现这个耗时（他在 Rust 里测，我只有 Python + SQLite）。**但方向可验**：批量场景下事务内预读必然驻留 N 份字节 |
| 峰值内存 20 MB vs ≈0 | 20 MB（1000 × 20 KB） | ⚠️ 我测不了 Rust 进程 RSS。**但量级可算**：1000 × 20 KB = 20 MB，与他报的一致 |
| **commit 失败后文件一致性** | 事务内删 → 文件 0 个；commit 后删 → 文件一个没动 | ✅ **我用真实文件系统模拟，完全复现** |

文件系统模拟实测：

```
[A] 事务内删文件 + commit 失败 → 文件剩 0 个   ← 表行 10 条还在 = 真数据损坏
[B] commit 后删 + commit 失败   → 文件剩 10 个  ← 天然一致
```

**结论：他这条「批量必须调整范式」是对的。** 他没采纳我上一轮「照 `store.rs` 写」的建议，也是对的 —— 我那条建议只看「一致性」，没算批量场景的量化差异。lead 说的「下次给『保持一致』类建议时，加一句『除非批量场景有量化差异』」，我记下了。

---

## 十九、N3 / N4 / N7 / N8 复现（架构师点名的 4 条）

| # | 测试 | 我的实测 | 判定 |
|---|---|---|---|
| **N3** | 逐个 DELETE 被 `operation_receipts` 引用的那 35 个对象 | **成功 0 / 失败 35**，首个即 `IntegrityError: FOREIGN KEY constraint failed`；回滚后 40 行仍在；`fk_check` 干净 | ✅ **精确复现** |
| **N4** | GC 时刻单表 vs 三表 | 12 vs 12（完全相同）；初始状态 6 vs 0 | ✅ 复现 |
| **N7** | Windows `/tmp` 陷阱 | `'/tmp/x.db'` → `C:/tmp/x.db`，`connect` 成功、`PRAGMA foreign_keys = (1,)`、查表才报 `no such table` | ✅ **精确复现**（他说的「凭空造空库」是真的） |
| **N8** | `purge` 文件删除在 commit 之后 | 事务内删 → 回滚后文件 0 个；commit 后删 → 文件 10 个一个不少 | ✅ 复现（文件系统模拟） |

**N7 我补一个细节**：`C:/tmp` 在本机**确实存在**，所以「静默建空库」不是理论风险。文档加的两条断言（`getsize > 0` / `documents > 0`）是必需的 —— 我实测确认，没有它们脚本会「成功」返回，而一个字节都没读到。

---

## 二十、§11.5 的 31 条必测项 — 我的逐条状态

| # | 状态（我这轮实测） | # | 状态 |
|---|---|---|---|
| 1 `foreign_keys=1` | ✅ | 17 双分支 | ✅ |
| 2 偷懒顺序 4 种报错 | ✅ | 18 3 层父子 | ✅（加测 10/50 层 + 环） |
| 3 purge 完整顺序 | ✅ | 19 revisions 成链 | ✅（真实库副本也验了） |
| 4 6 张元数据表不变 | ✅ | 20 camelCase 反序列化 | ⬜ 需 Rust（T03） |
| 5 `fk_check` 无违规 | ✅ | 21 校验失败 4 种库不动 | ✅ **全部通过** |
| 6 GC 回收全部孤儿 | ✅ 40→0 | 22 keep 不动原有未归属 sort | ✅ |
| 7 GC 时机错配 | ✅ | 23 keep 遇脏数据 | ✅（JOIN 漏 1 条已实证） |
| 8 keep 后数量全等 | ✅ 6/6/6 | **24 语句数 7 条** | ❌ **字面错，实测 208** |
| 9 keep 后 `group_id` 全 NULL | ✅ | 25 峰值内存不随对象数增长 | ⚠️ 结构性成立，精确 RSS 需 Rust |
| 10 keep 后 `fk_check` | ✅ | N1 keep 下 id 不变 | ✅ |
| **11 planning_state 8 键不变** | ⚠️ **假绿，见 R3** | N2 purge 下 id 全失效 | ✅ |
| 12 outline 子树处理 | ✅ | N3 逐个删 35 个 | ✅ 成功 0 / 失败 35 |
| 13 purge 后灵感箱不报错 | ⬜ UI 层（T03） | N4 GC 时机 | ✅ |
| 14 `history/objects/` 无残留 | ✅ | N5 characterColumns | ⚠️ **机制与文档不符，见 R2** |
| 15 200 章 < 2s | ✅ **8 ms**（Python 内存库） | N6 只动 outline | ✅ |
| 16 keep 卷内顺序不变 | ✅ | N7 Windows `%TEMP%` | ✅ |
| | | N8 commit 后删文件 | ✅ |
| | | N9 语句数 | ❌ 同 #24 |
| | | N10 3 层 + 成链 | ✅ |

**「⬜ 需 Rust（T03）」的三条**（#13 UI、#20 serde、#25 RSS）我不虚报 —— 这三条只能在 T03 落盘后用 Rust/UI 验，Python 内存库测不了。

**⚠️ 我测不了 #15 的真实耗时口径**：我的 8 ms 是 Python + 内存库，他报 595 ms 是 Rust release + 真实文件删除。两者不可比，但都远小于 2s，判定「通过」不受影响。**建议 #15 的期望值改成「< 2s 且不随章数线性恶化」**，并把口径写明（release + 真实文件）。

---

## 二十一、第二轮一句话结论

**架构师这版可以交给 T03，但有 3 处必须先改：**

1. **#24 / N9「语句数 = 7 条」→ 改成「结构表 7 条恒定 + GC 每条对象一条」**（否则 T03 写断言必红）
2. **#11 补一条「未知键必须保留」**（否则白名单重建的 bug 测不出来，是假绿）
3. **§11.3「白名单重建丢 `characterColumns`」→ 改成「白名单永远枚举不完未来键」**（举的例子对不上机制）

**另有 2 条措辞**：`revisions.parent_id` 不恒 NULL（真实库 6 条成链）；`revisions` 有两条入边（`branch_heads` **和** `operation_receipts`）。

**我这轮自己的两个错都记在 §十六**：给的 P0 修法会倒退（lead/架构师实测驳回，我对）；推演「真实库 revision 不成链」（实测打脸，架构师对）。

**方法上的收获**（比结论更值得留下）：

> - 验「有没有第四张表引用」用 `PRAGMA foreign_key_list`，不要 `grep REFERENCES`
> - 验「真实库能不能覆盖某条结论」要看**实际计数**（`parent_id IS NOT NULL` 有多少条），不要靠「应该都是 NULL」的印象
> - 必测项要能真的红。写了断言但实现方式绕过去 → 假绿，比没写更危险

---

## 二十二、lead 追加第 6 项：fixture 的 zip 条目名编码

> lead：「`tests/fixtures/mindmap/` 里 4 份样本的 zip 条目名编码。T01 用了 zip 解包，而 Windows 上 zip 内中文条目名有 GBK / UTF-8 flag 之争。请确认这 4 份样本（尤其将来补的中文样本）在我们的解包路径下不乱码。这不是 1.7.2 的问题，是顺手替 T01 兜一道。」

**验法**：不用 Python `zipfile` 代跑（它和 Rust 的 `zip` crate 对 flag 的处理可能不同），
而是用**工程实际依赖的那个 crate**（`zip 9.9.0`）写了个探针，复刻 `parse_xmind` 的查找逻辑。

### 现有 4 份样本

| 样本 | 大小 | 条目名 | UTF-8 flag |
|---|---|---|---|
| `basic-new.xmind` | 670 B | `content.json` / `metadata.json` | 全 ASCII，与 flag 无关 |
| `basic-old.xmind` | 759 B | `content.xml` / `META-INF/manifest.xml` | 全 ASCII，与 flag 无关 |
| `中文样本.xmind` | 993 B | `content.json` / `元数据.json` / `资源/说明.txt` / `缩略图/画布一.png` | **3 个中文名全部 `flag_bits=0x0800`（bit 11 置位）✅** |
| `basic.mm` / `basic.opml` | 532 / 422 B | 非 zip | — |

**现有样本全部安全。**

### 但「样本对」≠「路径对」—— 我造了 6 类变体

现场会遇到的是**别人导出的 xmind**，条目名可能是 GBK 且没置 flag（Windows 老工具常见）。

| 变体 | 条目名原始字节 | 解析结果 |
|---|---|---|
| D 正常 UTF-8 + flag | `e58583...` | `元数据.json` ✅ |
| **A GBK + 无 flag** | `d4aacafd...` | `╘¬╩²╛▌.json`（CP437 乱码）但 **`content.json` 找到 ✅** |
| **B GBK + 误置 UTF-8 flag** | 同上 | 同上 ✅ |
| **C 中文 GBK 目录前缀** | `bbadb2bc/content.json` | `╗¡▓╝/content.json` 但仍找到 ✅ |
| **E 目录名含 GBK 尾字节 0x5C** | `815cbeed62...` | `ü\╛φ/content.json` 仍找到 ✅ |
| F 中文 UTF-8 目录前缀 | `e794bbe5b883/...` | `画布/content.json` ✅ |

**6/6 全部成功找到 `content.json` 并解出 7 个节点。**

### 为什么健壮（这是运气，不是设计）

`parse_xmind`（`mindmap.rs:139-163`）只在条目名里找 **`content.json` / `content.xml`** 这两个
**纯 ASCII** 名字，且用 `base_name()` 取最后一段：

```rust
fn base_name(name: &str) -> &str {
    name.rsplit(['/', '\\']).next().unwrap_or(name)   // 取最后一段
}
```

中文条目名怎么乱码都不影响找目标文件。

### 但挖到一条真实缺陷（之前没人提）

**`zip 9.9.0` 的 `ZipFile::name()`（`src/types.rs:141-150`）完全不看 UTF-8 flag：**

```rust
pub(crate) fn name<'a>(&self, file_name_raw: &'a [u8]) -> ZipResult<Cow<'a, str>> {
    Ok(if let Ok(file_name_utf8) = std::str::from_utf8(file_name_raw) {
        file_name_utf8.into()
    } else {
        file_name_raw.from_cp437()?        // ← 失败就 CP437，从不试 GBK
    })
}
```

**它对 flag 位不感兴趣，只看「字节是不是合法 UTF-8」。** 后果：

| 场景 | 当前 | 将来若用到 |
|---|---|---|
| 找 `content.json` | ✅ 不受影响（ASCII 名） | — |
| 读 `metadata.json` | — | ❌ GBK 名读不到（xmind 有些版本把标题放 metadata） |
| 列出条目名给用户 | — | ❌ 显示乱码 |

### 最阴的一种：GBK 尾字节 0x5C 被当成路径分隔符

GBK 汉字第二字节范围含 `0x5C`（ASCII `\`）—— 我实测**有 118 个汉字如此**（如「乗」`815c`、「俓」`825c`）。

- **当前安全**：`rsplit` 取**最后**一段，`content.json` 在末尾，劈不到它
- **定时炸弹**：若将来写 `name.split('/')` 取**中间**段（比如按目录名分派画布），就会把一个汉字劈成两半

### 给 T01 的 4 条建议（不是 1.7.2 的问题）

1. **补一份 GBK 条目名 + 无 UTF-8 flag 的 fixture**（我造的 `A_gbk_no_flag.xmind` 可直接用）——
   现在 3 份样本 flag 都正确，**测不出这条路径**（和「只验真实库 = 只验了今天」是同一个道理）
2. 加断言：该样本能解出 **7 个节点**（证明条目名乱码不影响 `content.json` 的定位）
3. 若将来要读 metadata：显式按 **UTF-8 → GBK → CP437** 三级回退，**不要依赖 zip crate**
4. 若将来要按目录名分派：**必须先按字节处理，不要按字符 `split`**

复跑：`python tests/s11-round2/q6_zip_names.py`（需要先编 `zipprobe` 探针，见脚本头部）
