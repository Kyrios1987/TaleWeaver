import { useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/react";
import {
  buildMatcher,
  findMatchesInEditor,
  searchBook,
  type BookHit,
  type EditorMatch,
  type SearchOptions,
} from "../search";
import type { DocumentSummary } from "../types";

type Scope = "here" | "chapter" | "group" | "book";

const SCOPE_LABEL: Record<Scope, string> = {
  here: "本处往后",
  chapter: "本章",
  group: "本卷",
  book: "全书",
};

interface Props {
  editor: Editor;
  onClose: () => void;
  /** 跨章搜索需要：作品 id、章节列表、当前章；缺省时只保留「本处 / 本章」 */
  projectId?: string;
  documents?: DocumentSummary[];
  currentDoc?: string | null;
  /** 点跨章结果：交给写作区切章 + 定位第 nth 处 */
  onOpenHit?: (documentId: string, query: string, nth: number, opts: SearchOptions) => void;
}

export default function FindReplace({
  editor,
  onClose,
  projectId,
  documents,
  currentDoc,
  onOpenHit,
}: Props) {
  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");
  const [matches, setMatches] = useState<EditorMatch[]>([]);
  const [index, setIndex] = useState(-1);
  const [advanced, setAdvanced] = useState(false);
  const [opts, setOpts] = useState<SearchOptions>({
    regex: false,
    caseSensitive: false,
    wholeWord: false,
  });
  const [badRegex, setBadRegex] = useState(false);
  const [scope, setScope] = useState<Scope>("chapter");
  const [bookHits, setBookHits] = useState<BookHit[]>([]);
  const [busy, setBusy] = useState(false);
  // 请求令牌：只认最后一次搜索的结果
  const reqRef = useRef(0);

  const crossChapter = scope === "group" || scope === "book";
  const canCross = Boolean(projectId && documents && documents.length > 0 && onOpenHit);
  // 「本卷」需要先知道当前章属于哪一卷；当前章定位不到时这一档没有意义，直接禁用
  const canGroup = Boolean(
    canCross && currentDoc && (documents ?? []).some((d) => d.id === currentDoc),
  );
  useEffect(() => {
    if (scope === "group" && !canGroup) setScope("chapter");
  }, [scope, canGroup]);

  function select(m: EditorMatch) {
    editor.chain().focus().setTextSelection({ from: m.from, to: m.to }).scrollIntoView().run();
  }

  /**
   * 本卷 / 全书的候选章：本卷 = 当前章所属卷（含未归属）。
   * 必须吃 nextScope 参数——用组件 state `scope` 会读到切换前的旧值，
   * 导致「从全书切到本卷」时实际还在搜全书。
   */
  function scopeDocs(nextScope: Scope): DocumentSummary[] {
    const all = documents ?? [];
    if (nextScope === "book") return all;
    const cur = all.find((d) => d.id === currentDoc);
    // 找不到当前章（列表还没刷新等）就退化成全书，别只搜「未归属」那一撮
    if (!cur) return all;
    return all.filter((d) => (d.group_id ?? null) === (cur.group_id ?? null));
  }

  async function runSearch(nextOpts: SearchOptions = opts, nextScope: Scope = scope) {
    if (!query) {
      setMatches([]);
      setBookHits([]);
      setIndex(-1);
      setBadRegex(false);
      return;
    }
    if (nextOpts.regex && !buildMatcher(query, nextOpts)) {
      setBadRegex(true);
      setMatches([]);
      setBookHits([]);
      setIndex(-1);
      return;
    }
    setBadRegex(false);

    if (nextScope === "group" || nextScope === "book") {
      if (!projectId) return;
      setBusy(true);
      const my = ++reqRef.current;
      try {
        const hits = await searchBook(projectId, scopeDocs(nextScope), query, nextOpts);
        // 搜索期间改了词 / 改了范围就丢弃这次结果，避免旧结果盖掉新结果
        if (my !== reqRef.current) return;
        setBookHits(hits);
        setMatches([]);
        setIndex(-1);
      } finally {
        if (my === reqRef.current) setBusy(false);
      }
      return;
    }

    setBookHits([]);
    // 「本处」= 从当前选区往后，找不到再从头兜一圈
    const from = nextScope === "here" ? editor.state.selection.to : 0;
    let m = findMatchesInEditor(editor, query, nextOpts, from);
    if (m.length === 0 && from > 0) m = findMatchesInEditor(editor, query, nextOpts, 0);
    setMatches(m);
    setIndex(m.length > 0 ? 0 : -1);
    if (m.length > 0) select(m[0]);
  }

  function toggle(key: keyof SearchOptions) {
    const next = { ...opts, [key]: !opts[key] };
    setOpts(next);
    void runSearch(next);
  }

  function changeScope(next: Scope) {
    setScope(next);
    setBookHits([]);
    setMatches([]);
    setIndex(-1);
    if (query) void runSearch(opts, next);
  }

  function jump(delta: number) {
    if (matches.length === 0) return;
    const next = (index + delta + matches.length) % matches.length;
    setIndex(next);
    select(matches[next]);
  }

  function replaceCurrent() {
    if (crossChapter || index < 0 || index >= matches.length) return;
    const m = matches[index];
    editor.chain().focus().insertContentAt({ from: m.from, to: m.to }, replacement).run();
    void runSearch();
  }

  function replaceAll() {
    if (crossChapter || matches.length === 0) return;
    // 从后往前替换，避免位置偏移
    for (let i = matches.length - 1; i >= 0; i--) {
      const m = matches[i];
      editor.chain().focus().insertContentAt({ from: m.from, to: m.to }, replacement).run();
    }
    void runSearch();
  }

  return (
    <div className="find-replace">
      <div className="fr-row">
        <input
          autoFocus
          value={query}
          placeholder="查找"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void runSearch();
            if (e.key === "Escape") onClose();
          }}
        />
        <button onClick={() => void runSearch()}>查找</button>
      </div>
      {badRegex && <div className="fr-error">正则表达式无效</div>}
      <div className="fr-row">
        <input
          value={replacement}
          placeholder={crossChapter ? "跨章查找不支持替换（换到本章）" : "替换为（留空=删除）"}
          disabled={crossChapter}
          onChange={(e) => setReplacement(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && replaceCurrent()}
        />
        <button onClick={replaceCurrent} disabled={crossChapter || index < 0}>
          替换
        </button>
        <button onClick={replaceAll} disabled={crossChapter || matches.length === 0}>
          全部
        </button>
      </div>
      <div className="fr-row fr-nav">
        {crossChapter ? (
          <span className="fr-count">
            {busy
              ? "搜索中…"
              : bookHits.length > 0
                ? `${SCOPE_LABEL[scope]}命中 ${bookHits.length} 处`
                : "无匹配"}
          </span>
        ) : (
          <>
            <button onClick={() => jump(-1)} disabled={matches.length === 0}>
              ◀ 上一个
            </button>
            <span className="fr-count">
              {matches.length > 0 ? `第 ${index + 1} 处 / 共 ${matches.length} 处` : "无匹配"}
            </span>
            <button onClick={() => jump(1)} disabled={matches.length === 0}>
              下一个 ▶
            </button>
          </>
        )}
        <button className="fr-more" onClick={() => setAdvanced(!advanced)}>
          {advanced ? "收起" : "更多"}
        </button>
      </div>
      {crossChapter && bookHits.length > 0 && (
        <div className="fr-hits">
          {bookHits.map((h, i) => (
            <button
              key={`${h.documentId}-${h.nth}-${i}`}
              className="fr-hit"
              onClick={() => onOpenHit?.(h.documentId, query, h.nth, opts)}
            >
              <span className="fr-hit-title">{h.title}</span>
              <span className="fr-hit-text">
                {h.before}
                <mark>{h.match}</mark>
                {h.after}
              </span>
            </button>
          ))}
        </div>
      )}
      {advanced && (
        <div className="fr-advanced">
          <label className="check-row">
            <input type="checkbox" checked={opts.regex} onChange={() => toggle("regex")} />
            正则表达式
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={opts.caseSensitive}
              onChange={() => toggle("caseSensitive")}
            />
            区分大小写
          </label>
          <label
            className="check-row"
            title="按词边界判断：英文 / 数字按单词边界（夹在中文里也能命中，如「的AI模型」能搜到 AI）；中文相邻汉字算同一个词，所以「他说李明好」里搜不到「李明」。"
          >
            <input type="checkbox" checked={opts.wholeWord} onChange={() => toggle("wholeWord")} />
            全字匹配
          </label>
          {opts.wholeWord && (
            <div className="fr-hint">
              相邻汉字算同一个词，所以中文长句里大多搜不到；英文 / 数字按单词边界。
            </div>
          )}
        </div>
      )}
      <div className="fr-row fr-foot">
        <select
          className="fr-scope-select"
          value={scope}
          onChange={(e) => changeScope(e.target.value as Scope)}
          title="查找范围"
        >
          <option value="here">本处往后</option>
          <option value="chapter">本章</option>
          <option value="group" disabled={!canGroup} title={canGroup ? "" : "当前章未定位，无法确定所属卷"}>
            本卷
          </option>
          <option value="book" disabled={!canCross}>
            全书
          </option>
        </select>
        <span className="fr-scope">范围：{SCOPE_LABEL[scope]}</span>
        <button onClick={onClose}>关闭</button>
      </div>
    </div>
  );
}
