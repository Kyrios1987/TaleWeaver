# 调研报告：外部脑图文件（.xmind / .mm / .opml）导入 → 内部脑图 → 转大纲/角色/设定

> 调研范围：`C:/Users/1/WorkBuddy/spaces/2026_12_06_03-58-59/taleweaver`
> 版本：1.7.1（`src-tauri/Cargo.toml:3`、`package.json:4`）
> 方式：只读源码 + 只读真实库数据（`%USERPROFILE%/Documents/TaleWeaver/`），**未修改任何产品代码**。
> 所有结论带 `文件:行号`；无法确证的明确写「未找到」。

---

## 0. 结论速览（给架构师的 12 条硬事实）

| # | 结论 | 依据 |
|---|---|---|
| 1 | 脑图数据由**脑图窗独占**：`saveMindMaps()` 只提交 `mindmaps` 一个键，写作区 `saveOwnedPlanning()` 的 `OWNED_KEYS` **不含 mindmaps**，写作区写脑图会被静默丢弃 | `src/api/planning.ts:12-21,57-62` |
| 2 | 保存是「读最新 → 合并自己负责的键 → 带 generation 提交，冲突重试 4 次」的合并式保存；**批量导入必须一次提交，不能 N 次调用** | `src/api/planning.ts:32-46` |
| 3 | 脑图实例 `new MindMap({...})` 在 `MindMapWindow.tsx:254`，`data` 直传 `current.data`（`as MindNode`）；配置里含 `customCheckEnableShortcut` / `beforeShortcutRun` 两个钩子 | `src/views/MindMapWindow.tsx:247-304` |
| 4 | `getData()`（无参）返回**纯节点树** `{ data, children, smmVersion }`；`getData(true)` 返回 `{ layout, root, theme, view }`。本项目只用无参版 | `node_modules/simple-mind-map/index.js:500-517`；本项目调用点 `MindMapWindow.tsx:297,308,345,397,412,471` |
| 5 | `MindMapItem.data` 真实样例（从真库 dump）：`{"children":[],"data":{"expand":true,"isActive":false,"richText":true,"text":"<p>脑图1</p>","uid":"4c7c..."},"smmVersion":"0.14.0-fix.3"}` | 真库 `Documents/TaleWeaver/<id>/database/project.db` → `planning_state` |
| 6 | 节点文字上限 **20 字**，超过会被 `data_change` 回调**就地截断并 `setData` 回写**——外部导入的长标题会在用户第一次编辑时被砍掉 | `MindMapWindow.tsx:52,307-327` |
| 7 | 层级上限 **6 层**，但只在 `createBtn` / 快捷键路径拦截，**不在 `data_change` 校验**——导入深层树能渲染，但用户无法再加下级 | `MindMapWindow.tsx:51,284-303`；`src/mindmap/createBtn.ts:14-19,159,294` |
| 8 | 大纲写盘**只有一条路**：`PUT /projects/{id}/planning`（整份 `content`，无独立章纲 API）；建卷/建章是**独立的 SQLite 写，不经过 planning** | `src-tauri/src/service.rs:212-213,324-327,354-357` |
| 9 | **没有任何批量建卷建章接口**，只能逐个 `POST /groups` → `POST /documents`（且 `groupId` 必须是已存在的 UUID） | `src/api/client.ts:34-44`；`src-tauri/src/store.rs:773-802,1713-1719` |
| 10 | `Character` / `Setting` **没有独立 API**，全走 `PUT /planning`；`id` 由**前端** `crypto.randomUUID()` 生成 | `src/roster.ts:9`；`src/views/Writer.tsx:1528,1537`；`src/components/ExtractPanel.tsx:91` |
| 11 | 现有 AI **完全没有 JSON mode、没有 JSON 解析、没有结构化校验**——一律「prompt 要求每行一条」+ 正则剥列表符号，失败就整段原文塞给用户 | `src-tauri/src/ai.rs:306-310`（payload 只有 model/messages/temperature）；`src/components/ExtractPanel.tsx:60-73` |
| 12 | `AI chat` **没有超时**（只有 `test_connection` 设了 20s）；`reqwest::blocking::Client::new()` 无 default timeout → 可能无限挂起 | `src-tauri/src/ai.rs:111,261,326-332` |

---

## 1. 脑图模块现状（前端）

### 1.1 `src/views/MindMapWindow.tsx` 完整结构

单文件 824 行，一个默认导出组件 `MindMapWindow({ projectId })`（`MindMapWindow.tsx:105`）。

**状态（18 个 `useState` + 8 个 `useRef`）**

| 状态 | 行 | 用途 |
|---|---|---|
| `projectTitle` | 108 | 只用于副标题显示 |
| `maps: MindMapItem[]` | 109 | **脑图清单（唯一的树数据源）** |
| `currentId: string \| null` | 110 | 当前选中脑图 id |
| `scale` | 111 | 缩放百分比 |
| `toast` / `error` | 112-113 | 提示 / 报错条 |
| `nodeCount` | 114 | 节点数（超 400 报警） |
| `showShortcuts` | 115 | 快捷键浮层 |
| `showFind` / `findText` / `replaceText` / `findInfo` | 116-119 | 查找替换 |
| `creating` / `newName` / `newLayout` | 120-122 | 新建脑图表单 |
| `renaming` / `renameText` | 123-124 | 重命名 |
| `menu` | 125 | 右键菜单坐标 + hasNode |
| `remoteRev` | 127 | **远端刷新计数器**：自增即触发实例重建 |

Refs：`containerRef`(131) `mindRef`(132, 存 `any` 实例) `mapsRef`(133) `currentRef`(134) `saveTimer`(135) `loadedRef`(136) `dirtyRef`(138) `pendingReloadRef`(140)。另有 `useMaximized()`(107)、`useConfirm()`(129)。

**`current` 怎么来的**

```ts
// MindMapWindow.tsx:145
const current = useMemo(() => maps.find((m) => m.id === currentId) ?? null, [maps, currentId]);
```

`maps` 来自 `reload()`（163-175）：`api.projectDetails()` + `api.loadPlanning()` 并行，取 `content.mindmaps ?? []`（168），并纠正悬空的 `currentId`（171，落到 `list[0]?.id ?? null`）。

**脑图实例创建**

```ts
// MindMapWindow.tsx:247-304（useEffect 依赖 [current?.id, remoteRev]）
const theme = themeByKey(current.theme);
const mind = new MindMap({                                  // ← 254
  el,                                                        // 255
  data: (current.data as MindNode) ?? newTree(current.name), // 256  ← 关键
  layout: current.layout,                                    // 257
  theme: "default",                                          // 258 内置主题名，配色走 themeConfig
  themeConfig: theme.config,                                 // 259
  rainbowLinesConfig: {...},                                 // 260
  fit: true,                                                 // 261
  isShowCreateChildBtnIcon: false,                           // 265
  customCheckEnableShortcut: (e) => {...},                   // 270-278
  beforeShortcutRun: (key, activeNodeList) => {...},         // 284-303
});
```

插件注册在模块顶层（30-37）：`Drag / Select / KeyboardNavigation / RichText / Export / Search / RainbowLines / CreateBtn`。**没有** `ExportXMind`、`MiniMap`、`AssociativeLine`、`Formula` 等。

实例重建的时机只有两个：切脑图（`current?.id`）与远端刷新（`remoteRev`）。主题/布局切换走轻量 API 不重建（362-375）。

### 1.2 保存链路（这是最怕被破坏的部分，原文照贴）

