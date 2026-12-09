// `undefined` 在 IPC 序列化时被静默丢弃 = 等同于删除那个键。
//
// ## 为什么要有这个脚本
//
// 架构师给 T03 定了 N5/N6 两条验收：`planning_state` 只动 `outline` 子树，
// 其余 7 个顶层键（含未知键）零差异。我验 `saveMerged` 的合并语义时发现一个陷阱：
//
//     const merged = { ...latest, characterColumns: undefined };
//     'characterColumns' in merged      // → true   ← JS 层面看起来还在
//     JSON.stringify(merged)            // → 键消失了
//
// **JS 层面的断言会被骗。** 而 Tauri IPC 走的就是 JSON 序列化（`invoke` 的参数与
// 返回值都过 serde_json），所以 `undefined` 到了后端就是「这个键不存在」，
// 后端 `{...}` 合并时该键被整体替换掉 —— 用户配过的自定义角色列凭空消失。
//
// 三件事让这个陷阱特别难发现：
//   ① 不报错
//   ② 真实库的 `planning_state` 顶层 8 键里**恰好没有** `characterColumns`，
//      所以在真实库上怎么测都测不出（丢的是本来就 undefined 的键）
//   ③ 只有「用户配过自定义角色列」的库会中招，而那种库测试手里没有
//
// ## 用法
//   node tests/verify-planning-merge-180.mjs
//
// 断言的是「走完 IPC 之后」的状态，不是「合并之后的 JS 对象」——
// 这个区别就是整个脚本存在的理由。
import assert from 'node:assert/strict';
import { test } from 'node:test';

/** 照抄 `src/api/planning.ts` 的 `saveMerged` 核心合并表达式 */
const merge = (latest, patch) => ({ ...(latest ?? {}), ...patch });

/** 模拟 Tauri IPC：参数与返回值都过 JSON（serde_json 的等价行为） */
const overIpc = (value) => JSON.parse(JSON.stringify(value));

/** 真实库的 `planning_state` 顶层键（架构师核过：8 个，无 characterColumns） */
const realState = {
  characters: [{ id: 'c1', name: '沈砚' }],
  characterCategories: [{ id: 'cat1', title: '主角' }],
  settings: [{ id: 's1', name: '钟楼' }],
  settingCategories: [{ id: 'sc1', title: '场景' }],
  outline: { groups: [], chapters: [], trees: {} },
  inspiration: [{ id: 'i1', title: '雨夜' }],
  typography: { fontFamily: 'serif' },
  mindmaps: [{ id: 'm1' }],
};

/** 用户配过自定义角色列的库 —— 真实库没有这个键，所以真实库上测不出丢数据 */
const stateWithColumns = { ...realState, characterColumns: [{ id: 'col1', title: '立场' }] };

/** 未来版本可能新增的未知键 —— 前端不认识，也必须原样保留 */
const stateWithUnknown = { ...stateWithColumns, futureKey: { deep: [1, 2, 3] } };

const TOUCHED = ['characters', 'characterCategories', 'settings',
  'settingCategories', 'inspiration', 'typography', 'mindmaps'];

test('正确写法：patch 只含 outline → 所有其它键逐字节保留（走完 IPC 后）', () => {
  const patch = { outline: { groups: [{ id: 'g1' }], chapters: [], trees: {} } };
  const wire = overIpc(merge(stateWithUnknown, patch));

  assert.deepEqual(wire.characterColumns, stateWithColumns.characterColumns);
  assert.deepEqual(wire.futureKey, stateWithUnknown.futureKey);
  for (const key of TOUCHED) {
    assert.deepEqual(wire[key], stateWithUnknown[key], `${key} 不该变`);
  }
  assert.deepEqual(wire.outline, patch.outline, 'outline 应被替换为新值');
});

test('陷阱：patch 里写 key: undefined → JS 层面还在，IPC 后消失', () => {
  const patch = { outline: { groups: [] }, characterColumns: undefined };
  const merged = merge(stateWithColumns, patch);

  // ① 如果只断言到这里，会被骗
  assert.ok('characterColumns' in merged, 'JS 对象里这个键确实还在');
  assert.equal(merged.characterColumns, undefined);

  // ② 走完 IPC 才是用户数据的实际命运
  const wire = overIpc(merged);
  assert.ok(!('characterColumns' in wire), 'IPC 之后键必须还在——实际没了，这就是 bug');
});

test('反例：整体替换 content → 7 个键全丢（架构师明令禁止的写法）', () => {
  const wire = overIpc({ outline: { groups: [] } });  // 只写了 outline
  for (const key of TOUCHED) {
    assert.ok(!(key in wire), `${key} 应当已经丢了（证明这个反例确实是灾难）`);
  }
  assert.ok(!('characterColumns' in wire));
});

test('null 与 undefined 不同：null 会被序列化并真实覆盖', () => {
  const patch = { outline: { groups: [] }, characterColumns: null };
  const wire = overIpc(merge(stateWithColumns, patch));
  // null 保留下来，会把原有数据覆盖成 null —— 比「消失」更糟，因为断言 `in` 会过
  assert.ok('characterColumns' in wire, 'null 会保留，键还在');
  assert.equal(wire.characterColumns, null, '但值已被清空');
});

test('真实库形状上，undefined 陷阱**测不出来**（这就是它危险的原因）', () => {
  // 真实库没有 characterColumns，patch 里写 `characterColumns: undefined`
  // 丢的是一个本来就 undefined 的键 —— N6 照样绿
  const patch = { outline: { groups: [] }, characterColumns: undefined };
  const wire = overIpc(merge(realState, patch));
  for (const key of TOUCHED) {
    assert.deepEqual(wire[key], realState[key], `${key} 一样没变 → 测试会误判为通过`);
  }
  assert.ok(!('characterColumns' in wire), '键本来就没有，丢了也看不出来');
});

test('正确写法的判据：patch 的键集合必须 ⊆ {outline}', () => {
  // 给 T02 的 `saveConversion` 用的一条不依赖具体数据的守卫
  const good = { outline: { groups: [] } };
  const bad = { outline: { groups: [] }, characterColumns: undefined };
  const onlyOutline = (patch) =>
    Object.keys(patch).every((key) => key === 'outline');

  assert.ok(onlyOutline(good), '只传 outline 是唯一安全形态');
  assert.ok(!onlyOutline(bad), '多传任何一个键都在扩大 undefined 陷阱的面');
});