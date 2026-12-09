// 剧本卡片的查找替换（1.5.0 A9 真修 / R3-a：本条 / 本卡两档）
//
// 为什么另起一个组件而不是给 FindReplace 加参数：
//   FindReplace 的匹配、计数、替换全部建立在「一个 editor」之上；剧本一场戏是
//   N 个独立实例，跨条目命中需要外层调度（切换实例 + 全局序号 + 逐实例替换）。
//   把它塞进 FindReplace 会让小说主链路（本处 / 本章 / 本卷 / 全书四档）跟着变复杂，
//   违反「小说主链路零回归」的约定。这里复用同一套 search.ts 匹配器与同一套 CSS 语言。

import { useMemo, useState } from "react";
import type { Editor } from "@tiptap/react";
import { buildMatcher, findMatchesInEditor, type SearchOptions } from "../search";

/** 一条存活实例（由 ScriptCard.allEditors() 按显示顺序给出） */
export interface ScriptEditorEntry {
  id: string;
  editor: Editor;
}

/** 跨条目命中：itemId 定位实例，from/to 是该实例内部的 PM 位置 */
interface CardHit {
  itemId: string;
  from: number;
  to: number;
}

type Scope = "item" | "card";

interface Props {
  /** 按显示顺序的全部存活实例 */
  entries: ScriptEditorEntry[];
  /** 当前焦点条目（无焦点时由卡片给出最后交互过的一条） */
  activeItemId: string | null;
  onClose: () => void;
}

const DEFAULT_OPTS: SearchOptions = { regex: false, caseSensitive: false, wholeWord: false };

/** 在一条实例里找命中；实例已销毁 / 结构异常时按无命中处理，绝不抛穿查找框 */
function hitsOf(entry: ScriptEditorEntry, query: string, opts: SearchOptions, from = 0): CardHit[] {
  try {
    if (entry.editor.isDestroyed) return [];
    return findMatchesInEditor(entry.editor, query, opts, from).map((m) => ({
      itemId: entry.id,
      from: m.from,
      to: m.to,
    }));
  } catch {
    return [];
  }
}