**唯一落盘点：`persist()`**

```ts
// MindMapWindow.tsx:208-231
/** 把当前脑图写回作品资料（只写 mindmaps，不动其它资料） */
const persist = useCallback(
  (next: MindMapItem[]) => {
    setMaps(next);
    dirtyRef.current = true;
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(async () => {
      try {
        await saveMindMaps(projectId, next);        // ← 215
        dirtyRef.current = false;
        notifyChange("planning", projectId);        // ← 217 广播给其它窗口
        if (pendingReloadRef.current) {
          pendingReloadRef.current = false;
          void reload(true).catch(() => {});
        }
      } catch (e) {
        setError(errText(e));
      }
    }, 800);                                        // ← 226 防抖 800ms
  },
  [projectId],
);
```

**编辑 → 落盘的完整链**

1. `mind.on("data_change", onDataChange)`（340）
2. `onDataChange`（307-327）：`const data = mind.getData() as MindNode` → 逐节点按纯文字长度裁到 20 字（311-319，富文本节点重写为 `<p>${cut}</p>`）→ 若有截断则 `mind.setData(data); return;`（322-323，注意这里 **return 了不调 patchCurrent**）→ 否则 `setNodeCount()` + `patchCurrent({ data })`（325-326）
3. `patchCurrent`（235-244）：`mapsRef.current.map(m => m.id === id ? {...m, ...patch, updatedAt: nowIso()} : m)` → `persist(...)`

**合并式保存本体（`src/api/planning.ts` 全文照贴关键段）**

```ts
// src/api/planning.ts:12-21
/** 写作区 / 面板窗负责的键（脑图不归它们管） */
const OWNED_KEYS = [
  "characters", "characterCategories", "characterColumns",
  "settings", "settingCategories", "outline",
  "inspiration", "typography",
] as const;

// src/api/planning.ts:23-30
function pick(source: Planning, keys: readonly string[]): Planning {
  const out: Planning = {};
  for (const key of keys) {
    const value = (source as Record<string, unknown>)[key];
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

// src/api/planning.ts:32-46
async function saveMerged(projectId: string, patch: Planning): Promise<{ content: Planning; generation: number }> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const latest = await api.loadPlanning(projectId);                        // 重读最新
    const content = { ...((latest?.content as Planning) ?? {}), ...patch };  // 服务端为准，覆盖自己那几键
    try {
      const result = await api.savePlanning(projectId, latest?.generation ?? 0, content);
      return { content, generation: result.generation };
    } catch (e) {
      lastError = e;   // 版本被别的窗口抢先写过：重读再试
    }
  }
  throw lastError;
}

// src/api/planning.ts:49-54  写作区 / 面板窗
export async function saveOwnedPlanning(projectId, next) {
  return saveMerged(projectId, pick(next, OWNED_KEYS));      // ← mindmaps 被过滤掉
}

// src/api/planning.ts:57-62  脑图窗
export async function saveMindMaps(projectId, mindmaps) {
  return saveMerged(projectId, { mindmaps });
}
```

`saveMindMaps` 的**唯一调用点**就是 `MindMapWindow.tsx:215`（全仓 grep 无其它）。

**服务端乐观锁**：`PUT /planning` → `store::write_state`（`store.rs:1623-1634`），`UPDATE ... WHERE generation = ?1`，`changed == 0` → `Error::Stale`；`content` 必须 object，序列化后 ≤ **8 MB**（1627-1629）。

> ⚠️ **给新功能的两条硬约束**
> ① 导入若发生在**写作区**，必须新增一个「只提交 mindmaps」的路径，直接调 `saveOwnedPlanning` 会把 `mindmaps` 丢掉（静默）。
> ② 一次导入多张脑图 / 多章结构，**不要循环调用** `saveMindMaps`：每次都要读-改-写整份 planning，N 次循环 = N 次 8MB 序列化 + 极易踩 `Stale`。

### 1.3 `MindMapItem.data` 的真实结构

**`getData()` 的两种形态**（`node_modules/simple-mind-map/index.js:500-517`）

```js
getData(withConfig) {
  let nodeData = this.command.getCopyData()   // 纯节点树
  let data = {}
  if (withConfig) {
    data = { layout, root: nodeData, theme: { template, config }, view }  // 含布局/主题/视图
  } else {
    data = nodeData                            // ← 本项目用的形态
  }
  return simpleDeepClone(data)
}
```

`getCopyData()`（`index.js:177-182` → `src/core/command/Command.js:177-182`）：

```js
getCopyData() {
  const res = copyRenderTree({}, this.mindMap.renderer.renderTree, true)
  res.smmVersion = pkg.version            // "0.14.0-fix.3"
  return res
}
```

`copyRenderTree`（`src/utils/index.js:162-184`）会把 `data.isActive` 置 false，并**保留 `data` 下所有字段**（`richText`、`expand`、`uid`…），`children` 递归。

**最小真实样例**（真库 dump，未经我构造）：

```json
{
  "smmVersion": "0.14.0-fix.3",
  "data": {
    "text": "<p>脑图1</p>",
    "richText": true,
    "expand": true,
    "isActive": false,
    "uid": "4c7c05f8-40f9-4958-acbe-df273db81f4c"
  },
  "children": []
}
```

整个 `MindMapItem` 长这样（真库）：

```json
{
  "id": "f59efb87-2c03-46c2-910b-5780a1aaf9d3",
  "name": "脑图1",
  "layout": "mindMap",
  "theme": "default",
  "createdAt": "2026-12-09T09:44:04.859Z",
  "updatedAt": "2026-12-09T12:21:24.367Z",
  "data": { /* 上面那棵树 */ }
}
```

> **注意 `text` 有两种合法形态**：未注册 RichText 时是纯文字；注册 RichText 后是 HTML（库自己会 `htmlEscape` 再包 `<p>`，见 `src/plugins/RichText.js:825-834`）。本项目代码对两种都做了兜底：`plainText()`（`MindMapWindow.tsx:85-87`）与 `treeToText()`（89-95）都先 `replace(/<[^>]*>/g, "")`。**导入生成的数据可以给纯文字**，首次编辑时库会自己转成 `<p>`（`before_set_data` 钩子 `RichText.js:837-865`）。

### 1.4 新建脑图的初始 data

```ts
// MindMapWindow.tsx:60-62
function newTree(name: string): MindNode {
  return { data: { text: name }, children: [] };
}

// MindMapWindow.tsx:436-451
function createMap() {
  const name = newName.trim() || `脑图 ${maps.length + 1}`;   // 438 默认名「脑图 N」
  const item: MindMapItem = {
    id: crypto.randomUUID(),                                  // 439
    name,
    layout: newLayout,                                        // 默认 LAYOUTS[0] = "logicalStructure"
    theme: "default",
    data: newTree(name),                                      // 443 ← 根节点文字 = 脑图名
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  persist([...maps, item]);
  setCurrentId(item.id);
  ...
}
```

**默认根节点文字 = 用户输入的脑图名**（缺省 `脑图 N`）。落盘后首帧仍是无 `uid`/`richText` 的裸 `{text:name}`；`uid` 由库在 `handleData` 里补（`index.js:181-191` + `utils/index.js:1002-1032`），`richText` 由 RichText 插件补。因为 `addHistoryOnInit: true`（`src/constants/defaultOptions.js:268`）时的首次 `data_change` 发生在 `mind.on(...)` 注册之前（`MindMapWindow.tsx:305` 才赋值 `mindRef`，340 才订阅），所以**转换后的富文本形态要等用户第一次编辑才写进 planning**。

