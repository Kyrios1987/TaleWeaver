// AI 助手（蓝图重做，2026-12-07；1.6.0 #11 起界面统一叫「AI 助手」，弃用旧名「妙笔」）
// 只保留自由提问；完善 / 生成 / 校对 / 起名 / 智能提取 / 作品内问答 / 批注建议全部移除。
// 一致性检查移到写作页顶栏（单独浮层）。
import { useEffect, useMemo, useRef, useState } from "react";
import { aiChatCancel, aiChatStream, api } from "../api/client";
import { useAiState } from "../api/ai";
import { activateAiModel, currentModelId, ensureAiModels, loadAiModels, type AiModelConfig } from "../aiModels";
import { errText } from "../errors";
import { onAskAi } from "../api/sync";
import { htmlToText, normalizeOutline } from "../outline";
import { joinedText } from "./panels/shared";
import type { AiContextBlock } from "../api/client";
import type { DocumentSummary, ManuscriptGroup, Marker, OutlineTreeNode, Planning } from "../types";

interface Props {
  /** 后端组装的写前上下文包（本章正文 / 上一章结尾 / 章纲 / 总纲 / 命中角色 / 命中设定）。
   *  1.8.3 起这是「始终在场」的底座，挂载内容叠加在它上面，不再互相顶掉。 */
  context?: string;
  /** 底座包的一句话概况（命中几个角色 / 几条设定 / 占了多少预算），只用于界面提示 */
  contextSummary?: string;
  /** 1.8.5：上下文包的块清单（含命中名单），摘要行可展开查看 */
  contextBlocks?: AiContextBlock[];
  projectId?: string;
  groups?: ManuscriptGroup[];
  documents?: DocumentSummary[];
  planning?: Planning;
  markers?: Marker[];
  currentDocId?: string | null;
}

interface Msg { role: "user" | "assistant"; content: string }
interface Chat { id: string; title: string; messages: Msg[]; updatedAt: number }
interface Mounted { id: string; label: string; text: string }

type MountTab = "chapters" | "outline" | "comments";

const HISTORY_KEY = "tw.ai.chatHistory";
const MAX_CHATS = 30;
const MAX_AGE_DAYS = 30;

/**
 * 1.8.4：四个预置动作。
 *
 * 点一下把**提示词模版**塞进输入框，而不是直接发出去——预设的价值是省掉
 * 「这句话该怎么问」的功夫，写多长、写哪段仍然是作者的决定。
 */
const PRESETS = [
  {
    label: "续写",
    text: "接着本章最后一段往下写 300 字左右。保持我的叙述视角和句法习惯，只往前推进情节，不要总结或复述前文。",
  },
  {
    label: "润色",
    text: "把下面这段润色一遍：保留原意和人物口吻，只调整语句节奏与用词，不添加新情节、不改设定。\n\n",
  },
  {
    label: "查设定",
    text: "只根据上面的人物与设定资料回答，资料里没有的就说「资料里没有」，不要编：",
  },
  {
    label: "续大纲",
    text: "顺着现有总纲与章纲的走向，给出接下来三章的分章纲：每章一句核心事件 + 两个爽点，与既有的人物设定保持一致。",
  },
];

/**
 * 1.8.5：按「这一章在书里的位置」换开头那个预设。
 *
 * 四个固定预设解决的是「同一件事怎么说」，但写第一章和写收尾要问的根本不是一回事：
 * 开篇要问钩子，中段要问阻滞，收尾要问伏笔和落点。判断只靠章在目录里的位置
 * （首章 / 末章 / 中间），不猜剧情——猜错了给的模版反而误导。
 */
type ChapterPhase = "opening" | "middle" | "ending" | "none";

const PHASE_PRESETS: Record<Exclude<ChapterPhase, "none">, { label: string; text: string }> = {
  opening: {
    label: "开篇钩子",
    text: "这是全书第一章。请只判断开头前三段：读者最可能在第几段想继续往下读，哪一句最容易让人划走？给出两个具体的改法，不要泛泛而谈「要更吸引人」。",
  },
  middle: {
    label: "我卡住了",
    text: "我卡在这一段了。先别给方案：只问我三个问题，帮我确认这一段真正要解决的是什么（人物的选择？信息的揭示？还是气氛）。问完再等我回答。",
  },
  ending: {
    label: "收尾检查",
    text: "这可能是本书的最后一章（或接近结尾）。请对照总纲检查三件事：主线是否收束、哪些伏笔还悬着、结尾该停在哪个画面上。只列清单，不要代我写。",
  },
};
const FULL_QUESTIONS = [
  "简述主角的成长经历",
  "列举下书中主要反派角色",
  "总结全书核心剧情与主要设定",
  "分析本书中哪些悬念还没有解决",
];
const CHAPTER_QUESTIONS = [  "详情总结本章爽点",
  "评价本章节中的情节和人物",
  "为本章起一个标题，要切合章节内容",
  "检查本章错别字、语病、语句不通顺的地方",
];