export default function ScriptFindReplace({ entries, activeItemId, onClose }: Props) {
  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");
  const [opts, setOpts] = useState<SearchOptions>(DEFAULT_OPTS);
  const [scope, setScope] = useState<Scope>("card");
  const [hits, setHits] = useState<CardHit[]>([]);
  const [index, setIndex] = useState(-1);
  const [advanced, setAdvanced] = useState(false);
  const [badRegex, setBadRegex] = useState(false);
  const [note, setNote] = useState("");

  const activeEntry = useMemo(
    () => entries.find((e) => e.id === activeItemId) ?? entries[0] ?? null,
    [entries, activeItemId],
  );

  /** 参与本次查找的实例：本条 = 焦点条目；本卡 = 全部（按显示顺序） */
  function scopeEntries(nextScope: Scope): ScriptEditorEntry[] {
    if (nextScope === "card") return entries;
    return activeEntry ? [activeEntry] : [];
  }

  function select(hit: CardHit) {
    const entry = entries.find((e) => e.id === hit.itemId);
    if (!entry || entry.editor.isDestroyed) return;
    try {
      entry.editor.chain().focus().setTextSelection({ from: hit.from, to: hit.to }).scrollIntoView().run();
    } catch {
      /* 位置失效（并发编辑）：跳过本次定位，不影响后续查找 */
    }
  }

  function runSearch(nextOpts: SearchOptions = opts, nextScope: Scope = scope, keepIndex = false) {
    setNote("");
    if (!query) {
      setHits([]);
      setIndex(-1);
      setBadRegex(false);
      return;
    }
    if (nextOpts.regex && !buildMatcher(query, nextOpts)) {
      setBadRegex(true);
      setHits([]);
      setIndex(-1);
      return;
    }
    setBadRegex(false);
    const list: CardHit[] = [];
    for (const entry of scopeEntries(nextScope)) {
      list.push(...hitsOf(entry, query, nextOpts));
    }
    setHits(list);
    if (list.length === 0) {
      setIndex(-1);
      return;
    }
    // 替换后重算：停在原序号（越界则回落到最后一处），不要每次都跳回第一处
    const at = keepIndex ? Math.min(Math.max(index, 0), list.length - 1) : 0;
    setIndex(at);
    select(list[at]);
  }

  function changeScope(next: Scope) {
    setScope(next);
    setHits([]);
    setIndex(-1);
    if (next === "item" && !activeEntry) setNote("还没有条目可以查找");
    if (query) runSearch(opts, next);
  }

  function toggle(key: keyof SearchOptions) {
    const next = { ...opts, [key]: !opts[key] };
    setOpts(next);
    runSearch(next);
  }

  function jump(delta: number) {
    if (hits.length === 0) return;
    const next = (index + delta + hits.length) % hits.length;
    setIndex(next);
    select(hits[next]);
  }

  function replaceCurrent() {
    if (index < 0 || index >= hits.length) return;
    const hit = hits[index];
    const entry = entries.find((e) => e.id === hit.itemId);
    if (!entry || entry.editor.isDestroyed) return;
    entry.editor.chain().focus().insertContentAt({ from: hit.from, to: hit.to }, replacement).run();
    runSearch(opts, scope, true);
  }

  /**
   * 全部替换：逐实例**单事务**倒序替换（一次 Ctrl+Z 撤回该条内的全部替换），
   * 与 1.5.0 C4 校对面板同口径；实例之间互相独立，各自一个撤销单位。
   */
  function replaceAll() {
    if (hits.length === 0) return;
    const byItem = new Map<string, CardHit[]>();
    for (const h of hits) {
      const arr = byItem.get(h.itemId) ?? [];
      arr.push(h);
      byItem.set(h.itemId, arr);
    }
    let done = 0;
    for (const [itemId, list] of byItem) {
      const entry = entries.find((e) => e.id === itemId);
      if (!entry || entry.editor.isDestroyed) continue;
      const ordered = [...list].sort((a, b) => b.from - a.from);
      entry.editor
        .chain()
        .focus()
        .command(({ tr }) => {
          for (const h of ordered) tr.insertText(replacement, h.from, h.to);
          return true;
        })
        .run();
      done += ordered.length;
    }
    setNote(`已替换 ${done} 处`);
    runSearch(opts, scope, true);
  }

  const scopeLabel = scope === "card" ? "本卡（整场）" : "本条";

  return (
    <div className="find-replace">
      <div className="fr-row">
        <input
          autoFocus
          value={query}
          placeholder="查找"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") runSearch();
            if (e.key === "Escape") onClose();
          }}
        />
        <button onClick={() => runSearch()}>查找</button>
      </div>
      {badRegex && <div className="fr-error">正则表达式无效</div>}
      <div className="fr-row">
        <input
          value={replacement}
          placeholder="替换为（留空=删除）"
          onChange={(e) => setReplacement(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && replaceCurrent()}
        />
        <button onClick={replaceCurrent} disabled={index < 0}>
          替换
        </button>
        <button onClick={replaceAll} disabled={hits.length === 0}>
          全部
        </button>
      </div>
      <div className="fr-row fr-nav">
        <button onClick={() => jump(-1)} disabled={hits.length === 0}>
          ◀ 上一个
        </button>
        <span className="fr-count">
          {hits.length > 0 ? `第 ${index + 1} 处 / 共 ${hits.length} 处` : "无匹配"}
        </span>
        <button onClick={() => jump(1)} disabled={hits.length === 0}>
          下一个 ▶
        </button>
        <button className="fr-more" onClick={() => setAdvanced(!advanced)}>
          {advanced ? "收起" : "更多"}
        </button>
      </div>
      {scope === "card" && hits.length > 0 && index >= 0 && (
        <div className="fr-hint">
          当前命中在第 {entries.findIndex((e) => e.id === hits[index]?.itemId) + 1} 条
        </div>
      )}
      {note && <div className="fr-hint">{note}</div>}
      {advanced && (
        <div className="fr-advanced">
          <label className="check-row">
            <input type="checkbox" checked={opts.regex} onChange={() => toggle("regex")} />
            正则表达式
          </label>
          <label className="check-row">
            <input type="checkbox" checked={opts.caseSensitive} onChange={() => toggle("caseSensitive")} />
            区分大小写
          </label>
          <label
            className="check-row"
            title="按词边界判断：英文 / 数字按单词边界；中文相邻汉字算同一个词，长句里大多搜不到。"
          >
            <input type="checkbox" checked={opts.wholeWord} onChange={() => toggle("wholeWord")} />
            全字匹配
          </label>
        </div>
      )}
      <div className="fr-row fr-foot">
        <select
          className="fr-scope-select"
          value={scope}
          onChange={(e) => changeScope(e.target.value as Scope)}
          title="查找范围"
        >
          <option value="item">本条</option>
          <option value="card">本卡（整场）</option>
        </select>
        <span className="fr-scope">范围：{scopeLabel}</span>
        <button onClick={onClose}>关闭</button>
      </div>
    </div>
  );
}