可用 layout 枚举见 `MindMapWindow.tsx:40-48`；可用 theme 枚举见 `src/mindmap/themes.ts:60-85`（`default / rainbow / dawn / business / friendly`），`themeByKey()` 兜底 (89-91)。

---

## 2. 大纲写入链路

### 2.1 `OutlineData` 结构与 key 语义

```ts
// src/types.ts:223-229
export interface OutlineData {
  total?: OutlineBody;                        // 总纲
  groups?: Record<string, OutlineBody>;       // groupId -> 卷纲 / 集纲 / 幕纲
  chapters?: Record<string, OutlineBody>;     // documentId -> 章纲
  trees?: Record<string, OutlineTreeNode[]>;  // key = "total" / "g:<groupId>" / "c:<documentId>"
}
/** 一份纲的正文（富文本 HTML） */
export type OutlineBody = string;             // src/types.ts:199
```

- `groups` 的 key = **groupId**（`manuscript_groups.id`，UUID）
- `chapters` 的 key = **documentId**（`documents.id`，UUID）
- `trees` 的 key 带前缀：`"total"` / `"g:<groupId>"` / `"c:<documentId>"`（`src/outline.ts:120-134`）

**读写这套结构的唯一入口是 `src/outline.ts`**：

| 函数 | 行 | 说明 |
|---|---|---|
| `textToHtml(text)` | 10 | 纯文本（每行一段）→ `<p>…</p>` 拼接，做 `& < >` 转义 |
| `nodesToHtml(nodes)` | 17 | 旧节点树 → `<ul><li><p>` |
| `normalizeOutline(raw)` | 27 | 读时兜底，统一成 HTML + sanitize `trees` |
| `setOutlineBody(outline, key, html, treeAlreadyWritten=false)` | 125 | **写正文**，并反向同步 `trees`（`syncTreeFromHtml`） |
| `setOutlineTree(outline, key, nodes)` | 120 | **写树**，并正向同步正文（`treeToHtml`） |
| `treeOf(outline, key, body)` | 142 | 取树，无则从正文迁移（带缓存防抖） |
| `OUTLINE_MAX_DEPTH = 5` | 48 | **根 + 5 层 = 6 层**，`sanitizeTree` 硬截断（51-62） |

### 2.2 富文本格式：**HTML 字符串，不是 ProseMirror JSON**

- `OutlineBody = string`（`types.ts:199`），注释明写「富文本 HTML」（`types.ts:198`、`outline.ts:1-4`）。
- 编辑组件是 Tiptap，但**存的是 `editor.getHTML()`**：`src/components/RichText.tsx:69-74`（`onUpdate` → `ed.getHTML()`，`"<p></p>"` 归一成 `""`）。
- 读回时 `editor.commands.setContent(html)`（`RichText.tsx:86`）。
- 与正文（chapter work）的 Tiptap JSON **完全是两套**：正文走 `src/document.ts` 的 `toBackend / docNodes`，大纲不走。

**大纲的写入调用链**（两条 UI 路径，最终都落到 `update(planning)`）：

```
OutlinePanel.setBody(key, html)      // src/components/panels/OutlinePanel.tsx:115-118
  → update({ ...planning, outline: setOutlineBody(outline, key, html) })

OutlineStudio.commit(nodes)          // src/components/panels/OutlineStudio.tsx:118-120
  → update({ ...planning, outline: setOutlineTree(outline, selected, next) })

update 由父级注入：
  Writer.tsx:2997,3008,3018,3041      → updatePlanning  (src/views/Writer.tsx:1486-1500)
  PanelWindow.tsx:118-124             → saveOwnedPlanning
```

`Writer.updatePlanning`（`Writer.tsx:1486-1500`）是 400ms 防抖 + `saveOwnedPlanning`（**只提交 OWNED_KEYS**）。

### 2.3 建卷 / 建章 API（TS 签名 + 请求体）

```ts
// src/api/client.ts:34-35
addGroup: (id: string, title: string): Promise<{ id: string; title: string }> =>
  request("POST", `/projects/${id}/groups`, { title }),

// src/api/client.ts:43-44
addDocument: (id: string, title: string, groupId?: string): Promise<unknown> =>
  request("POST", `/projects/${id}/documents`, { title, groupId }),

// src/api/client.ts:36-40（配套）
renameGroup(id, group, title)              PATCH /{id}/groups/{group}   { title }
deleteGroup(id, group, mode)               DELETE /{id}/groups/{group}  { mode: "delete"|"release" }
updateDocument(id, doc, title, groupId?)   PATCH  /{id}/documents/{doc} { title, groupId }
moveDocument(id, doc, groupId, before)     PUT    /{id}/documents/{doc}/position
```

**请求体字段（服务端实际读取的）**

| 接口 | body 字段 | 校验 | 依据 |
|---|---|---|---|
| `POST /projects/{id}/groups` | `{ title: string }` | 非空、≤100 字 | `service.rs:324-327` + `title()` `service.rs:428-433` |
| `POST /projects/{id}/documents` | `{ title: string, groupId?: string\|null }` | title 同上；`groupId` 必须是 `valid_id` 的 UUID 且**必须已存在** | `service.rs:354-357` + `group_id()` `service.rs:421-426` + `ensure_group()` `store.rs:1713-1719` |

**返回**：`add_group` → `ManuscriptGroup { id, title }`（`store.rs:773-778`）；`add_document` → `DocumentSummary { id, kind, title, group_id, word_count: Some(0), finalized: false }`（`store.rs:780-790`）。

**排序**：两者都是「追加到末尾」，`sort_order = coalesce(max(sort_order), -1) + 1`（`store.rs:775,786`）；`documents` 的 sort_order **按 group 分组计**（`WHERE group_id IS ?4`）。

### 2.4 有没有「批量建卷建章」？

**没有。** 全仓 grep `batch|bulk` 只命中了 SQLite 的 `execute_batch`，没有任何业务批量接口。

现有做法只有两处：

1. **前端逐个**（唯一的 UI 路径）：`Writer.newChapter()` → 单次 `api.addDocument`（`Writer.tsx:1161-1189`），`Writer.createGroupWithOutline()` → 单次 `api.addGroup`（`Writer.tsx:1230-1236`）。
2. **Rust 内部循环**（导入文稿时）：`import.rs:337-345` 在同一个 `Project` 句柄里 `for chapter { add_document / update_document; write_chapter }`；`import_into_project` 同（`import.rs:359-363`）。**每次 `add_document` 各自开事务**（`store.rs:783-788`），不是一个大事务。

**调用顺序与依赖（关键）**

```
POST /{id}/groups            → 得到 groupId              （可省略：groupId 为 null = 未归属章节）
POST /{id}/documents         → 需要 title (+ 可选 groupId) → 得到 documentId
PUT  /{id}/planning          → 把 chapters[documentId] / groups[groupId] 写进 outline
```

- **建章不强制 groupId**：`group_id` 允许 `NULL`（`store.rs:785-787` 用 `group_id IS ?4`，NULL 也成立）。但**若给了 groupId 则必须先建好卷**，否则 `Error::Missing("该卷或集")`。
- **建卷必须先于建章**（要拿 id）。
- 前端章节标题**有既定命名约定**：`第${中文数字}${单位}`（`Writer.tsx:1174`），且带卷时要拼成 `${group.title}-${own}`（`Writer.tsx:1178`）。单位取值 `docUnit(type)`（`Writer.tsx:230`），卷单位 `groupLabel(type)`（`Writer.tsx:219`）。
- 新建作品**自带 1 卷 + 1 章**：`kind.group_label()` 有值时插 `第一{label}` 与首篇（`store.rs:617-624`）；短剧（`group_label() == None`）不建卷。