/**
 * 旧版（≤1.8.3）存在 localStorage 里的会话。
 *
 * 1.8.4 起正式存储是后端 library.db，这个函数只用于两件事：
 * ① 还没打开作品时（没有 projectId 可绑）的兜底；② 一次性迁移旧数据。
 */
function loadLegacyChats(): Chat[] {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]") as Chat[];
    const cutoff = Date.now() - MAX_AGE_DAYS * 24 * 3600 * 1000;
    return (Array.isArray(raw) ? raw : []).filter((c) => c && c.updatedAt >= cutoff).slice(0, MAX_CHATS);
  } catch {
    return [];
  }
}

/** 大纲树（含任意层级子节点）里是否存在批注标记 */
function hasComment(nodes: OutlineTreeNode[]): boolean {
  return nodes.some((n) => (n.marks ?? []).some((m) => m.type === "comment") || hasComment(n.children ?? []));
}

function saveChats(list: Chat[]) {
  localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, MAX_CHATS)));
}

export default function AiPanel({
  context,
  contextSummary,
  contextBlocks = [],
  projectId,
  groups = [],
  documents = [],
  planning,
  markers = [],
  currentDocId,
}: Props) {
  const [models, setModels] = useState<AiModelConfig[]>(() => loadAiModels());
  const [modelId, setModelId] = useState(() => currentModelId());
  const [chats, setChats] = useState<Chat[]>(() => loadLegacyChats());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  // 1.8.4：流式生成中的累积文本（空串 = 还没吐第一个字，界面上显示「思考中…」）
  const [streaming, setStreaming] = useState("");
  const streamIdRef = useRef<string | null>(null);
  const [tip, setTip] = useState("");
  // 1.8.5：正文右键送来的选段（挂成引用，发送时拼进用户消息）
  const [quote, setQuote] = useState<{ text: string; source: string } | null>(null);
  // 1.8.5：摘要行展开（列出这一问到底带了哪几个人、哪几条设定）
  const [showCtx, setShowCtx] = useState(false);
  // 1.8.5：历史面板的搜索与重命名（30 条攒下来标题全是「帮我想想这个…」，只能靠搜）
  const [chatQuery, setChatQuery] = useState("");
  // 搜索命中标题与全部消息内容：只想找「上次问到灯塔那回」时，标题往往帮不上忙
  // 1.8.5：这一章在目录里的位置（首章 / 末章 / 中间），决定开头那个预设问什么
  const chapterPhase: ChapterPhase = (() => {
    if (!currentDocId) return "none";
    const idx = documents.findIndex((d) => d.id === currentDocId);
    if (idx < 0) return "none";
    if (idx === 0) return "opening";
    if (idx === documents.length - 1) return "ending";
    return "middle";
  })();
  const visibleChats = (() => {
    const q = chatQuery.trim().toLowerCase();
    if (!q) return chats;
    return chats.filter((c) =>
      (c.title + " " + c.messages.map((m) => m.content).join(" ")).toLowerCase().includes(q),
    );
  })();
  const [renaming, setRenaming] = useState<{ id: string; draft: string } | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  // 1.5.0 C8：范围与「互联网」是同一件事，只留一个 state，避免两处不同步
  const [scope, setScope] = useState<"full" | "chapter" | "internet">("full");
  const internet = scope === "internet";
  const [showMount, setShowMount] = useState(false);
  const [mountTab, setMountTab] = useState<MountTab>("chapters");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [mounted, setMounted] = useState<Mounted[]>([]);
  const [mounting, setMounting] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const { available, tip: aiTip } = useAiState();

  useEffect(() => {
    void ensureAiModels().then((list) => {
      setModels(list);
      if (!currentModelId() && list.length) {
        setModelId(list[0].id);
        localStorage.setItem("tw.ai.defaultModel", list[0].id);
      }
    });
  }, []);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages, busy, streaming]);

  // 1.8.5：正文右键「发给 AI 助手」→ 这里挂成引用。事件是跨窗口的（面板可能开在独立窗），
  // 所以按 projectId 判归属：别的作品发来的不接。
  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    void onAskAi((r) => {
      if (!alive || !projectId || r.projectId !== projectId) return;
      setQuote({ text: r.text, source: r.source });
      setTip("已收到引用，接着写下你的问题就行。");
    }).then((fn) => {
      if (alive) off = fn;
      else fn();
    });
    return () => {
      alive = false;
      off?.();
    };
  }, [projectId]);

  // 1.8.4：会话跟书绑定。打开作品就把这本书的会话从库里读出来（以前只有 localStorage，
  // 换个浏览器/清一次缓存全没了）。读不到就当空列表——历史丢了不该挡住提问。
  useEffect(() => {
    if (!projectId) return;
    let alive = true;
    void (async () => {
      try {
        const rows = await api.aiChats(projectId);
        if (!alive) return;
        if (rows.length) {
          setChats(rows as Chat[]);
          return;
        }
        // 旧数据一次性迁移：搬进库成功后删掉 localStorage 的键，避免下次重复搬
        const legacy = loadLegacyChats();
        if (!legacy.length) return;
        for (const chat of legacy) {
          await api.saveAiChat(projectId, chat.id, { title: chat.title, messages: chat.messages });
        }
        localStorage.removeItem(HISTORY_KEY);
        const migrated = await api.aiChats(projectId);
        if (alive) setChats(migrated as Chat[]);
      } catch {
        /* 库还没建表 / 后端老版本：保持现状，不打扰用户 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [projectId]);

  const outline = useMemo(() => normalizeOutline(planning?.outline), [planning?.outline]);

  // 1.5.0 A11：正文批注的勾选 key 统一按「章 id + 同章内序号」。
  // 原来用 `${documentId}:${text}`，同一章里两条文字相同的批注会互相联动，且挂载时重复挂两份。
  const commentEntries = useMemo(
    () =>
      markers
        .map((m, index) => ({ m, index }))
        .filter(({ m }) => m.type === "comment")
        .map(({ m, index }) => ({ m, key: `${m.documentId}:${index}` })),
    [markers],
  );

  function newChat() {
    setActiveId(null);
    setMessages([]);
    setInput("");
    setShowHistory(false);
  }

  function openChat(id: string) {
    const hit = chats.find((c) => c.id === id);
    if (!hit) return;
    setActiveId(hit.id);
    setMessages(hit.messages);
    setShowHistory(false);
  }

  /** 1.8.5：改会话标题。落库失败就只回滚内存里的标题，并留一条提示 */
  async function commitRename() {
    const target = renaming;
    if (!target) return;
    const title = target.draft.trim().slice(0, 40);
    if (!title || !projectId) {
      setRenaming(null);
      return;
    }
    const before = chats;
    setChats(chats.map((c) => (c.id === target.id ? { ...c, title } : c)));
    setRenaming(null);
    try {
      await api.aiChatRename(projectId, target.id, title);
    } catch (e) {
      setChats(before);
      setTip(`改名失败：${errText(e)}`);
    }
  }
  /** 删除一条历史对话；删的是当前会话时一并清空对话区（1.5.0 C7） */
  function deleteChat(id: string) {
    const list = chats.filter((c) => c.id !== id);
    setChats(list);
    if (projectId) void api.deleteAiChat(projectId, id).catch(() => {});
    else saveChats(list);
    if (activeId === id) {
      setActiveId(null);
      setMessages([]);
    }
  }

  function record(next: Msg[]) {
    const id = activeId ?? crypto.randomUUID();
    const title = next.find((m) => m.role === "user")?.content.slice(0, 20) || "新对话";
    const chat: Chat = { id, title, messages: next, updatedAt: Date.now() };
    const list = [chat, ...chats.filter((c) => c.id !== id)].slice(0, MAX_CHATS);
    setChats(list);
    setActiveId(id);
    // 1.8.4：落库（跟书绑定）。写失败不该影响这次对话本身，所以只吞掉错误
    if (projectId) void api.saveAiChat(projectId, id, { title, messages: next }).catch(() => {});
    else saveChats(list);
  }

  /**
   * 上下文 = 后端上下文包（底座，始终在）+ 挂载内容（叠加）。
   *
   * 1.8.3 之前是互斥的：`if (mounted.length) … else if (context)` —— 一旦挂了章节正文，
   * 角色和设定整块被丢掉，问「这个人的背景是什么」就答不上来。现在两样都给。
   */
  async function buildContext(): Promise<string> {
    const parts: string[] = [];
    const base = context?.trim();
    // 后端上下文包自带「【块标题】」；独立窗退回全书正文时没有块标题，补一层
    if (base) parts.push(base.startsWith("【") ? base : `【当前作品上下文】\n${base}`);
    if (mounted.length) parts.push(...mounted.map((m) => `【${m.label}】\n${m.text}`));
    return parts.join("\n\n");
  }

  async function send(text: string) {
    const q = text.trim();
    // 1.8.5：只挂了引用、没敲问题，就按最常见的那句问
    const asked = q || (quote ? "这段写得怎么样？有没有哪里别扭？" : "");
    if (!asked || busy || !available) return;
    const quoted = quote;
    const body = quoted
      ? [
          `【引用 · ${quoted.source || "选段"}】`,
          ...quoted.text.split("\n").map((l) => `> ${l}`),
          "",
          asked,
        ].join("\n")
      : asked;
    const next: Msg[] = [...messages, { role: "user", content: body }];
    setMessages(next);
    setInput("");
    setQuote(null);
    setBusy(true);
    setTip("");
    setStreaming("");
    // 1.8.4：这一路流的身份。停止按钮拿它去打 aiChatCancel —— 只是打个标记，
    // 真正收尾在 Rust 的读循环里（已经推出去的字不会收回）。
    const id = crypto.randomUUID();
    streamIdRef.current = id;
    try {
      const ctx = await buildContext();
      const system = [
        "你是「故事编织者」的 AI 写作助手，用简体中文回答。",
        internet ? "回答时如接口支持，请联网核对最新信息；不支持联网就按现有知识回答。" : "",
        ctx ? `当前上下文：\n${ctx}` : "",
      ].filter(Boolean).join("\n\n");
      const r = await aiChatStream(
        id,
        { messages: [{ role: "system", content: system }, ...next] },
        (delta) => setStreaming((prev) => prev + delta),
      );
      // 停止也算「有结果」：半截答案照常进历史，只在提示里说明它被截断了
      const answer = r.content || (r.cancelled ? "（已停止）" : "（无返回内容）");
      const withAnswer: Msg[] = [...next, { role: "assistant" as const, content: answer }];
      setMessages(withAnswer);
      record(withAnswer);
      if (r.cancelled) setTip("已停止生成，以上为已收到的部分。");
      // 1.8.1 的老规矩：输出被上限截断要如实说，别让用户以为模型不行
      else if (r.finishReason === "length") setTip("回答触到输出上限被截断，可以让我接着写。");
    } catch (e) {
      setTip(`出错：${errText(e)}`);
    } finally {
      setBusy(false);
      setStreaming("");
      streamIdRef.current = null;
    }
  }

  async function changeModel(id: string) {
    setModelId(id);
    try {
      await activateAiModel(id);
      setTip("已切换模型");
    } catch (e) {
      setTip(`切换失败：${errText(e)}`);
    }
  }

  const togglePick = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  async function doMount() {
    if (!projectId || picked.size === 0) return;
    setMounting(true);
    const added: Mounted[] = [];
    try {
      if (mountTab === "chapters") {
        const ids = documents.filter((d) => picked.has(d.id)).map((d) => d.id);
        const text = await joinedText(projectId, ids);
        if (text.trim()) added.push({ id: "chapters", label: "挂载章节正文", text });
      } else if (mountTab === "outline") {
        for (const key of picked) {
          const body = key === "total" ? outline.total : key.startsWith("g:") ? outline.groups?.[key.slice(2)] : outline.chapters?.[key.slice(2)];
          const text = htmlToText(body ?? "");
          if (text.trim()) {
            const label = key === "total" ? "总纲" : key.startsWith("g:") ? groups.find((g) => g.id === key.slice(2))?.title ?? "卷纲" : documents.find((d) => d.id === key.slice(2))?.title ?? "章纲";
            added.push({ id: key, label, text });
          }
        }
      } else {
        // 同一章只取一次正文，多条批注共用（原来每条都请求一次）
        const sourceCache = new Map<string, string>();
        for (const { m, key } of commentEntries) {
          if (!picked.has(key)) continue;
          let source = sourceCache.get(m.documentId);
          if (source === undefined) {
            source = await joinedText(projectId, [m.documentId]);
            sourceCache.set(m.documentId, source);
          }
          added.push({ id: key, label: `${m.documentTitle}的批注`, text: `${m.note ?? m.text}\n\n【来源章节正文】\n${source}` });
        }
        // 大纲导图节点上的批注：连带整份大纲正文
        for (const [key, nodes] of Object.entries(outline.trees ?? {})) {
          const walk = (list: typeof nodes) => {
            for (const n of list) {
              if ((n.marks ?? []).some((x) => x.type === "comment") && picked.has(`outline:${n.id}`)) {
                const body = key === "total" ? outline.total : key.startsWith("g:") ? outline.groups?.[key.slice(2)] : outline.chapters?.[key.slice(2)];
                added.push({ id: `outline:${n.id}`, label: "大纲批注", text: `${n.text}\n${(n.marks ?? []).find((x) => x.type === "comment")?.text ?? ""}\n\n【来源大纲正文】\n${htmlToText(body ?? "")}` });
              }
              walk(n.children ?? []);
            }
          };
          walk(nodes);
        }
      }
      setMounted((prev) => [...prev.filter((m) => !added.some((a) => a.id === m.id)), ...added]);
      setShowMount(false);
      setPicked(new Set());
    } finally {
      setMounting(false);
    }
  }

  const questions = scope === "chapter" ? CHAPTER_QUESTIONS : FULL_QUESTIONS;

  return (
    <div className="mibi-panel">
      <div className="mibi-head">
        <select
          className="mibi-model"
          value={modelId}
          disabled={models.length === 0}
          onChange={(e) => void changeModel(e.target.value)}
          title={models.length === 0 ? "还没有模型，请到 设置 → AI 接入 添加" : "切换模型（在 设置 → AI 接入 里管理）"}
        >
          {models.length === 0 && <option value="">未配置模型 · 去设置添加</option>}
          {models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
        <span className="mibi-spacer" />
        <button className="mibi-icon" title="新建对话" onClick={newChat}>＋ 新建对话</button>
        <div className="mibi-history-wrap">
          <button className="mibi-icon" title="历史对话记录（保留 30 条 / 30 天）" onClick={() => setShowHistory((v) => !v)}>历史 ▾</button>
          {showHistory && (
            <div className="mibi-history">
              <input
                className="tw-input mibi-history-search"
                value={chatQuery}
                onChange={(e) => setChatQuery(e.target.value)}
                placeholder="搜标题或对话内容…"
              />
              {chats.length === 0 && <div className="empty-mini">还没有历史对话</div>}
              {chats.length > 0 && visibleChats.length === 0 && <div className="empty-mini">没搜到匹配的对话</div>}
              {visibleChats.map((c) => (
                <div key={c.id} className="mibi-history-item">
                  {renaming?.id === c.id ? (
                    <input
                      className="tw-input mibi-history-rename"
                      autoFocus
                      value={renaming.draft}
                      onChange={(e) => setRenaming({ id: c.id, draft: e.target.value })}
                      onBlur={() => void commitRename()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void commitRename();
                        if (e.key === "Escape") setRenaming(null);
                      }}
                    />
                  ) : (
                  <button
                    className="mibi-history-open"
                    onClick={() => openChat(c.id)}
                    onDoubleClick={() => setRenaming({ id: c.id, draft: c.title })}
                    title="双击改标题"
                  >
                    <span>{c.title}</span>
                    <small>{new Date(c.updatedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</small>
                  </button>
                  )}
                  {/* 1.5.0 C7：历史项可直接删除（悬停出现），删掉正在看的那条同时清空当前对话 */}
                  <button
                    className="mibi-history-del"
                    title="删除这条历史对话"
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteChat(c.id);
                    }}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {!available && <div className="mibi-note">{aiTip || "请到 顶栏「设置」→「AI 接入」添加模型并填写 API Key"}</div>}
      {tip && <div className="mibi-note">{tip}</div>}
      {(contextSummary || contextBlocks.length > 0) && (
        <div className="mibi-ctx">
          <button
            className="mibi-hint mibi-ctx-toggle"
            onClick={() => setShowCtx((v) => !v)}
            disabled={contextBlocks.length === 0}
            title={contextBlocks.length ? "展开看看这一问带了哪些资料" : undefined}
          >
            {contextBlocks.length > 0 && <span>{showCtx ? "▾" : "▸"}</span>}
            {contextSummary ?? "上下文"}
          </button>
          {showCtx && (
            <div className="mibi-ctxlist">
              {contextBlocks.map((b) => (
                <div key={b.id} className="mibi-ctxrow">
                  <div className="mibi-ctxrow-head">
                    <span className="mibi-ctxrow-title">{b.title}</span>
                    <span className="mibi-ctxrow-chars">{b.chars} 字</span>
                  </div>
                  {b.items.length > 0 && <div className="mibi-ctxrow-items">{b.items.join("、")}</div>}
                </div>
              ))}
              {contextBlocks.length === 0 && <div className="mibi-ctxrow-items">这一问还没攒出上下文。</div>}
            </div>
          )}
        </div>
      )}

      <div className="mibi-body" ref={listRef}>
        {messages.length === 0 && (
          <div className="mibi-welcome">
            <div>在下方输入想问的问题，或者试试：</div>
            <div className="mibi-scope">
              <button className={scope === "full" ? "active" : ""} onClick={() => setScope("full")}>全书</button>
              <button className={scope === "chapter" ? "active" : ""} onClick={() => setScope("chapter")}>本章</button>
              <button className={scope === "internet" ? "active" : ""} onClick={() => setScope("internet")}>互联网</button>
            </div>
            {/* 1.8.4 预置动作：填模版不直接发送，作者仍然决定写多长、写哪段 */}
            <div className="mibi-scope">
              {[...(chapterPhase === "none" ? [] : [PHASE_PRESETS[chapterPhase]]), ...PRESETS].map((p) => (
                <button key={p.label} title={p.text.slice(0, 60)} onClick={() => setInput(p.text)}>{p.label}</button>
              ))}
            </div>
            {scope !== "internet" && questions.map((q) => (
              <button key={q} className="mibi-question" onClick={() => void send(q)}>{q}</button>
            ))}
            {scope === "internet" && <div className="mibi-hint">互联网模式没有预置问题，直接输入你想查的内容。</div>}
          </div>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`mibi-msg ${m.role}`}>{m.content}</div>
        ))}
        {busy && <div className="mibi-msg assistant">{streaming || "思考中…"}</div>}
      </div>

      {mounted.length > 0 && (
        <div className="mibi-mounted">
          {mounted.map((m) => (
            <span key={m.id} title={m.text.slice(0, 200)}>
              {m.label}
              <button onClick={() => setMounted((prev) => prev.filter((x) => x.id !== m.id))}>✕</button>
            </span>
          ))}
        </div>
      )}

      <div className="mibi-inputbox">
        {/* 1.8.5：正文里右键「发给 AI 助手」送来的选段。只挂成引用、不自动发，
            也不覆盖正在敲的字——用户在下面接着写问题就行。 */}
        {quote && (
          <div className="mibi-quote" title={quote.text}>
            <span className="mibi-quote-src">{quote.source ? `引用 · ${quote.source}` : "引用选段"}</span>
            <span className="mibi-quote-text">{quote.text.replace(/\s+/g, " ").slice(0, 80)}</span>
            <button onClick={() => setQuote(null)} title="取消引用">✕</button>
          </div>
        )}
        <div className="mibi-tools">
          <button className={showMount ? "active" : ""} onClick={() => setShowMount((v) => !v)} disabled={!projectId}>📎 本书</button>
          <button className={internet ? "active" : ""} onClick={() => setScope(internet ? "full" : "internet")}>🌐 互联网</button>
          <span className="mibi-hint">内容由 AI 生成，仅供参考</span>
        </div>
        <div className="mibi-input-row">
          {/* 1.5.0 C7：多行输入。Enter 发送，Shift+Enter 换行；中文输入法组字期间的 Enter 不算发送 */}
          <textarea
            className="mibi-input"
            rows={2}
            value={input}
            placeholder="基于挂载内容提问（Enter 发送，Shift+Enter 换行）"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              void send(input);
            }}
          />
          {/* 1.8.4：生成中把发送键换成停止键——同位置替换，不给用户找按钮的负担 */}
          {busy ? (
            <button
              className="mibi-send"
              title="停止生成（已收到的内容保留）"
              onClick={() => {
                const id = streamIdRef.current;
                if (id) void aiChatCancel(id);
              }}
            >
              ■
            </button>
          ) : (
            <button className="mibi-send" disabled={!available || !input.trim()} onClick={() => void send(input)}>➤</button>
          )}
        </div>
      </div>

      {showMount && (
        <div className="mibi-mount">
          <div className="mibi-mount-head">
            <div className="mibi-mount-tabs">
              <button className={mountTab === "chapters" ? "active" : ""} onClick={() => { setMountTab("chapters"); setPicked(new Set()); }}>章节</button>
              <button className={mountTab === "outline" ? "active" : ""} onClick={() => { setMountTab("outline"); setPicked(new Set()); }}>大纲</button>
              <button className={mountTab === "comments" ? "active" : ""} onClick={() => { setMountTab("comments"); setPicked(new Set()); }}>批注</button>
            </div>
            <button className="mibi-mount-close" onClick={() => setShowMount(false)}>✕</button>
          </div>
          <div className="mibi-mount-list">
            {mountTab === "chapters" && (
              <>
                <div className="mibi-quick">
                  <button onClick={() => setPicked(new Set(documents.slice(-5).map((d) => d.id)))}>最新5章</button>
                  <button onClick={() => setPicked(new Set(documents.slice(-10).map((d) => d.id)))}>最新10章</button>
                  <button onClick={() => setPicked(new Set(currentDocId ? [currentDocId] : documents.map((d) => d.id)))}>{currentDocId ? "当前章" : "全部章节"}</button>
                </div>
                {groups.map((g) => (
                  <div key={g.id}>
                    <div className="mibi-mount-group">{g.title}</div>
                    {documents.filter((d) => d.group_id === g.id).map((d) => (
                      <label key={d.id}><input type="checkbox" checked={picked.has(d.id)} onChange={() => togglePick(d.id)} />{d.title}</label>
                    ))}
                  </div>
                ))}
                {documents.filter((d) => !groups.some((g) => g.id === d.group_id)).map((d) => (
                  <label key={d.id}><input type="checkbox" checked={picked.has(d.id)} onChange={() => togglePick(d.id)} />{d.title}</label>
                ))}
              </>
            )}
            {mountTab === "outline" && (
              <>
                <label><input type="checkbox" checked={picked.has("total")} onChange={() => togglePick("total")} />总纲</label>
                {groups.map((g) => <label key={g.id}><input type="checkbox" checked={picked.has(`g:${g.id}`)} onChange={() => togglePick(`g:${g.id}`)} />{g.title}（卷纲）</label>)}
                {documents.map((d) => <label key={d.id}><input type="checkbox" checked={picked.has(`c:${d.id}`)} onChange={() => togglePick(`c:${d.id}`)} />{d.title}（章纲）</label>)}
              </>
            )}
            {mountTab === "comments" && (
              <>
                {commentEntries.map(({ m, key }) => (
                  <label key={key}>
                    <input type="checkbox" checked={picked.has(key)} onChange={() => togglePick(key)} />
                    {m.documentTitle}：{String(m.note ?? m.text).slice(0, 24)}
                  </label>
                ))}
                {Object.entries(outline.trees ?? {}).flatMap(([, nodes]) => {
                  const out: { id: string; text: string }[] = [];
                  const walk = (list: typeof nodes) => {
                    for (const n of list) {
                      const c = (n.marks ?? []).find((x) => x.type === "comment");
                      if (c) out.push({ id: `outline:${n.id}`, text: `大纲：${n.text}（${c.text ?? ""}）` });
                      walk(n.children ?? []);
                    }
                  };
                  walk(nodes);
                  return out;
                }).map((c) => (
                  <label key={c.id}><input type="checkbox" checked={picked.has(c.id)} onChange={() => togglePick(c.id)} />{c.text}</label>
                ))}
                {commentEntries.length === 0 &&
                  !Object.values(outline.trees ?? {}).some((nodes) => hasComment(nodes)) && (
                    <div className="empty-mini">还没有批注</div>
                  )}
              </>
            )}
          </div>
          <div className="mibi-mount-foot">
            <button className="btn-primary" disabled={mounting || picked.size === 0} onClick={() => void doMount()}>{mounting ? "挂载中…" : "挂载"}</button>
          </div>
        </div>
      )}
    </div>
  );
}