> **给架构师的取舍点**：外部脑图 → 章节树，若逐章走 IPC，一个 30 章的方案 = 30 次 `POST /documents` + 1 次 `PUT /planning`，每次 IPC 都 `open_project` 一次（`Project::open` 在 `service.rs:355` 每请求一次）。建议在 Rust 侧加一个「按树批量建结构」的端点，或明确接受 N 次调用并在 UI 上做进度。

---

## 3. 角色 / 设定写入链路

### 3.1 写入方式：**没有独立 API，全走 `PUT /planning`**

- 路由只有两条：`GET /{id}/planning` → `Project::planning()`，`PUT /{id}/planning` → `Project::update_planning(body)`（`service.rs:212-213`）。
- 实现就是 `read_state` / `write_state`（`store.rs:986-992` → `1615-1634`）。**角色、设定、分类、大纲、脑图、排版共用同一份 `content` JSON，同一个 `generation` 乐观锁。**
- 前端写入统一经 `update(planning)`（写作区 `Writer.tsx:1486` / 面板窗 `PanelWindow.tsx:118`），最终 `saveOwnedPlanning`。

**现成的纯函数工具（新功能应复用，不要重写）**

| 函数 | 位置 | 用途 |
|---|---|---|
| `withNewCharacter(planning, name, id?)` | `src/components/panels/shared.ts:15-23` | 追加角色，`categoryId: undefined`，name 截 30 字 |
| `withNewSetting(planning, name, id?)` | `shared.ts:25-32` | 追加根设定，`children: []` |
| `uid()` | `src/roster.ts:9-11` | `crypto.randomUUID()` |
| `addSubSetting(list, parentId, child)` | `roster.ts:248-250` | 递归插子设定 |
| `mapSetting(list, id, fn)` | `roster.ts:236-240` | 递归改任意层 |
| `removeSetting(list, id)` | `roster.ts:242-246` | 递归删子树 |
| `findSetting(list, id)` | `roster.ts:227-234` | 递归查 |
| `flattenSettings(list, categoryId?)` | `roster.ts:209-217` | 展平（后代继承根分类） |
| `effectiveCategoryId(s, roots, cats)` | `roster.ts:35-39` | 子设定分类恒等于树根 |
| `setSettingCategoryDeep(s, categoryId)` | `roster.ts:52-58` | 整棵子树改分类 |

**AI 回填的既有口径（应照抄）**：`ExtractPanel.save()`（`src/components/ExtractPanel.tsx:75-103`）

```ts
// 角色：按空行分块，首行是名字，其余拼成 bio
const blocks = result.split(/\n\s*\n/).map(b => b.split("\n").map(s => s.trim()).filter(Boolean)).filter(b => b.length);
const fresh: Character[] = blocks.map((b) => {
  const name = b[0].replace(/^(?:名称|姓名|角色)\s*[：:]\s*/, "").replace(/^【[^】]*】\s*/, "").trim().slice(0, 30) || "新角色";
  return {
    id: crypto.randomUUID(),                                   // ← 91 前端生成
    name,
    categoryId: undefined,                                     // ← 一律进「未分类」
    aliases: [{ text: name, type: "本名" as const }],
    bio: b.slice(1).join("\n"),
    fields: {},
  };
});
update({ ...planning, characters: mode === "overwrite" ? fresh : [...(planning.characters ?? []), ...fresh] });
```

**批量建的坑（已被踩过并修好）**：`Writer.adoptNames`（`Writer.tsx:1508-1549`）注释明写——批量建多条必须**并进同一份 planning 只保存一次**，否则同轮渲染里后者覆盖前者。同时做**重名跳过**（`existing: Set<string>`，1513-1521）。

### 3.2 `Character.fields` 默认列名

```ts
// src/components/panels/CharactersPanel.tsx:25
export const DEFAULT_CHARACTER_COLUMNS = ["背景", "性格", "外貌", "其他"];

// 使用处
// src/components/panels/CharactersPanel.tsx:53
const columns = planning.characterColumns ?? DEFAULT_CHARACTER_COLUMNS;
// :54
const customColumns = columns.filter((c) => !DEFAULT_CHARACTER_COLUMNS.includes(c));
// :164 加自定义列
update({ ...planning, characterColumns: [...columns, name] });
// :672 删列
update({ ...planning, characterColumns: columns.filter((c) => c !== col) });
```

- 类型：`fields?: Record<string, string>`（`types.ts:151`），`characterColumns?: string[]`（`types.ts:253`）。
- 不在 `DEFAULT_CHARACTER_COLUMNS` 里的就是自定义列（`CharactersPanel.tsx:54,617`）。
- `characterColumns` 在 `OWNED_KEYS` 里（`planning.ts:15`），写作区可以写。
- `Character` 其余字段：`id / name / categoryId? / category_color?(旧) / aliases / bio? / fields? / mention_count?`（`types.ts:141-153`）。

### 3.3 `Setting.children` 无限层的现有 UI

**组件**：`src/components/panels/SettingsPanel.tsx`（588 行）。

**增删子设定的确切位置**

```ts
// SettingsPanel.tsx:132-156  新建（根 / 子统一入口）
function addSetting(categoryId?: string, parentId?: string) {
  const name = nextSettingName(all);
  if (parentId) {                                              // ← 子设定分支
    const parent = findSetting(roots, parentId);
    const inherited = parent ? effectiveCategoryId(parent, roots, categories) : undefined;
    const next: Setting = { id: uid(), name, categoryId: inherited, content: "" };
    update({ ...planning, settings: addSubSetting(roots, parentId, next) });   // ← 138
    setCollapsedSets(...); setSelectedId(next.id); setTab("set");
    return;
  }
  const cat = categoryId === UNCLASSIFIED_ID ? undefined
    : categoryId ?? (selected ? effectiveCategoryId(selected, roots, categories) : undefined);
  const next: Setting = { id: uid(), name, categoryId: cat, content: "" };
  update({ ...planning, settings: [...roots, next] });          // ← 153
  setSelectedId(next.id); setTab("set");
}

// SettingsPanel.tsx:225-229  右键菜单
const settingMenu = (s: Setting): MenuItem[] => [
  { key: "rename", label: "重命名", onClick: () => setRenaming({ kind: "set", id: s.id }) },
  { key: "sub",    label: "新建子设定", onClick: () => addSetting(undefined, s.id) },  // ← 227
  { key: "del",    label: "删除设定", danger: true, line: true, onClick: () => removeSet(s.id) },
];

// SettingsPanel.tsx:159-179  删除：整棵子树一起走，确认框点明连带几个
function removeSet(id: string) { ... update({ ...planning, settings: removeSetting(roots, id) }); }  // ← 175
```

**其它相关实现**：`patchSet`（108-117，改分类时 `setSettingCategoryDeep` 递归同步后代）、`matchesDeep`（105，搜索穿透任意层）、拖拽（231-260+，子设定仅同父兄弟间排序 `reorderChild` `roster.ts:168-179`），层级缩进渲染与折叠见 `collapsedSets`（83）与 `Setting` 递归渲染段。

**层级上限：没有**。`Setting.children` 是**真·无限层**（`types.ts:171-172` 注释「无限层，用户 2026-12-07 定」），与大纲 `OUTLINE_MAX_DEPTH = 5`、脑图 `MAX_DEPTH = 6` 都不同。

### 3.4 建角色 / 设定时 `id` 怎么生成

**前端生成，且有两处实现（同值不同名）**：

```ts
// src/roster.ts:9-11
export function uid() { return crypto.randomUUID(); }

// src/components/panels/shared.ts:5-7
export function uid() { return crypto.randomUUID(); }   // ← 与 roster 的重复定义
```

直接调用点：`Writer.tsx:1528`（角色）、`Writer.tsx:1537`（设定）、`ExtractPanel.tsx:91`（角色）、`MindMapWindow.tsx:439`（脑图）、`SettingsPanel.tsx:137,152`（设定）、`CharactersPanel.tsx:143`（分类）。

**证据链（为什么不是后端生成）**

- Rust 侧只有文档 / 卷 / 版本 / 标记这类**结构化实体**用 `store::new_id()`（`store.rs:397`，`Uuid::new_v4()`）；`planning_state.content` 是**一整段不透明 JSON**（`store.rs:1626-1631` 只做 `is_object` 校验 + `serde_json::to_string`），后端**从不解析 characters / settings 内部结构**。
- 因此 `id` 合法性无人校验；`valid_id()`（`store.rs:393-395`）只用于卷 / 章路径参数。

> ⚠️ 导入时如果沿用外部 id（xmind topic id 之类）会与 `uid` 概念混淆：脑图节点的 `data.uid` 由 simple-mind-map 用 `uuid v4` 生成（`utils/index.js:1013-1015`），**与资料 id 无关**。两类 id 不要互相复用。

---

## 4. AI 调用现状

### 4.1 `useAiState()` 返回值与 `available` 的确切条件

```ts
// src/api/ai.ts:12-19
export interface AiState {
  pluginEnabled: boolean;   // AI 插件是否启用
  hasKey: boolean;          // 是否已接入 API Key
  configured: boolean;      // 1.6.0 #2：接口地址 + 模型名都非空
}

// src/api/ai.ts:59-81
export function useAiState(): { state: AiState | null; available: boolean; tip: string } {
  ...
  return {
    state,
    available: Boolean(state?.pluginEnabled && state?.configured && state?.hasKey),   // ← 78
    tip: aiTip(state),
  };
}
```

**`available === false` 的三个具体条件（读代码，非猜测）**：

| 条件 | 判定依据 | 行 |
|---|---|---|
| `pluginEnabled === false` | `plugins.plugins?.ai !== false`，**没记录过按 true** | `ai.ts:33` |
| `configured === false` | `!(cfg.baseUrl?.trim() && cfg.model?.trim())`，即接口地址或模型名有一为空 | `ai.ts:36` |
| `hasKey === false` | `Boolean(cfg.hasKey)`；后端 `hasKey` = `!cfg.api_key.is_empty()` | `ai.ts:34`；`src-tauri/src/ai.rs:124` |

`state === null`（首帧未加载完）时 `available === false`（`Boolean(undefined)`）。

**tip 文案优先级**（`ai.ts:50-57`）：`!pluginEnabled` → 「AI 插件已停用…」；`!configured` → 「未配置模型，请到 设置 → AI 接入 添加模型」；`!hasKey` → 「接入 API 后可用」。

**刷新机制**：模块级 `cache`（`ai.ts:22`）+ `invalidateAiState()`（44-47）清缓存并 `emit("tw:ai-state")`；`useAiState` 里 `listen(TOPIC, read)`（70）重读。

### 4.2 现有 AI 入口的调用范式（两个实例，原文照贴）

**入口 A：提取章纲 —— `src/components/ExtractPanel.tsx:50-73`**

```ts
async function extract() {
  if (!available || busy || chosenIds.length === 0) return;
  setBusy(true); setMsg("");
  try {
    const context = await joinedText(projectId, chosenIds);        // 55 拼正文，默认上限 12000 字
    if (!context.trim()) { setMsg("所选章节还没有正文可提取"); return; }
    const prompt = tab === "outline"
      ? `请从下面内容中提取该章的章纲，每行一条，一句话概括本章核心（不要编号）。\n\n${context}`
      : `请从下面内容中提取出场角色的小传。每个角色一段：第一行写「姓名」，之后写身份、性格、动机。\n\n${context}`;
    const r = await aiChatAuto([                                    // 63
      { role: "system", content: "你是「故事编织者」的 AI 写作助手，回答用简体中文。" },
      { role: "user", content: prompt },
    ]);
    setResult(r.content || "（无返回内容）");                        // 67 原样进 textarea，用户可编辑
  } catch (e) {
    setMsg(`提取失败：${errText(e)}`);
  } finally { setBusy(false); }
}

// 保存时的解析（75-103）
const lines = result.split("\n").map((s) => s.trim()).filter(Boolean);
const body = lines.map(cleanNode).filter(Boolean).join("\n");        // cleanNode = 剥列表符号
const blocks = result.split(/\n\s*\n/).map(...);                     // 角色按空行分块
```

**入口 B：起名助手 —— `src/components/NamingPanel.tsx:91-116`**

```ts
const userPrompt =
  `请为我的作品生成 ${count} 个${label}，每个名字一行，不要编号、不要解释。` +
  (spec ? `\n风格与规格要求：${spec}` : "");
const r = await api.aiChat([
  { role: "system", content: "你是起名助手，回答用简体中文，只输出名字列表。" },
  { role: "user", content: userPrompt },
]);
const names = (r.content || "")
  .split("\n")
  .map((s) => s.replace(/^[\d\.\、\s]+/, "").trim())      // 105-108 正则剥编号
  .filter(Boolean);
setResults(names.slice(0, count));
```

**入口 C：左栏右键「提取章纲」—— `src/views/Writer.tsx:2044-2068`**

```ts
const r = await aiChatAuto([...]);
const lines = (r.content || "")
  .split("\n")
  .map((x) => x.replace(/^[-•·*▪◦\d.、\s]+/, "").trim())    // 2056-2059
  .filter(Boolean);
if (lines.length === 0) return showToast("AI 没有返回内容");
```

### 4.3 「没有 JSON mode 怎么保证结构化」——**答案是：不保证，从不要求 JSON**

**证据 1：请求体里根本没有 `response_format`**

```rust
// src-tauri/src/ai.rs:306-310
let mut payload = json!({
    "model": model,
    "messages": messages,
    "temperature": body["temperature"].as_f64().unwrap_or(0.7),
});
// 之后只可能追加 reasoning_effort / google.thinking_config（311-325）
```

全仓 grep `response_format` → **0 命中**；`max_tokens` 只出现在 `test_connection` 的 `1`（`ai.rs:254`）。

**证据 2：前端对 AI 输出从不 `JSON.parse`**

`grep -rn "JSON.parse" src/` 的 14 个命中全部是 `localStorage` / 本地配置 / Tiptap 文档，**没有一处解析 AI 返回**。（`src/aiModels.ts:51`、`src/App.tsx:53`、`src/components/AiPanel.tsx:53`、`src/views/Writer.tsx:392,407,525,1949` …）

**证据 3：也没有 ``` 代码围栏剥离**

`grep -rn '```' src/` 与 `grep -rn "fence|codeBlock|stripFence" src/` → **均 0 命中**。

**证据 4：结构化完全靠 prompt 约定 + 正则剥装饰 + 人肉编辑**

- prompt 里写「每行一条」「不要编号」「每个角色一段」「不要解释」（`ExtractPanel.tsx:60-62`、`NamingPanel.tsx:96-99`）。
- 解析只用 `cleanNode`（`shared.ts:78`：`t.replace(/^[-•·*▪◦\d.、\s]+/, "").trim()`）或等价正则（`NamingPanel.tsx:107`、`Writer.tsx:2058`）。
- **结果一律先进可编辑 `textarea`**（`ExtractPanel.tsx:163`、`ConsistencyPanel.tsx:138`、`ProofreadPanel.tsx`），由用户看过再点保存。
- **没有 fallback 重试**：解析出 0 条就只 `showToast("AI 没有返回内容")`（`Writer.tsx:2060`），不重试、不改 prompt。
- 唯一的「容错」是上下文截断：`joinedText(projectId, docIds, limit = 12000)`（`shared.ts:60`）逐篇拼到上限即停；一致性检查另设 `CONSISTENCY_LIMIT = 3000`（`ConsistencyPanel.tsx:13`）。

**统一的 AI 入口封装**

```ts
// src/api/client.ts:219-226
export async function aiChatAuto(messages) {
  if (!useThinkingModel()) return api.aiChat(messages);              // 本机开关 tw.ai.useThinking
  configCache ??= api.aiConfig();
  const cfg = await configCache.catch(() => null);
  return api.aiChat(messages, cfg?.thinkingModel || undefined);       // 换成思考模型
}
```

**返回值形状**：`{ content: string, usage: { prompt_tokens?, completion_tokens? } }`（`client.ts:160-165`）；后端 `ai.rs:339-353` 只取 `choices[0].message.content`，`usage` 原样透传，并本地累计 token。

### 4.4 AI 超时设置

| 项 | 值 | 位置 |
|---|---|---|
| `chat()` 的 HTTP 超时 | **无**（未设 `.timeout()`） | `ai.rs:326-332` |
| `test_connection()` 的超时 | **20 秒**（`.timeout(Duration::from_secs(20))`） | `ai.rs:261` |
| 客户端级默认超时 | **无**（`reqwest::blocking::Client::new()`） | `ai.rs:111` |
| 前端超时 | **无**（`invoke` 不带超时） | `client.ts:7-13` |

> ⚠️ **现有缺陷（供架构师判断是否顺手修）**：`chat()` 完全没有超时，网络层卡住时 `spawn_blocking` 线程会一直占着（`main.rs:22`），前端 `busy` 永远不落。若新功能一次要发多轮 AI（例如「整棵树逐层转角色」），必须自带超时或取消。

---

## 5. 文件选择与导入的现有范式

### 5.1 「导入文稿」入口与文件选择

**入口 1：书架（新建作品）** — `src/views/Bookshelf.tsx:338-358`

```ts
const MANUSCRIPT_FILTER = { name: "文稿", extensions: ["txt", "md", "markdown", "docx"] };  // :36-39

async function importManuscript() {
  setError(null);
  try {
    const picked = await open({                       // ← @tauri-apps/plugin-dialog 的同名 open
      directory: false,
      multiple: false,
      title: "选择要导入的文稿",
      filters: [MANUSCRIPT_FILTER],
    });
    if (typeof picked !== "string" || !picked) return;   // 取消 → null
    setBusy(true);
    const r = await api.importManuscript(picked);        // 350
    setNotice(`已导入《${r.title}》：拆成 ${r.chapters} 章，共 ${r.words} 字。`);
    refresh();
  } catch (e) { setError(errText(e)); }
  finally { setBusy(false); }
}
```

**入口 2：写作区工具栏（追加到本作品）** — `src/views/Writer.tsx:1191-1216`

```ts
const picked = await open({
  directory: false, multiple: false,
  title: "选择要导入的文稿",
  filters: [{ name: "文稿", extensions: ["txt", "md", "markdown", "docx"] }],
});
if (typeof picked !== "string" || !picked) return;
await flushSave();                                        // 1203 先落盘当前编辑，避免冲突
const current = details.documents.find((d) => d.id === currentDoc);
const groupId = current?.group_id ?? details.groups[0]?.id ?? null;   // 1205 归属优先级
const r = await api.importManuscriptInto(projectId, picked, groupId);
```

**范式总结（新功能应照抄）**

1. `import { open } from "@tauri-apps/plugin-dialog"`（`Bookshelf.tsx:2`、`Writer.tsx:4`）。
2. `open({ directory:false, multiple:false, title, filters:[{ name, extensions }] })` → 返回 **string 路径 或 null**。
3. 路径**字符串**直接进 `project_request` 的 body，**前端不读文件内容**。
4. 权限已在位：`src-tauri/capabilities/main.json` 的 `"dialog:default"`。
5. 有 `flushSave()` 先落盘的先例（`Writer.tsx:1203`），导入前建议照做。

### 5.2 后端 `import.rs` 签名与错误处理范式

```rust
// src-tauri/src/import.rs
pub struct Chapter { pub title: String, pub paragraphs: Vec<String> }            // :21-24
const TEXT_LIMIT: u64 = 64 * 1024 * 1024;                                        // :27

pub fn read_manuscript(path: &Path) -> Result<Vec<Chapter>>                      // :281
pub fn import_as_project(projects: &Path, path: &Path, kind: ProjectType,
                         title: Option<&str>) -> Result<Value>                   // :326
pub fn import_into_project(projects: &Path, id: &str, path: &Path,
                           group: Option<&str>) -> Result<Value>                 // :350
fn docx_lines(path: &Path) -> Result<Vec<String>>                                // :263
fn decode(bytes: &[u8]) -> String                                                // :138
fn split_chapters(lines: &[String], fallback_title: &str) -> Vec<Chapter>        // :109
pub fn is_chapter_heading(line: &str) -> bool                                    // :57
```

**错误处理范式（照抄即可）**

```rust
// 体积 / 空文件
let size = fs::metadata(path).map_err(|_| Error::Missing("要导入的文稿"))?.len();   // :282
if size == 0 { return Err(Error::Invalid("这个文稿是空文件")); }                    // :283
if size > TEXT_LIMIT { return Err(Error::Invalid("文稿超过 64 MB 上限")); }         // :284

// 后缀白名单 → 默认分支明确报错
_ => return Err(Error::Invalid("只支持 txt / md / docx 文稿")),                     // :293

// 语义为空也算失败
if chapters.iter().all(|c| c.paragraphs.is_empty()) {                              // :296
    return Err(Error::Invalid("这个文稿里没有可导入的正文"));
}

// zip 读取
let file = fs::File::open(path).map_err(|_| Error::Missing("要导入的文稿"))?;       // :264
let mut archive = ZipArchive::new(file).map_err(|_| Error::Invalid("这个 docx 文件无法读取"))?;  // :265
archive.by_name("word/document.xml").map_err(|_| Error::Invalid("这个 docx 缺少正文"))?  // :268-269
       .read_to_string(&mut xml).map_err(|_| Error::Invalid("这个 docx 的正文无法读取"))?;    // :270-271
```

`Error` 枚举见 `store.rs:43-66`，前端拿到的 `code` 映射见 `service::ServiceError::from`（`service.rs:22-36`）：`Invalid → "invalid"`、`Missing → "not_found"`、`Corrupt|Json → "corrupt"`。

**路由挂载**：`service.rs:233-246`

```rust
// 外部文稿导入：新建作品
("POST", ["import"]) => { ... crate::import::import_as_project(projects, file_path(body)?, kind, title) }
("POST", [id, "import"]) => {
    let group = group_id(body)?;
    crate::import::import_into_project(projects, id, file_path(body)?, group)
}
```

### 5.3 `zip` 依赖能否解 .xmind

```toml
# src-tauri/Cargo.toml:24
zip = { version = "9.9.0", default-features = false, features = ["deflate"] }
```

**能解，且已在生产路径验证过（docx 就是 zip）。依据：**

1. `Cargo.lock:5165-5182` 锁定 `zip 9.9.0`，依赖里有 `flate2`、`crc32fast`。
2. `zip 9.9.0` 的 `deflate` feature = `["deflate-zopfli", "deflate-flate2-zlib-rs"]`（`~/.cargo/registry/src/rsproxy.cn-*/zip-9.9.0/Cargo.toml:129-132`），即**解压走 flate2**（`deflate-flate2` 链，133-152）。`compression.rs` 里解压分派被 `#[cfg(feature = "_deflate-any")]` 保护（`compression.rs:29,111,154,202,324,347`），`deflate` 满足该条件。
3. 现有 `docx_lines`（`import.rs:263-273`）就是 `ZipArchive::new` + `by_name(...).read_to_string()`，**已经在解 deflate 压缩的 zip 条目**（Word 的 document.xml 默认就是 deflate）。docx 与 .xmind 同为「标准 zip + deflate」，机制完全一致。
4. .xmind 里要取的条目：新格式 `content.json`（JSON），旧格式 `content.xml`（XMind 8，XML）。两者都可 `read_to_string`。部分工具用 **store（不压缩）** 存条目，zip crate 同样支持（`compression.rs` 的 `Stored` 分支无需任何 feature）。

> **代价提示**：`default-features = false` 意味着**没有** `aes-crypto` / `bzip2` / `lzma` / `zstd` / `deflate64` / `time`。若遇到加密 xmind 或 `deflate64` 条目会解压失败——按现有范式映射成 `Error::Invalid("这个 xmind 文件无法读取")` 即可。
> 注意 `zip 9.9.0` 要求 `rust-version = 1.89`、`edition 2024`（`zip-9.9.0/Cargo.toml:17-19`），与 `src-tauri/Cargo.toml:4` 的 `edition = "2024"` 一致。

### 5.4 前端的 XML 解析能力

| 能力 | 结论 | 依据 |
|---|---|---|
| `DOMParser` | **项目内 0 处使用** | `grep -rn "DOMParser" src/` → 无 |
| `fast-xml-parser` | **未安装** | `package.json` 无此依赖 |
| `xml2js` | **未安装** | `package.json` 无此依赖 |
| `xml-js` | **node_modules 里有，但 package.json 未声明**（由 `simple-mind-map` 传递依赖提升到顶层，`node_modules/xml-js@1.6.11`） | `node -e` 版本查询 + `package-lock.json` 顶层条目 |
| `jszip` | **同上**：顶层有 `node_modules/jszip@3.10.2`，`package.json` 未声明 | 同上 |
| `mdast-util-from-markdown` | **同上**：顶层 `1.3.1`，`package.json` 未声明 | 同上 |
| 浏览器原生 DOMParser | **运行时可用**（WebView2 完整 DOM），但项目从未用过 | — |
| Rust 侧 XML 解析库 | **无**（`Cargo.toml` 无 `quick-xml` / `roxmltree`）；`import.rs` 是**手写标签扫描**（`remove_blocks` 196-216、`paragraph_text` 219-237、`extract_paragraphs` 240-261、`unescape` 158-193） | `src-tauri/Cargo.toml:10-32` |

### 5.5 ⭐ 关键机会：`simple-mind-map` 自带 xmind 解析器（但当前没接进来）

`node_modules/simple-mind-map/src/parse/xmind.js`（337 行）已实现完整解析：

```js
// src/parse/xmind.js:18-48
const parseXmindFile = (file, handleMultiCanvas) => new Promise((resolve, reject) => {
  JSZip.loadAsync(file).then(async zip => {                       // 20  JSZip 解 zip
    let jsonFile = zip.files['content.json']                      // 24  新格式
    let xmlFile  = zip.files['content.xml'] || zip.files['/content.xml']   // 25  旧格式(XMind 8)
    if (jsonFile) { ... transformXmind(json, zip.files, handleMultiCanvas) }
    else if (xmlFile) { let json = xmlConvert.xml2json(xml); content = transformOldXmind(json) }
    ...
  })
})
export default { parseXmindFile, transformXmind, transformOldXmind, transformToXmind }
```

- 输出正是本项目要的形状：`{ data: { text, note?, hyperlink?, tag? }, children: [] }`（`transformXmind` 63-121；`transformOldXmind` 125-220）。
- `transformXmind` 还处理多画布（`content.length > 1` 时回调 `handleMultiCanvas`，54-59）、备注 / 超链接 / 标签 / 图片 / 概要。
- 依赖 `jszip` + `xml-js`（`xmind.js:1-2`），两个包**已提升到 `node_modules` 顶层**。

**⚠️ 但它没有被挂到 `MindMap` 上**：

```js
// node_modules/simple-mind-map/index.js  —— 这是 package.json "module" / 本项目 Vite 实际解析的入口
// 全文 grep "xmind" → 0 命中：index.js 不设置 MindMap.xmind

// 只有 full.js 才挂：
// node_modules/simple-mind-map/full.js:29-30
MindMap.xmind = xmind
MindMap.markdown = markdown
```

（`dist/simpleMindMap.esm.js:83821-83822` 也有挂载，但 `package.json` 无 `exports` 字段、`module` 指向 `index.js`，所以 `import MindMap from "simple-mind-map"` 拿到的是**不带 `.xmind` 的 index.js**。）

**可直接采用的接入方式（任选）**

```ts
// 方式 A：直连解析模块（推荐，零额外依赖，不替换主包）
import xmind from "simple-mind-map/src/parse/xmind.js";
const tree = await xmind.parseXmindFile(file /* File | Blob | ArrayBuffer */);

// 方式 B：改用 full 入口（会把 MiniMap/Watermark/AssociativeLine/Formula 等一并注册，体积与行为变化较大）
import MindMap from "simple-mind-map/full.js";
```

`src/mindmap/simple-mind-map.d.ts` 目前只声明了主包与 7 个插件模块（1-34 行），**没有 `parse/xmind.js` 的声明**，用方式 A 需要补一条 `declare module`。

**`.mm` / `.opml` 呢？**

- `grep -rn "freemind|opml|OPML" node_modules/simple-mind-map/src/` → **0 命中**。
- 全仓 `grep -rn "opml|OPML" src/ src-tauri/src/` → **0 命中**。
- 结论：**这两个格式没有任何现成解析器**。工程上必须自己写：
  - `.opml`：`<opml><body><outline text="…">` 嵌套 `<outline>`；
  - `.mm`（FreeMind）：`<map><node TEXT="…">` 嵌套 `<node>`。
  - 两者都是**简单 XML**，前端可用原生 `DOMParser`（零依赖，`parseFromString(xml, "text/xml")`），或 Rust 侧加 `quick-xml`。

### 5.6 一个必须解决的缺口：**没有「读文件字节」的 IPC**

现有能拿文件内容的命令只有三个，全部不通用：

| 命令 / 路由 | 能力 | 限制 | 位置 |
|---|---|---|---|
| `save_export_file(path, data_url)` | **只写** | — | `main.rs:189-200` |
| `POST /image-preview { path }` | 读图片 → `data:image/...;base64,` | 仅 png/jpg/jpeg/webp/gif/bmp，≤ 20 MB | `service.rs:171-175` → `store.rs:478-494` |
| `POST /plugin-manifest { path }` | 读文本 → JSON | 仅 `read_to_string`，≤ 6 MB | `service.rs:142-152` |

`tauri-plugin-fs` **未安装**（`Cargo.toml`、`package.json`、`capabilities/main.json` 均无）。

**因此前端 JSZip 方案必须先补一个接口**，例如 `POST /read-file { path }` → `{ bytesBase64 }`（限制后缀 + 体积），或 `POST /import/mindmap { path, format }` → 直接在 Rust 侧解压 + 返回节点树 JSON（与 `import.rs` 现有风格一致，安全性更好）。

---

## 6. 交叉风险清单（新功能落地前必须决策）

| 风险 | 具体后果 | 依据 |
|---|---|---|
| **R1. 写错保存通道** | 在写作区用 `saveOwnedPlanning` 写 `mindmaps` → 被 `pick(OWNED_KEYS)` 过滤 → **静默丢失，无报错** | `planning.ts:12-21,49-54` |
| **R2. 循环保存** | 每张脑图 / 每章各调一次 `saveMindMaps` → N 次读-改-写整份 content，`Stale` 概率随 N 上升；`saveMerged` 只重试 4 次 | `planning.ts:34-45` |
| **R3. 20 字截断** | 导入节点标题 > 20 字时，**用户第一次编辑该图**就触发 `data_change` → 全树标题被砍到 20 字并 `setData` 回写；导入侧无法提前感知 | `MindMapWindow.tsx:52,307-327` |
| **R4. 6 层上限** | 外部脑图常有 7+ 层；`data_change` 不校验深度（只在 `createBtn` / `beforeShortcutRun` 拦），导入后能显示但用户不能再加下级，且 `depthOf` 计算会得到 >6 的值 | `MindMapWindow.tsx:51,287,298`；`createBtn.ts:14-19` |
| **R5. 8 MB 上限** | `planning_state.content` 序列化后 ≤ 8 MB 才准写；大 xmind（多说几百节点、带备注/图片）可能超限 → `Error::Invalid("资料超过 8 MB 上限")` | `store.rs:1629` |
| **R6. 大纲 5 层 / 500 兄弟** | `sanitizeTree` 硬截：深度 > 5 直接丢，每层最多 500 个子节点 | `outline.ts:48,51-62` |
| **R7. 建章必须逐个** | 无批量接口；每章一次 IPC + 一次 `Project::open`（读 project.json + 连 SQLite） | `service.rs:354-357`；`store.rs:780-790` |
| **R8. AI 无 JSON mode + 无超时** | 「AI 帮我把脑图整理成角色/设定」只能走「每行一条 + 正则剥符号 + 用户复核」，且请求可能永久挂起 | `ai.rs:306-310,111,326-332` |
| **R9. `image` 字段未处理** | xmind 解析器会尝试把节点图片转 data URL（`xmind.js:82` → `handleNodeImageFromXmind`），可能膨胀 data 体积，撞 R5 | `parse/xmind.js:62,120` |
| **R10. 前端 xml 依赖未声明** | 直接 `import "simple-mind-map/src/parse/xmind.js"` 会用到 `jszip` / `xml-js`，二者**只在锁文件里、不在 `package.json`**；重装 / `npm ci` 后若提升策略变化会炸 | `package.json:8-19`；`package-lock.json` 顶层条目 |
| **R11. `uid` 生成时机** | 导入的树若不自带 `data.uid`，靠库 `handleData` 补（`createUidForAppointNodes`）；若不自带 `richText`，靠 RichText 插件补。两者都只发生在**内存中的实例**，落盘要等首次编辑 | `index.js:181-191`；`RichText.js:786-796,837-865` |
| **R12. 双份 `uid()` 实现** | `roster.ts:9` 与 `panels/shared.ts:5` 同功能重复定义；新代码别再造第三份 | 同左 |

---

## 7. 明确「未找到」的项

| 问题 | 结论 |
|---|---|
| 前端是否用过 `DOMParser` | **未找到**（0 处） |
| `fast-xml-parser` / `xml2js` | **未安装** |
| OPML 解析器 | **未找到**（前后端均无任何 `opml` 字样） |
| FreeMind `.mm` 解析器 | **未找到**（`simple-mind-map` 也没有） |
| AI 请求里的 `response_format` / JSON mode | **未找到**（0 处） |
| AI 返回的 `JSON.parse` | **未找到**（0 处；14 处 `JSON.parse` 全是本地状态） |
| AI 输出的 ``` 代码围栏剥离 | **未找到**（0 处） |
| AI 结构化解析的 fallback / 重试 | **未找到**（解析为空只 toast） |
| `chat()` 的 HTTP 超时 | **未找到**（只有 `test_connection` 有 20s） |
| 批量建卷 / 建章接口 | **未找到**（只有逐个 + Rust 内部循环） |
| 通用「读文件字节」IPC | **未找到**（只有 `save_export_file` 写、`preview_image` 限图片、`plugin-manifest` 限 JSON） |
| `tauri-plugin-fs` | **未安装** |
| `MindMap.xmind`（主入口暴露） | **未找到**（只有 `full.js` 与 `dist/*.esm.js` 有） |
| `characterColumns` 的后端默认值 | **未找到**（纯前端默认：`CharactersPanel.tsx:25`） |
| 角色 / 设定的独立 REST 接口 | **未找到**（全走 `PUT /planning`） |
| 资料 id 的后端生成 | **未找到**（后端从不解析 content 内部，id 全前端生成） |

---

## 8. 建议的最小改动面（供架构师裁剪，不含实现）

1. **解析层**：新增 `src/mindmap/import.ts`（纯函数层）
   - `parseXmind(file): Promise<MindNode>` → 复用 `simple-mind-map/src/parse/xmind.js`；
   - `parseOpml(xml): MindNode` / `parseFreemind(xml): MindNode` → 原生 `DOMParser`；
   - 统一后处理：`clampDepth(tree, 6)` + `truncateText(tree, 20)`（**在入库前就裁**，绕开 R3/R4）+ `ensureUid(tree)` + 字符集清洗。
2. **传输层**：新增 `POST /projects/{id}/read-mindmap` 或 `POST /read-file`（`service.rs` 新路由 + `src/api/client.ts` 新方法），复用 `import.rs` 的 `fs::metadata` 体积校验与 `Error::Invalid` 文案风格。
3. **落盘层**：`src/api/planning.ts` 新增 `saveMindMapsAnd(projectId, patch)`（或让调用方把 `{ mindmaps }` 与其它键**一次**交给 `saveMerged`），**绝不在写作区用 `saveOwnedPlanning` 写脑图**（R1）。
4. **结构层（「转为大纲」）**：Rust 侧新增批量端点最省事；若坚持前端，必须顺序 `addGroup` → `addDocument` 且**一次** `saveOwnedPlanning` 写 `outline.chapters/groups`（R7/R2）。
5. **资料层（「转为角色 / 设定」）**：复用 `withNewCharacter` / `withNewSetting` / `addSubSetting`，`id` 用 `crypto.randomUUID()`，`categoryId: undefined`（进未分类），name 截 30 字，**批量合并成一次 `update`**（R12 反例：`Writer.adoptNames` 已给出正确写法）。
6. **AI 层（若做 AI 辅助归类）**：沿用「prompt 每行一条 + `cleanNode` 正则 + 结果先进可编辑框」范式，**不要**假设能拿到 JSON；并给 `chat()` 补超时（R8）。