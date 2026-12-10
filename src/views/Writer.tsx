import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "../api/client";
import type { AiContextBlock, AiContextStats } from "../api/client";
import { docNodes, fromBackend, normalizeRuns, toBackend } from "../document";
import { HIGHLIGHT_KEYS, recoverPairInTransaction, type HighlightKey } from "../marks";
import {
  getAppearance,
  highlightColorOf,
  subscribeAppearance,
  type Appearance,
} from "../theme";
import type {
  Character,
  DocumentSummary,
  InspirationItem,
  Marker,
  ManuscriptGroup,
  Planning,
  ProjectDetails,
  ProjectType,
  Setting,
  RevisionSummary,
  Work,
} from "../types";
import type { Editor as EditorInstance } from "@tiptap/react";
import Editor, { type EditorHandle } from "../components/Editor";
import {
  StoryboardPicture,
  StoryboardDuration,
  readStoryboard,
  captionBlocks,
  writeStoryboard,
  EMPTY_STORYBOARD,
  type StoryboardData,
} from "../components/StoryboardCard";
import ExportModal from "../components/ExportModal";
import PreviewModal from "../components/PreviewModal";
import ScriptCard, { locateInCard, type ScriptCardHandle } from "../components/ScriptCard";
import {
  isScriptKind,
  readScriptCard,
  writeScriptCard,
  cardText,
  type ScriptCardData,
} from "../scriptcard";
import AiPanel from "../components/AiPanel";
import ProofreadPanel from "../components/ProofreadPanel";
import NamingPanel from "../components/NamingPanel";
import HelpPanel from "../components/HelpPanel";
import ReferencePanel from "../components/ReferencePanel";
import RailCustomizer, {
  loadRailConfig,
  type RailConfig,
  type RailItem,
} from "../components/RailCustomizer";
import { saveLastSession } from "../components/Onboarding";
import {
  CharactersPanel,
  SettingsPanel,
  InspirationPanel,
  HistoryPanel,
  OutlinePanel,
  joinedText,
  type LandKind,
} from "../components/panels";
import {
  ContextMenu,
  Icons,
  useContextMenu,
  type MenuItem,
} from "../components/panels/PanelKit";
import { errText } from "../errors";
import { widthKey } from "../components/panels/shared";
import LibraryLocationModal from "../components/LibraryLocationModal";
import ExtractPanel from "../components/ExtractPanel";
import ConsistencyPanel, { type ConsistencyScope } from "../components/ConsistencyPanel";
import { aiChatAuto } from "../api/client";
import { formatEditor } from "../editorTools";
import { openPanelWindow, openMindMapWindow, PANEL_TOOLS } from "../api/windows";
import { saveOwnedPlanning } from "../api/planning";
import { diffOwnedKeys } from "../api/planningKeys";
import {
  notifyChange,
  onDataChanged,
  onJump,
  onLandInspiration,
  onPanelRequest,
  requestAskAi,
} from "../api/sync";
import { useAiState, invalidateAiState } from "../api/ai";
// 顶栏与图标栏图标（lucide，ISC 许可）：线性 24×24，颜色跟随主题
import {
  AlignLeft,
  Bookmark,
  CircleCheck,
  CircleHelp,
  Columns2,
  Download,
  Eye,
  FileClock,
  Library,
  Lightbulb,
  ListTree,
  Maximize2,
  Network,
  Palette,
  PenLine,
  Redo2,
  Search,
  Settings,
  Settings2,
  ShieldCheck,
  Sparkles,
  SpellCheck,
  Trash2,
  Type,
  Undo2,
  Upload,
  User,
} from "lucide-react";
import { castCharacters, castSettings, uid, withCategories } from "../roster";
import { normalizeOutline, textToHtml } from "../outline";
import FontPanel from "../components/FontPanel";
import BackgroundPanel from "../components/BackgroundPanel";
import TbPop from "../components/TbPop";
import { getWritingSettings, subscribeWritingSettings } from "../writingSettings";
import { getShortcuts, normalizeEvent, subscribeShortcuts } from "../shortcuts";
import SettingsModal, { type SettingsTab } from "../components/SettingsModal";
import ComparePane, { type CompareChapter } from "../components/ComparePane";
import { applyTypography, normalizeTypography, type Typography } from "../theme";
import {
  DEFAULT_SEARCH_OPTIONS,
  findMatchesInEditor,
  searchBook,
  type BookHit,
  type SearchOptions,
} from "../search";

interface Props {
  projectId: string;
  initialDoc?: string | null;
  onClose: () => void;
  /** 多标签：当前标签是否在前台；后台实例保持挂载但不可见 */
  visible?: boolean;
  /** 标签栏用：有未落盘的改动 */
  onDirty?: (dirty: boolean) => void;
  /** 标签栏用：作品改名后同步标签名 */
  onTitle?: (title: string) => void;
  /** 标签栏关闭前先落盘，落完回调 */
  requestClose?: number;
  onCloseDone?: () => void;
  /**
   * 1.8.2 P1#6：主窗收到脑图窗的 `tw:open-settings` 后交下来的「打开设置到某页」请求。
   * 只有本标签在前台时才非 null——后台标签不该替当前作品弹设置窗。
   */
  settingsRequest?: { tab: SettingsTab; seq: number } | null;
  /** 消费掉上面的请求（主窗据此清空，避免切回该标签时又弹一次） */
  onSettingsRequestDone?: () => void;
}

// 图标栏（文档 02 第 6 节）：本体 6 个 + 插件 3 个；核心 4 个不可隐藏
const RAIL_ITEMS: RailItem[] = [
  { key: "proofread", label: "校对", icon: SpellCheck },
  { key: "history", label: "版本", icon: FileClock, locked: true },
  { key: "outline", label: "大纲", icon: ListTree, locked: true },
  { key: "characters", label: "角色", icon: User, locked: true },
  { key: "settings", label: "设定", icon: Bookmark, locked: true },
  { key: "inspiration", label: "灵感", icon: Lightbulb },
  { key: "reference", label: "资料库", icon: Library, plugin: true },
  { key: "ai", label: "AI 助手", icon: Sparkles, plugin: true },
  { key: "naming", label: "起名助手", icon: PenLine, plugin: true },
];

const BLUEPRINT_PANELS = ["outline", "characters", "settings"];
// 一致性检查的读盘上限（字）。这不是「送检上限」——送检按段落切段逐段跑，没有截断；
// 这里只是防止用户在书架上误选整本几十万字时把内存和请求量打爆。
const CONSISTENCY_READ_CAP = 400_000;
// 左树里「无归属」分类的折叠键（不是真实卷 id，只用于 localStorage 折叠记忆）
const UNGROUPED_TREE_ID = "__ungrouped__";

// 统计 Tiptap JSON 的非空白字符数（中文按字计）
function countText(value: unknown): number {
  let count = 0;
  // 1.5.0 P0：与 jsonToText 同一套兜底，畸形稿不再抛穿渲染树
  for (const block of docNodes(value)) {
    for (const run of normalizeRuns(block?.content)) {
      if (typeof run.text === "string") count += run.text.replace(/\s/g, "").length;
    }
  }
  return count;
}

/**
 * 1.3.0：稳定序列化（对象键按字典序），用于「编辑器初始化 onUpdate 与刚加载
 * 底稿是否同一份文档」的逐字段比对。JSON.stringify 对键序敏感，Tiptap 解析
 * 往返会重排 attrs 键序，直接 stringify 比对会把无改动误判为改动。
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(",")}}`;
}

// 提取后端文档为纯文本。
// 1.5.0 P0：走 docNodes / normalizeRuns 兜底 —— 畸形稿（nodes[].content 是字符串）
// 曾让这里 `.map is not a function` 抛穿整个渲染树，全窗白屏且无法自愈。
function jsonToText(value: unknown): string {
  return docNodes(value)
    .map((block) => normalizeRuns(block?.content).map((r) => r.text ?? "").join(""))
    .filter((l) => l.trim())
    .join("\n");
}

// 高亮色槽 key → 用户自定义名（外观变了由组件重画）
function highlightLabel(key: string, appearance: Appearance): string {
  return appearance.highlightNames[key as HighlightKey] ?? "";
}

// 高亮色槽 key → 当前主题下的底色（色板小圆点用）
function highlightDot(key: string, appearance: Appearance): string {
  if (!HIGHLIGHT_KEYS.includes(key as HighlightKey)) return "";
  return highlightColorOf(key as HighlightKey, appearance.mode).bg;
}

// 本地日期（YYYY-MM-DD）：写作天数按用户所在时区的自然日累计
function localDay(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// 作品类型 → 分组名称（小说=卷、影视=集、舞台=幕、动漫=集、短剧=无分组）
function groupLabel(type: ProjectType): string {
  switch (type) {
    case "novel": return "卷";
    case "film": return "集";
    case "stage": return "幕";
    case "animation": return "集";
    default: return "";
  }
}

// 作品类型 → 章节单位词（文档 06 第「作品层级」：小说=章、影视/舞台=场、短剧=集、动漫=分镜）
function docUnit(type: ProjectType): string {
  switch (type) {
    case "film": return "场";
    case "stage": return "场";
    case "short": return "集";
    case "animation": return "分镜";
    default: return "章";
  }
}

// 解析标题里的序号：兼容阿拉伯数字（第 12 章）与中文数字（第十二章）
const CN_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5,
  六: 6, 七: 7, 八: 8, 九: 9,
};

// 阿拉伯数字 → 中文数字（1~999，超出直接用阿拉伯数字）
// 用户 2026-12-06 定：默认标题统一中文数字写法 —— 第一章 / 第二章、第一卷 / 第二卷
function toChineseNumber(n: number): string {
  if (n <= 0) return "零";
  if (n >= 1000) return String(n);
  const d = "零一二三四五六七八九";
  if (n < 10) return d[n];
  if (n < 20) return "十" + (n % 10 ? d[n % 10] : "");
  if (n < 100) return d[Math.floor(n / 10)] + "十" + (n % 10 ? d[n % 10] : "");
  const rest = n % 100;
  let s = d[Math.floor(n / 100)] + "百";
  if (rest === 0) return s;
  if (rest < 10) return s + "零" + d[rest];
  s += d[Math.floor(rest / 10)] + "十";
  if (rest % 10) s += d[rest % 10];
  return s;
}

function parseNumber(raw: string): number | null {
  if (/^[0-9]+$/.test(raw)) return Number(raw);
  // 中文数字：支持到「九百九十九」，够章节号用
  let total = 0;
  let current = 0;
  for (const ch of raw) {
    if (ch in CN_DIGITS) {
      current = CN_DIGITS[ch];
    } else if (ch === "十") {
      total += (current || 1) * 10;
      current = 0;
    } else if (ch === "百") {
      total += (current || 1) * 100;
      current = 0;
    } else {
      return null;
    }
  }
  return total + current;
}

function parseChapterNumber(title: string, unit: string): number | null {
  // 单位：章 / 集 / 场 / 分镜（按当前作品类型精确匹配，避免误认上级前缀里的「第一卷/第一集」）
  // 标题可能带上级前缀（第一卷-第一章），取最后一个匹配
  const re = new RegExp(`第\\s*([0-9零〇一二两三四五六七八九十百]+)\\s*${unit}`, "g");
  let last: number | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(title)) !== null) last = parseNumber(m[1]);
  return last;
}

// 左树显示用：标题若以「所属分组名-」开头，去掉这截前缀（分组行已经写了上级名）
// 用户 2026-12-06 定：默认标题带上级前缀，但左树不重复显示；双击改名时仍是完整标题
function displayTitle(title: string, groupTitle?: string | null): string {
  if (!groupTitle) return title;
  const prefix = `${groupTitle}-`;
  return title.startsWith(prefix) ? title.slice(prefix.length) : title;
}

// 标题里的上级前缀跟着归属走：能认出旧前缀才替换；认不出（用户自定义名）就不动
function rewritePrefix(title: string, oldGroup: string | null, newGroup: string | null): string {
  if (!oldGroup) return title;
  const prefix = `${oldGroup}-`;
  if (!title.startsWith(prefix)) return title;
  const rest = title.slice(prefix.length);
  return newGroup ? `${newGroup}-${rest}` : rest;
}

// 分组（卷/集/幕）序号：兼容旧写法「卷 1」「集 2」与新写法「第一卷」「第二集」
function parseGroupNumber(title: string, label: string): number | null {
  if (!label) return null;
  const digits = "([0-9零〇一二两三四五六七八九十百]+)";
  // 新写法：第X卷 / 第 X 卷
  const lead = title.match(new RegExp(`^第\\s*${digits}\\s*${label}`));
  if (lead) return parseNumber(lead[1]);
  // 旧写法：卷 1 / 集 2
  const tail = title.match(new RegExp(`^${label}\\s*第?\\s*${digits}`));
  return tail ? parseNumber(tail[1]) : null;
}

export default function Writer({
  projectId,
  initialDoc,
  onClose,
  visible = true,
  onDirty,
  onTitle,
  requestClose,
  onCloseDone,
  settingsRequest,
  onSettingsRequestDone,
}: Props) {
  const [details, setDetails] = useState<ProjectDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activePanel, setActivePanel] = useState<string | null>(null);
  const [currentDoc, setCurrentDoc] = useState<string | null>(null);
  const [work, setWork] = useState<Work | null>(null);
  const [wordCount, setWordCount] = useState(0);
  const [planning, setPlanning] = useState<{ generation: number; content: Planning }>({
    generation: 0,
    content: {},
  });
  const [history, setHistory] = useState<RevisionSummary[]>([]);
  // 顶栏「字体」「背景」两个面板 + 全局设置弹窗
  const [showFont, setShowFont] = useState(false);
  const [showBg, setShowBg] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  // 设置弹窗从哪一页开（1.8.2 P1#6：跨窗「去设置」要直接落到 AI 接入页；顶栏齿轮回外观页）
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>("appearance");
  useEffect(() => {
    if (!settingsRequest) return;
    setSettingsInitialTab(settingsRequest.tab);
    setShowSettings(true);
    onSettingsRequestDone?.();
  }, [settingsRequest, onSettingsRequestDone]);
  const fontBtnRef = useRef<HTMLButtonElement>(null);
  const bgBtnRef = useRef<HTMLButtonElement>(null);
  const [fontAnchor, setFontAnchor] = useState<HTMLElement | null>(null);
  const [bgAnchor, setBgAnchor] = useState<HTMLElement | null>(null);
  const [toast, setToast] = useState<{ text: string; kind: "info" | "warning" } | null>(null);
  const [writing, setWriting] = useState(getWritingSettings);
  useEffect(() => subscribeWritingSettings(setWriting), []);
  // 顶栏按钮提示里的键位跟着用户改键走（1.5.0 A12）
  const [keys, setKeys] = useState(getShortcuts);
  useEffect(() => subscribeShortcuts(setKeys), []);
  // 作品库写不进去（路径失效 / 权限被收）时的常驻红色横幅；存盘恢复正常后自动消失
  const [libraryDown, setLibraryDown] = useState<string | null>(null);
  const [showLocation, setShowLocation] = useState(false);
  // 智能提取面板（右栏大纲「提取」入口）
  const [showExtract, setShowExtract] = useState(false);
  // 一致性检查浮层（顶栏入口）
  const [showConsistency, setShowConsistency] = useState(false);
  // 导出弹窗：可由工具栏（整本）或左栏右键（本章 / 本卷）打开
  const [exportReq, setExportReq] = useState<{ granularity: "whole" | "chapter" | "group"; groupId: string } | null>(null);
  // 左右侧栏互换（设置 → 界面）：图标栏 + 面板搬到左侧，章节树搬到右侧
  const [sidebarSwap, setSidebarSwap] = useState(
    () => localStorage.getItem("tw.sidebarSwap") === "1",
  );
  useEffect(() => {
    const sync = () => setSidebarSwap(localStorage.getItem("tw.sidebarSwap") === "1");
    window.addEventListener("storage", sync);
    window.addEventListener("tw:sidebar-swap", sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener("tw:sidebar-swap", sync);
    };
  }, []);

  // 左栏：宽度可拖（上限约屏宽 33%）、可一键收起；倒序显示照蓝本「更多」菜单
  const [leftOpen, setLeftOpen] = useState<boolean>(() => localStorage.getItem("tw.leftOpen") !== "0");
  const [leftWidth, setLeftWidth] = useState<number>(() => {
    const raw = Number(localStorage.getItem(widthKey("tw.leftWidth", sidebarSwap)));
    return Number.isFinite(raw) && raw >= 200 ? raw : 260;
  });
  const [reverse, setReverse] = useState<boolean>(() => localStorage.getItem("tw.leftReverse") === "1");
  // 右栏面板：宽度可拖（上限约屏宽 60%），按面板分别记忆
  const [panelWidths, setPanelWidths] = useState<Record<string, number>>(() => {
    try {
      const raw = JSON.parse(
        localStorage.getItem(widthKey("tw.panelWidths", sidebarSwap)) ?? "{}",
      ) as Record<string, unknown>;
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(raw)) if (typeof v === "number" && Number.isFinite(v) && v >= 240) out[k] = v;
      return out;
    } catch {
      return {};
    }
  });
  // 互换布局切换时，换成那一份宽度记忆（两种布局各调各的，互不冲掉）
  useEffect(() => {
    const raw = Number(localStorage.getItem(widthKey("tw.leftWidth", sidebarSwap)));
    setLeftWidth(Number.isFinite(raw) && raw >= 200 ? raw : 260);
    try {
      const stored = JSON.parse(
        localStorage.getItem(widthKey("tw.panelWidths", sidebarSwap)) ?? "{}",
      ) as Record<string, unknown>;
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(stored)) {
        if (typeof v === "number" && Number.isFinite(v) && v >= 240) out[k] = v;
      }
      setPanelWidths(out);
    } catch {
      setPanelWidths({});
    }
  }, [sidebarSwap]);

  // 分屏对照（文档 02 §7.2）：开关与对照章都存本机
  const [split, setSplit] = useState(() => localStorage.getItem("tw.split") === "1");
  const [splitDoc, setSplitDoc] = useState<string | null>(
    () => localStorage.getItem("tw.splitDoc") || null,
  );
  // 灵感箱（文档 02 §7.5）：全局捕捉浮层 + 落地选章弹窗
  const [captureOpen, setCaptureOpen] = useState(false);
  const [capText, setCapText] = useState("");
  const [capTags, setCapTags] = useState("");
  const [landTask, setLandTask] = useState<{ itemId: string; kind: LandKind } | null>(null);
  const [landDoc, setLandDoc] = useState<string | null>(null);
  // 查找替换跨章跳转：切到目标章后定位第 nth 处
  const [pendingLocate, setPendingLocate] = useState<
    { docId: string; query: string; nth: number; opts: SearchOptions } | null
  >(null);
  // 左栏「全书」搜索的正文命中（与查找替换共用 search.ts 底层）
  const [bookHits, setBookHits] = useState<BookHit[]>([]);
  const [bookSearching, setBookSearching] = useState(false);
  // 落地要换章时，等目标章加载完再插标记
  const [landAfterLoad, setLandAfterLoad] = useState<{ itemId: string; kind: LandKind; docId: string } | null>(null);
  // 右栏面板当前宽度：没拖过就用默认（大纲 / 角色 / 设定宽一些，其余 300）
  // 窄窗口时自动收窄，给中间编辑区留至少 EDITOR_MIN，否则编辑区会被挤成一条缝。
  const [winW, setWinW] = useState<number>(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWinW(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  // 分屏时编辑区要给对照栏留位（正文列 + 右栏各约 300），否则极端组合下正文只剩一条缝
  const EDITOR_MIN = split ? 620 : 360;
  const RAIL_W = 48;
  const panelMax = Math.max(240, winW - (leftOpen ? leftWidth : 0) - RAIL_W - EDITOR_MIN);
  const panelWidth = activePanel
    ? Math.max(240, Math.min(panelWidths[activePanel] ?? (BLUEPRINT_PANELS.includes(activePanel) ? 560 : 300), panelMax))
    : 0;

  /** 拖右栏面板左边缘调宽（往左拖变宽），松手时记住宽度 */
  function startPanelResize(e: ReactMouseEvent) {
    e.preventDefault();
    const key = activePanel;
    if (!key) return;
    const startX = e.clientX;
    const startW = panelWidth;
    const max = Math.max(240, Math.min(Math.round(window.innerWidth * 0.6), panelMax));
    const move = (ev: MouseEvent) => {
      // 互换后面板在左侧、手柄在它右边缘，拖动方向要反过来
      const dx = ev.clientX - startX;
      const next = Math.max(240, Math.min(startW + (sidebarSwap ? dx : -dx), max));
      setPanelWidths((prev) => ({ ...prev, [key]: next }));
    };
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      setPanelWidths((prev) => {
        try {
          localStorage.setItem(widthKey("tw.panelWidths", sidebarSwap), JSON.stringify(prev));
        } catch {
          /* 存不了就算了 */
        }
        return prev;
      });
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  }

  const treeMenu = useContextMenu();
  const [markers, setMarkers] = useState<Marker[]>([]);
  const [hlFilter, setHlFilter] = useState<string | null>(null);
  const [appearance, setAppearance] = useState<Appearance>(getAppearance);
  useEffect(() => subscribeAppearance(setAppearance), []);
  const [showFind, setShowFind] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // 新建卷弹窗：卷名 + 短纲要（文档 02 第 7.1 节，与大纲面板富文本双入口）
  const [newGroupModal, setNewGroupModal] = useState<{ name: string; outline: string } | null>(null);
  // 删除卷：卷内有章节时让用户选「一并删除」还是「只删卷、释放章节」（用户 2026-12-07 定）
  const [deleteGroup, setDeleteGroup] = useState<{ id: string; title: string; count: number; words: number } | null>(null);
  const [renaming, setRenaming] = useState<{ kind: "group" | "doc"; id: string } | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [treeQuery, setTreeQuery] = useState("");
  // 左树拖拽：正在拖的章节 id，以及当前悬停的放置目标
  const [dragDoc, setDragDoc] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [finalizeOpen, setFinalizeOpen] = useState(false);
  const [finalizeLabel, setFinalizeLabel] = useState("");
  const [railConfig, setRailConfig] = useState<RailConfig>(() => loadRailConfig(RAIL_ITEMS));
  const [showRailCustom, setShowRailCustom] = useState(false);
  // 动漫分镜（Cut）三栏里的分镜图与时长；说明栏仍由正文编辑器承担
  const [storyboard, setStoryboard] = useState<StoryboardData>(EMPTY_STORYBOARD);
  // 剧本卡片（影视 / 舞台 / 短剧）：一场一卡，卡内分条目
  const [card, setCard] = useState<ScriptCardData>({ meta: {}, items: [] });
  const [showPreview, setShowPreview] = useState(false);
  // 刚新建的卷/集/幕：下一次新建章/场默认进这个组（用户 2026-12-06 定）；切到别的章节就作废
  const [pendingGroup, setPendingGroup] = useState<string | null>(null);

  // 插件启用状态（文档 01 第 4 节：部件可选安装，可不装）
  const [pluginStates, setPluginStates] = useState<Record<string, boolean>>({});
  // 工作稿读取失败、后端已换成空白稿（文档 01 第 3.1 节「内容丢失自动补写保护」）
  const [recovered, setRecovered] = useState(false);
  // AI 是否可用：插件启用 + 已接入 API（AI 助手 / 提取章纲等入口统一置灰，提示走 aiTip）
  const { available: aiConnected, tip: aiTip } = useAiState();
  // 左树折叠状态：按作品记住（用户 2026-12-06 定），存在本机 localStorage
  const [collapsed, setCollapsed] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(`tw.treeCollapsed.${projectId}`);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
    } catch {
      return [];
    }
  });

  const generationRef = useRef(0);
  // 1.2.3：异步回调（防抖保存 / 切章收口）里要比对「此刻正在写哪一章」，
  // 不能信闭包捕获的旧 currentDoc。渲染期同步，回调读到的永远是最新值。
  const currentDocRef = useRef<string | null>(null);
  currentDocRef.current = currentDoc;
  // 1.2.3：在途 saveWork 的 Promise（防抖回调 / flushSave / 切章收口共用）。
  // 切章前必须等它落定，否则快速切回时 loadWork 会读到保存前的旧快照（S2）。
  const saveInFlightRef = useRef<Promise<unknown> | null>(null);
  // 1.2.3：切章序号。快速连点 A→B→C 时，先发起的切章在 await 之后发现
  // 序号已被更新的切章推进，就放弃自己的 setCurrentDoc，避免旧目标覆盖新目标。
  const switchSeqRef = useRef(0);
  // 1.2.3：当前章是否有未落盘改动。切章收口只在有改动时才补一笔保存，
  // 无改动切章不空推 generation（避免别窗被无谓 Stale）。
  const dirtyRef = useRef(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout>>();
  const planningGenRef = useRef(0);
  const planningSaveTimer = useRef<ReturnType<typeof setTimeout>>();
  const latestJsonRef = useRef<unknown>(null);
  // 1.3.0：最近一次从库加载的底稿快照。用于识别「编辑器重挂载时 Tiptap 对
  // 程序性 setContent 发的初始化 onUpdate」——与它逐字段一致的变更不是用户
  // 改动，不置脏、不排空推保存（scheduleSave 入口比对）。
  const latestLoadedJsonRef = useRef<unknown>(null);
  const storyboardRef = useRef<StoryboardData>(EMPTY_STORYBOARD);
  const captionRef = useRef<unknown[]>([]);
  const cardRef = useRef<ScriptCardData>({ meta: {}, items: [] });
  // 作品类型在 details 到达前就要用（读文档时判断走卡片还是编辑器）
  const typeRef = useRef<ProjectType | undefined>(undefined);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>();
  const editorRef = useRef<EditorHandle>(null);
  /** 剧本卡片句柄（1.5.0 A9 真修）：顶栏四键 / 定位 / 伏笔回收都经它拿实例 */
  const scriptRef = useRef<ScriptCardHandle>(null);
  const lastInputRef = useRef(Date.now());
  const sessionStartRef = useRef(Date.now());
  const endWarnedRef = useRef(false);

  /**
   * 统一取「当前可操作的编辑器」（1.5.0 A9 真修）。
   * 剧本一场戏是 N 个条目实例，取焦点条目；小说 / 分镜取正文实例。
   * 顶栏撤销 / 重做 / 灵感落地 / 伏笔回收全部经它，不再直接读 editorRef。
   */
  function activeEditor(): EditorInstance | null {
    if (isScriptKind(typeRef.current)) return scriptRef.current?.activeEditor() ?? null;
    return editorRef.current?.editor ?? null;
  }

  function showToast(text: string, kind: "info" | "warning" = "info") {
    setToast({ text, kind });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2000);
  }

  // 存盘失败时确认是不是作品库写不进去（路径失效 / 权限被收）。
  // 是则挂出常驻红色横幅，带「去修改作品库位置」入口；写得进去就只留控制台记录。
  async function reportSaveFailure(e: unknown, label: string) {
    console.error(label, e);
    if (libraryDown !== null) return; // 已经提示过，不重复查
    try {
      const loc = await api.libraryLocation();
      if (!loc.writable) setLibraryDown(loc.path);
    } catch {
      setLibraryDown("（无法读取作品库位置）");
    }
  }

  function refreshMarkers() {
    api.markers(projectId).then(setMarkers).catch(() => {});
  }

  // 插件启用状态（生成类右键入口要判断）
  useEffect(() => {
    api
      .pluginStates()
      .then((r) => setPluginStates(r.plugins))
      .catch(() => {});
  }, []);

  // 停用的插件：入口消失；若面板正开着就一并关掉，避免「无入口却开着」
  useEffect(() => {
    if (!activePanel) return;
    const item = RAIL_ITEMS.find((i) => i.key === activePanel);
    if (item?.plugin && pluginStates[activePanel] === false) setActivePanel(null);
  }, [activePanel, pluginStates]);

  /**
   * 1.5.0 B1：简洁档下被收起的入口，其面板不能继续挂着。
   * 原缺陷：图标栏按 uiLevel 过滤了按钮，面板渲染却不看 uiLevel →
   * 切到简洁档后面板还在，而关它的图标已经消失，用户再也关不掉。
   * 这里与图标栏用**同一套准入规则**，切档位时自动关掉不合规的面板。
   */
  const panelAllowed = useCallback(
    (key: string): boolean => {
      // 1.6.0 #6：助手是顶栏全局功能，不在图标栏 RAIL_ITEMS 里，
      // 不受档位/插件/图标栏隐藏影响，直接放行（B1 回归修复）。
      if (key === "help") return true;
      const item = RAIL_ITEMS.find((i) => i.key === key);
      if (!item) return false;
      if (railConfig.hidden.includes(key)) return false;
      if (item.plugin && pluginStates[key] === false) return false;
      return writing.uiLevel === "full" || Boolean(item.locked) || key === "history";
    },
    [railConfig.hidden, pluginStates, writing.uiLevel],
  );

  useEffect(() => {
    if (activePanel && !panelAllowed(activePanel)) setActivePanel(null);
  }, [activePanel, panelAllowed]);

  async function togglePlugin(key: string, enabled: boolean) {
    try {
      const r = await api.setPluginState(key, enabled);
      setPluginStates(r.plugins);
      // AI 插件开关变了：所有 AI 入口的置灰状态要跟着刷新
      invalidateAiState();
    } catch (e) {
      showToast(`插件开关失败：${errText(e)}`);
    }
  }

  useEffect(() => {
    api
      .projectDetails(projectId)
      .then((d) => {
        setDetails(d);
        onTitle?.(d.title);
        typeRef.current = d.type;
        // 「继续上次」优先回到记录的章节，否则取第一章
        const wanted = initialDoc && d.documents.some((x) => x.id === initialDoc) ? initialDoc : null;
        if (d.documents.length > 0) setCurrentDoc(wanted ?? d.documents[0].id);
      })
      .catch((e) => setError(errText(e)));
    api
      .loadPlanning(projectId)
      .then((p) => {
        const content = withCategories((p?.content as Planning) ?? {});
        planningGenRef.current = p?.generation ?? 0;
        setPlanning({ generation: p?.generation ?? 0, content });
      })
      .catch(() => setPlanning({ generation: 0, content: {} }));
    refreshMarkers();
  }, [projectId]);

  // 切到别的章节后，「刚新建的组」作废，新建章/场重新跟随当前章节所在的组
  useEffect(() => {
    setPendingGroup(null);
  }, [currentDoc]);

  // 实际编辑时长（用户 2026-12-06 定）：有操作才计，空闲 5 分钟自动暂停，每满 1 分钟上报后端
  useEffect(() => {
    const today = () => {
      const d = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    };
    const IDLE = 5 * 60 * 1000;
    let last = Date.now();
    let pending = 0; // 已活跃但还没上报的秒数
    const touch = () => {
      last = Date.now();
    };
    const events: (keyof WindowEventMap)[] = ["keydown", "mousedown", "wheel", "input"];
    events.forEach((name) => window.addEventListener(name, touch, { passive: true }));
    const timer = window.setInterval(() => {
      if (Date.now() - last > IDLE) return; // 空闲超过 5 分钟：暂停计时
      pending += 10;
      if (pending >= 60) {
        const minutes = Math.floor(pending / 60);
        pending -= minutes * 60;
        void api.addEditTime(projectId, today(), minutes).catch(() => {});
      }
    }, 10_000);
    return () => {
      events.forEach((name) => window.removeEventListener(name, touch));
      window.clearInterval(timer);
      const minutes = Math.floor(pending / 60);
      if (minutes > 0) void api.addEditTime(projectId, today(), minutes).catch(() => {});
    };
  }, [projectId]);

  // 码字统计悬浮窗已按用户要求删除（2026-12-07）：码字速率 / 码字时间的统计与广播一并撤掉，
  // 状态栏字数、码字计划、久坐与分章提醒不受影响。

  // 面板独立窗点「提及章节」/ 章纲下的标记 → 写作区回到那一章
  useEffect(() => {
    let un: (() => void) | undefined;
    void onJump((r) => {
      if (r.projectId !== projectId) return;
      void switchDoc(r.documentId);
    }).then((f) => {
      un = f;
    });
    return () => un?.();
  }, [projectId]);

  // 独立面板点「回到侧边栏」：主窗打开对应面板
  useEffect(() => {
    let un: (() => void) | undefined;
    void onPanelRequest((r) => {
      if (r.projectId !== projectId || !visible) return;
      setActivePanel(r.tool);
    }).then((f) => {
      un = f;
    });
    return () => un?.();
  }, [projectId, visible]);

  // 其它窗口（独立窗 / 悬浮窗）改了数据 → 实时刷新
  useEffect(() => {
    let un: (() => void) | undefined;
    void onDataChanged((e) => {
      if (e.projectId !== projectId) return;
      if (e.scope === "planning") {
        api
          .loadPlanning(projectId)
          .then((p) => {
            planningGenRef.current = p?.generation ?? 0;
            setPlanning({ generation: p?.generation ?? 0, content: withCategories((p?.content as Planning) ?? {}) });
          })
          .catch(() => {});
      } else if (e.scope === "structure" || e.scope === "history") {
        api.projectDetails(projectId).then(setDetails).catch(() => {});
        if (e.scope === "history" && currentDoc) {
          api.loadHistory(projectId, currentDoc).then((h) => setHistory(h ?? [])).catch(() => {});
        }
      } else if (e.scope === "document") {
        refreshMarkers();
      }
    }).then((f) => {
      un = f;
    });
    return () => un?.();
  }, [projectId, currentDoc]);

  // 折叠状态写回本机
  useEffect(() => {
    try {
      localStorage.setItem(`tw.treeCollapsed.${projectId}`, JSON.stringify(collapsed));
    } catch {
      /* 本机存储不可用时忽略：折叠状态只是体验项 */
    }
  }, [projectId, collapsed]);

  function toggleGroup(id: string) {
    setCollapsed((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  useEffect(() => {
    if (!currentDoc) return;
    setWork(null);
    // 旧章的版本列表留着会让「对比版本」拿旧版本 id 打新章（loadRevision 失败）
    setHistory([]);
    setRecovered(false);
    api
      .loadWork(projectId, currentDoc)
      .then((w) => {
        setWork(w);
        generationRef.current = w.generation;
        latestJsonRef.current = w.document;
        latestLoadedJsonRef.current = w.document;
        dirtyRef.current = false;
        // 1.3.0（FINDING-123-A 收口）：库中底稿即已保存态。切走再切回时旧章的
        // 标签红点只能由这里熄灭（switchDoc 补落盘的守卫只覆盖「旧章仍是当前章」）；
        // 异步回调期间用户已在同章打新字则不清，保住真未保存状态。
        if (currentDocRef.current === currentDoc) onDirty?.(false);
        setHistory(w.history ?? []);
        setWordCount(countText(w.document));
        // 工作稿读不出来、后端已换成空白稿：必须明确告诉作者（文档 01 第 3.1 节）
        setRecovered(w.recovery === true);
        // 分镜三栏：分镜图与时长从文档里拆出来，说明栏交给编辑器
        const sb = readStoryboard(w.document);
        storyboardRef.current = sb;
        setStoryboard(sb);
        captionRef.current = captionBlocks(w.document) as unknown[];
        // 剧本卡片：整份文档就是一张卡
        const kind = typeRef.current;
        if (isScriptKind(kind)) {
          const next = readScriptCard(w.document, kind);
          cardRef.current = next;
          setCard(next);
        }
      })
      .catch((e) => setError(errText(e)));
  }, [currentDoc, projectId]);

  // 切章时重置提醒状态（只跟章走：以前跟着 details 走，每敲一个字都会把
  // endWarnedRef 清掉，导致收尾提醒反复弹、久坐计时被一直重置）
  useEffect(() => {
    endWarnedRef.current = false;
    lastInputRef.current = Date.now();
    sessionStartRef.current = Date.now();
  }, [currentDoc]);

  // 记录「继续上次」会话
  useEffect(() => {
    if (!details || !currentDoc) return;
    saveLastSession({
      projectId,
      documentId: currentDoc,
      title: details.title,
      at: new Date().toISOString(),
    });
  }, [currentDoc, details, projectId]);

  // 久坐提醒：连续码字达到「设置 → 写作 → 久坐提醒」的分钟数（1.5.0 A1）。
  // 此前阈值与文案都写死 40 分钟，设置项是个假开关；现在读全局设置并随改随生效。
  const sitMinutes = writing.sitMinutes;
  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      if (now - sessionStartRef.current >= sitMinutes * 60 * 1000) {
        sessionStartRef.current = now;
        showToast(`连续码字 ${sitMinutes} 分钟，起来活动一下吧`);
      }
    }, 60 * 1000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sitMinutes]);

  // 收尾提醒：写到全局目标 − 500 字（目标本身不到 500 字就别提示）
  useEffect(() => {
    const goal = writing.targetWords;
    if (goal > 500 && wordCount >= goal - 500 && !endWarnedRef.current) {
      endWarnedRef.current = true;
      showToast(`已 ${wordCount} 字，建议开始收尾`, "warning");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wordCount, currentDoc]);

  // 左树章节行右侧的字数跟着当前章实时走（后端每次保存也会写 manuscript_counts，口径一致）
  function syncTreeCount(docId: string, count: number) {
    setDetails((prev) =>
      prev
        ? { ...prev, documents: prev.documents.map((d) => (d.id === docId ? { ...d, word_count: count } : d)) }
        : prev,
    );
  }

  // 排队保存一份后端文档（自动保存，400ms 防抖 —— 用户 2026-12-07 明确保持 400ms）
  function scheduleSave(backend: unknown) {
    const count = countText(backend);
    setWordCount(count);
    if (currentDoc) syncTreeCount(currentDoc, count);
    latestJsonRef.current = backend;
    // 1.3.0（FINDING-123-A 深层）：加载 effect setWork 后编辑器按 key 重挂载，
    // Tiptap 初始化（及 AutoPair / 自动标记等扩展的 onCreate 规整）会对程序性
    // 内容发一次 onUpdate——那不是用户改动。原实现无条件置脏点红，且用加载出的
    // 底稿排一笔 400ms 空推保存（generation 空转，别窗被无谓 Stale）。
    // 只在「未脏 + 与刚加载底稿逐字段一致」时忽略：dirtyRef 已为 true（用户已
    // 打新字）时不比对，改回原文也照常保存。比对用稳定序列化（对象键排序），
    // Tiptap 往返只是键序不同，不会误判为改动；文本 / marks / attrs 真变了
    // 一定不等，不会漏保存。
    if (
      !dirtyRef.current &&
      latestLoadedJsonRef.current != null &&
      stableStringify(backend) === stableStringify(latestLoadedJsonRef.current)
    ) {
      return;
    }
    dirtyRef.current = true;
    onDirty?.(true);
    clearTimeout(saveTimer.current);
    // 1.2.3 修复（g：快速切章丢字，主修）：400ms 防抖回调原来读的是共享的
    // generationRef / 闭包 currentDoc —— 定时器到期前若切到别章，加载 effect
    // 会把 generationRef 写成别章的值，回调拿「本章内容 + 别章 generation」
    // 去保存，被后端 Stale 拒绝，字真丢（QA S3 实锤）。改为排程时就把
    // {projectId, docId, generation, backend, day} 全部快照进闭包，回调只用
    // 快照，与之后的任何状态切换彻底解耦；成功后只有「快照章仍是当前章」
    // 才回写 generationRef（经实时 currentDocRef 比对，防串写别章版本号）。
    if (!currentDoc) return;
    const snapshot = {
      projectId,
      docId: currentDoc,
      generation: generationRef.current,
      backend,
      day: localDay(),
    };
    saveTimer.current = setTimeout(() => {
      saveInFlightRef.current = (async () => {
        const operationId = crypto.randomUUID();
        try {
          const result = await api.saveWork(
            snapshot.projectId,
            snapshot.docId,
            snapshot.generation,
            operationId,
            snapshot.backend,
            snapshot.day,
          );
          // 只有还停在快照章时才推进共享 generation；已切走就只完成本次
          // 落盘（内容已进库），别章的 generation 由别章自己的加载链路管理。
          if (
            currentDocRef.current === snapshot.docId &&
            snapshot.projectId === projectId
          ) {
            generationRef.current = result.generation;
            dirtyRef.current = false;
            onDirty?.(false);
          }
          setLibraryDown(null);
          refreshMarkers();
          notifyChange("document", snapshot.projectId);
        } catch (e) {
          void reportSaveFailure(e, "保存失败");
        }
      })();
    }, 400);
  }

  /**
   * 1.2.3（k：取稿出口 forceFlush，纵深防御）：ProseMirror 的 DOMObserver 用
   * MutationObserver（微任务）拾取 DOM 变更；若同一宏任务里先发生纯合成 DOM
   * 变更（无 trusted keydown / IME compositionend 包裹）再立刻定稿 / 取稿，
   * PM state 与 latestJsonRef 会停在旧稿。取稿出口先同步 forceFlush 一次，
   * 让 DOM 变更立即进 PM state（经 onUpdate → scheduleSave 刷新 latestJsonRef）。
   * forceFlush 不在 @tiptap/pm 的类型面上，窄化类型访问；编辑器不存在或
   * 内部结构变化时静默退回 latestJsonRef，绝不阻断保存 / 定稿主链路。
   * 注意必须传 forceFlush(true)：无参调用只在「flushSoon 定时器挂起」时
   * 才拾取（本构造里为 -1 直接空转）；true 才无条件 takeRecords + 读 DOM。
   */
  function flushEditorDom(): void {
    // 剧本一场戏 N 个实例，逐个拾取（1.5.0）
    const list: (EditorInstance | null)[] = isScriptKind(typeRef.current)
      ? (scriptRef.current?.allEditors() ?? []).map((e) => e.editor)
      : [editorRef.current?.editor ?? null];
    for (const item of list) {
      try {
        const ed = item as unknown as
          | { view?: { domObserver?: { forceFlush?: (always?: boolean) => void } } }
          | null
          | undefined;
        ed?.view?.domObserver?.forceFlush?.(true);
      } catch {
        /* DOM 观察器不可用：退回 latestJsonRef 既有路径，不阻断 */
      }
    }
  }

  /**
   * 1.2.3：切章统一收口。任何把 currentDoc 换到别章的入口都必须走这里：
   * ① forceFlush 编辑器 DOM（防合成变更未进 state）；
   * ② 快照旧章 {projectId, docId, generation, backend}；
   * ③ 作废在途防抖定时器；
   * ④ 用旧章快照同步落盘（不等 400ms），并等在途 saveWork 落定（防 S2 读旧快照）；
   * ⑤ 才 setCurrentDoc 切章。维护告诫：新增切章入口禁止直接 setCurrentDoc。
   */
  async function switchDoc(next: string | null): Promise<void> {
    if (next === currentDocRef.current) return;
    const seq = ++switchSeqRef.current;
    flushEditorDom();
    clearTimeout(saveTimer.current);
    const prevDoc = currentDocRef.current;
    // 先等已发出的在途 saveWork 落定（防抖刚到期 / 手动 flush 在途）：
    // ①防 S2 —— 切回 loadWork 读到保存前旧快照；②防并发双写 —— 落定后
    // generationRef 已推进，dirtyRef 已清，就不会再拿旧 generation 补一笔
    // 被 Stale 拒绝的冗余保存。
    try {
      await saveInFlightRef.current;
    } catch {
      /* 保存内部已自行报错，这里只等落定 */
    }
    if (seq !== switchSeqRef.current) return;
    // 旧章仍有未落盘草稿（防抖窗口内切章：定时器刚被作废，dirtyRef 为 true）：
    // 用旧章此刻的 generation 快照立即落盘。失败走既有报错链路（真冲突
    // Stale 属预期，不静默）。
    const prevJson = latestJsonRef.current;
    const prevGen = generationRef.current;
    if (prevDoc && dirtyRef.current && prevJson != null) {
      saveInFlightRef.current = (async () => {
        try {
          const result = await api.saveWork(
            projectId,
            prevDoc,
            prevGen,
            crypto.randomUUID(),
            prevJson,
            localDay(),
          );
          if (currentDocRef.current === prevDoc) {
            generationRef.current = result.generation;
          }
          dirtyRef.current = false;
          // 1.3.0（FINDING-123-A）：补落盘成功后同步熄灭标签红点。守卫与上面的
          // generation 回写一致——旧章仍是当前章才通知，防止误清别章红点；
          // 已切走时新章加载链路会重置 dirty，红点由新章状态决定。
          if (currentDocRef.current === prevDoc) onDirty?.(false);
          setLibraryDown(null);
          notifyChange("document", projectId);
        } catch (e) {
          void reportSaveFailure(e, "切章前落盘失败");
        }
      })();
      try {
        await saveInFlightRef.current;
      } catch {
        /* 同上，只等落定 */
      }
    }
    // 期间又有更新的切章发起：本次放弃，最后一次点击说了算
    if (seq !== switchSeqRef.current) return;
    setCurrentDoc(next);
  }

  function handleChange(json: unknown) {
    const now = Date.now();
    if (now - lastInputRef.current > 10 * 60 * 1000) sessionStartRef.current = now;
    lastInputRef.current = now;
    if (details?.type === "animation") {
      // 动漫分镜：编辑器只管「说明」栏，分镜图与时长一起拼回文档
      const blocks = (json as { content?: unknown[] })?.content;
      captionRef.current = Array.isArray(blocks) ? blocks : [];
      scheduleSave(writeStoryboard(currentDoc!, storyboardRef.current, captionRef.current as never));
      return;
    }
    scheduleSave(toBackend(json, currentDoc!));
  }

  // 分镜图 / 时长改动：与当前说明栏一起落盘
  function updateStoryboard(next: StoryboardData) {
    storyboardRef.current = next;
    setStoryboard(next);
    if (details?.type !== "animation") return;
    scheduleSave(writeStoryboard(currentDoc!, next, captionRef.current as never));
  }

  // 剧本卡片改动：整张卡重写落盘
  function updateCard(next: ScriptCardData) {
    cardRef.current = next;
    setCard(next);
    if (!isScriptKind(details?.type)) return;
    scheduleSave(writeScriptCard(currentDoc!, next));
  }

  // 立即落盘当前草稿（存草稿 / 定稿前 flush）
  async function flushSave(): Promise<boolean> {
    // 1.2.3（k）：取稿出口先同步拾取编辑器 DOM 变更，latestJsonRef 才是最新稿
    flushEditorDom();
    clearTimeout(saveTimer.current);
    // 等在途防抖保存落定：否则本次 flush 用的 generationRef 还是旧值，
    // 两笔 saveWork 并发，后一笔被 Stale 拒绝（定稿场景丢字的另一形态）
    try {
      await saveInFlightRef.current;
    } catch {
      /* 在途保存已自行报错，这里只等落定 */
    }
    if (latestJsonRef.current == null) return false;
    const docId = currentDocRef.current;
    if (!docId) return false;
    const gen = generationRef.current;
    try {
      saveInFlightRef.current = api.saveWork(
        projectId,
        docId,
        gen,
        crypto.randomUUID(),
        latestJsonRef.current,
        localDay(),
      );
      const result = (await saveInFlightRef.current) as { generation: number };
      // 期间已切章：只完成落盘，不把旧章 generation 串写进新章
      if (currentDocRef.current === docId) {
        generationRef.current = result.generation;
        dirtyRef.current = false;
        onDirty?.(false);
      }
      setLibraryDown(null);
      refreshMarkers();
      notifyChange("document", projectId);
      return true;
    } catch (e) {
      void reportSaveFailure(e, "落盘失败");
      return false;
    }
  }

  // 标签栏点关闭：先把当前草稿落盘，再通知外面卸载这个实例
  useEffect(() => {
    if (!requestClose) return;
    let alive = true;
    void flushSave().finally(() => {
      if (alive) onCloseDone?.();
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestClose]);

  // 定稿：flush 草稿 → 生成正式版本（版本名可自定义，留空用默认「正式版本」）
  async function finalize(label?: string): Promise<void> {
    if (!currentDoc) return;
    const docId = currentDoc;
    await flushSave();
    // flush 期间用户切了章：草稿已由 flush / 切章收口落盘，本次定稿作废，
    // 不拿旧章 id 配新章 generation 去 createRevision
    if (currentDocRef.current !== docId) return;
    try {
      const name = (label ?? "").trim() || "正式版本";
      const h = await api.createRevision(
        projectId,
        docId,
        generationRef.current,
        crypto.randomUUID(),
        name,
      );
      setHistory(h ?? []);
      setFinalizeOpen(false);
      setFinalizeLabel("");
      // 刷新详情，让左栏条目的「已定稿 ✓」点亮
      api.projectDetails(projectId).then(setDetails).catch(() => {});
      notifyChange("history", projectId);
      showToast("已定稿 ✓");
    } catch (e) {
      // 50 版上限这类业务提示要原样给用户（去掉「输入无效：」「（invalid）」外壳），
      // 别吞成「请重试」——规格要求逐字显示
      const msg = errText(e).replace(/^输入无效：/, "").replace(/（invalid）$/, "");
      showToast(msg || "定稿失败，请重试", "warning");
      console.error(e);
    }
  }

  // 打开定稿弹窗（工具栏 / 快捷键 / 版本面板统一走这里）
  function requestFinalize() {
    if (!currentDoc) return;
    setFinalizeLabel("");
    setFinalizeOpen(true);
  }

  // 新建章：默认「第X章/场/集/分镜」，前面带上所属上级（第一卷-第一章、第一集-第一场）
  // 用户 2026-12-06 定：中文数字；序号在**所属分组内**从 1 开始；默认名可随时改名
  // 归属优先级：刚新建的卷/集/幕 → 当前章所在的分组 → 最后一个分组（保证集→场是父子关系）
  async function newChapter(explicitGroup?: string) {
    if (!details) return;
    const unit = docUnit(details.type);
    const current = details.documents.find((d) => d.id === currentDoc);
    const pending =
      pendingGroup && details.groups.some((g) => g.id === pendingGroup) ? pendingGroup : null;
    const targetGroup =
      explicitGroup ?? pending ?? current?.group_id ?? details.groups[details.groups.length - 1]?.id ?? null;
    const group = details.groups.find((g) => g.id === targetGroup) ?? null;
    // 只数同一分组（同样没有分组的也算同一组）里的序号
    const maxNo = details.documents
      .filter((d) => (d.group_id ?? null) === targetGroup)
      .reduce((max, d) => Math.max(max, parseChapterNumber(d.title, unit) ?? 0), 0);
    const own = `第${toChineseNumber(maxNo + 1)}${unit}`;
    try {
      const doc = (await api.addDocument(
        projectId,
        group ? `${group.title}-${own}` : own,
        targetGroup ?? undefined,
      )) as { id: string };
      const d = await api.projectDetails(projectId);
      setDetails(d);
      if (doc?.id) void switchDoc(doc.id);
      notifyChange("structure", projectId);
    } catch (e) {
      showToast("新建章节失败");
      console.error(e);
    }
  }

  // 导入外部文稿到本作品：追加到当前章节所在的卷/集（没有分组则放进第一个）
  async function importManuscriptHere() {
    if (!details) return;
    try {
      const picked = await open({
        directory: false,
        multiple: false,
        title: "选择要导入的文稿",
        filters: [{ name: "文稿", extensions: ["txt", "md", "markdown", "docx"] }],
      });
      if (typeof picked !== "string" || !picked) return;
      // 先把当前编辑存掉，避免导入后与未保存内容冲突
      await flushSave();
      const current = details.documents.find((d) => d.id === currentDoc);
      const groupId = current?.group_id ?? details.groups[0]?.id ?? null;
      const r = await api.importManuscriptInto(projectId, picked, groupId);
      const d = await api.projectDetails(projectId);
      setDetails(d);
      if (r.firstDocument) void switchDoc(r.firstDocument);
      notifyChange("structure", projectId);
      showToast(`已导入 ${r.chapters} 章，共 ${r.words} 字`);
    } catch (e) {
      showToast("导入文稿失败");
      console.error(e);
    }
  }

  // 新建分组（卷/集/幕）：先弹窗填卷名与短纲要，再建分组并把短纲要写进卷纲（文档 02 第 7.1 节双入口）
  function newGroup() {
    if (!details) return;
    const label = groupLabel(details.type);
    if (!label) return;
    const maxNo = details.groups.reduce(
      (max, g) => Math.max(max, parseGroupNumber(g.title, label) ?? 0),
      0,
    );
    setNewGroupModal({ name: `第${toChineseNumber(maxNo + 1)}${label}`, outline: "" });
  }

  async function createGroupWithOutline() {
    if (!details || !newGroupModal) return;
    const label = groupLabel(details.type);
    const title = newGroupModal.name.trim();
    if (!title || !label) return;
    try {
      const created = (await api.addGroup(projectId, title)) as { id?: string };
      // 刚建的卷/集/幕 记为「当前分组」：紧接着新建的章/场进这里
      if (created?.id) {
        setPendingGroup(created.id);
        // 短纲要写进卷纲（同一份数据，大纲面板富文本可继续编辑）
        const brief = newGroupModal.outline.trim();
        if (brief) {
          const next = normalizeOutline(planning.content.outline);
          next.groups = { ...(next.groups ?? {}), [created.id]: textToHtml(brief) };
          updatePlanning({ ...planning.content, outline: next });
        }
      }
      const d = await api.projectDetails(projectId);
      setDetails(d);
      notifyChange("structure", projectId);
      setNewGroupModal(null);
    } catch (e) {
      showToast(`新建${label}失败`);
      console.error(e);
    }
  }

  // 拖拽移动章节：groupId 传目标分组（null = 移出分组），before 传插到哪个章节前面
  // 移动后标题里的上级前缀跟着改（只换前缀，用户自己写的后半段不动）
  async function moveDoc(docId: string, groupId: string | null, before: string | null) {
    if (!details) return;
    const doc = details.documents.find((d) => d.id === docId);
    const oldGroup = details.groups.find((g) => g.id === doc?.group_id)?.title ?? null;
    const newGroup = details.groups.find((g) => g.id === groupId)?.title ?? null;
    try {
      await api.moveDocument(projectId, docId, groupId, before);
      if (doc) {
        const next = rewritePrefix(doc.title, oldGroup, newGroup);
        if (next !== doc.title) {
          await api.updateDocument(projectId, docId, next, groupId ?? undefined);
        }
      }
      const d = await api.projectDetails(projectId);
      setDetails(d as ProjectDetails);
      notifyChange("structure", projectId);
    } catch (e) {
      showToast("移动章节失败");
      console.error(e);
    }
  }

  // 双击条目 → 内联改名
  function startRename(kind: "group" | "doc", id: string, current: string) {
    setRenaming({ kind, id });
    setRenameValue(current);
  }

  async function commitRename() {
    if (!renaming || !details) return;
    const title = renameValue.trim();
    setRenaming(null);
    if (!title) return;
    try {
      if (renaming.kind === "group") {
        const oldTitle = details.groups.find((g) => g.id === renaming.id)?.title ?? "";
        await api.renameGroup(projectId, renaming.id, title);
        // 分组改名：它下面章节标题里的上级前缀同步替换（只换前缀）
        const prefix = `${oldTitle}-`;
        if (oldTitle && oldTitle !== title) {
          for (const doc of details.documents.filter((d) => d.group_id === renaming.id)) {
            if (!doc.title.startsWith(prefix)) continue;
            await api.updateDocument(
              projectId,
              doc.id,
              `${title}-${doc.title.slice(prefix.length)}`,
              doc.group_id ?? undefined,
            );
          }
        }
      } else {
        const doc = details.documents.find((d) => d.id === renaming.id);
        await api.updateDocument(projectId, renaming.id, title, doc?.group_id ?? undefined);
      }
      const d = await api.projectDetails(projectId);
      setDetails(d);
      notifyChange("structure", projectId);
    } catch (e) {
      showToast("改名失败");
      console.error(e);
    }
  }

  // 删除当前章（二次确认）
  function requestDelete() {
    if (!details || details.documents.length <= 1) {
      showToast("至少保留一章");
      return;
    }
    setConfirmDelete(true);
  }

  async function confirmDeleteDoc() {
    if (!currentDoc) return;
    try {
      const d = await api.deleteDocument(projectId, currentDoc);
      setDetails(d);
      // 当前章已删除：在途防抖保存的目标章已不存在，必须作废（不能走
      // switchDoc —— 它会尝试给已删除的章补落盘）。这是唯一允许直接
      // setCurrentDoc 的例外：被删章没有「保住草稿」的语义。
      clearTimeout(saveTimer.current);
      dirtyRef.current = false;
      setCurrentDoc(d.documents.length > 0 ? d.documents[0].id : null);
      notifyChange("structure", projectId);
      setConfirmDelete(false);
      showToast("已删除");
    } catch (e) {
      showToast("删除失败");
      console.error(e);
    }
  }

  // 删除卷：mode = "delete" 连同章节一起删（不可恢复）；"release" 只删卷、章节变未归属
  async function runDeleteGroup(mode: "delete" | "release") {
    const target = deleteGroup;
    if (!target) return;
    try {
      const d = await api.deleteGroup(projectId, target.id, mode);
      setDetails(d);
      // 当前章被一起删掉 / 释放后仍存在，都要保证正文区指向还存在的章节
      if (currentDoc && !d.documents.some((x) => x.id === currentDoc)) {
        // 当前章随卷删除：同 confirmDeleteDoc，作废在途防抖后直接切换
        clearTimeout(saveTimer.current);
        dirtyRef.current = false;
        setCurrentDoc(d.documents[0]?.id ?? null);
      }
      notifyChange("structure", projectId);
      setDeleteGroup(null);
      showToast(mode === "delete" ? `已删除「${target.title}」及其 ${target.count} 章` : `已删除「${target.title}」，${target.count} 章已释放为未归属`);
    } catch (e) {
      showToast("删除失败");
      console.error(e);
    }
  }

  // 恢复某个版本为当前工作稿（调用方已二次确认）
  async function restoreRevision(revisionId: string, label: string): Promise<void> {
    if (!currentDoc) return;
    // 1.2.2 修复（恢复与自动保存竞态）：恢复会覆盖整个工作稿，任何在途的
    // 400ms 防抖保存都必须先作废 —— 否则快速恢复（打字后 <400ms 确认）时，
    // 定时器随后带着「改稿闭包内容」用恢复推进后的 generation 保存成功，
    // 落盘被反写；慢速恢复时定时器先落盘改稿，恢复拿旧 generation 被
    // 后端 Stale 拒绝（「恢复失败，请重试」）。清掉定时器后，本次恢复的
    // saveWork 若失败，latestJsonRef 仍是改稿内容，用户下一次编辑或关标签
    // flushSave 会把改稿正常落盘，不丢字。
    clearTimeout(saveTimer.current);
    // 1.2.3：在途 saveWork（防抖已发出 / 手动 flush）也要等落定，
    // 否则恢复拿到的 generationRef 是旧值，saveWork 被 Stale 拒绝
    try {
      await saveInFlightRef.current;
    } catch {
      /* 在途保存已自行报错，这里只等落定 */
    }
    try {
      const doc = await api.loadRevision(projectId, currentDoc, revisionId);
      const result = await api.saveWork(
        projectId,
        currentDoc,
        generationRef.current,
        crypto.randomUUID(),
        doc,
      );
      generationRef.current = result.generation;
      latestJsonRef.current = doc;
      dirtyRef.current = false;
      // 重新加载正文，让编辑器切到恢复后的内容
      const w = await api.loadWork(projectId, currentDoc);
      setWork(w);
      setHistory(w.history ?? []);
      const count = countText(w.document);
      setWordCount(count);
      syncTreeCount(currentDoc, count);
      refreshMarkers();
      showToast(`已恢复到「${label}」`);
    } catch (e) {
      showToast("恢复失败，请重试");
      console.error(e);
    }
  }

  // 全屏切换
  async function toggleFullscreen() {
    try {
      const win = getCurrentWindow();
      const cur = await win.isFullscreen();
      await win.setFullscreen(!cur);
    } catch (e) {
      console.error("全屏切换失败", e);
    }
  }

  // 快捷键：全部走可自定义映射（设置 → 快捷键）
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      // 后台标签不抢快捷键（多标签下每个实例都挂了 document 监听）
      if (!visible) return;
      const binding = normalizeEvent(e);
      if (!binding) return;
      const map = getShortcuts();
      const hit = (Object.keys(map) as (keyof typeof map)[]).find((k) => map[k] === binding);
      if (!hit) return;
      e.preventDefault();
      switch (hit) {
        case "help": setActivePanel((p) => (p === "help" ? null : "help")); break;
        case "showHelp": setActivePanel("help"); break;
        case "fullscreen": toggleFullscreen(); break;
        case "save":
          flushSave().then((ok) => showToast(ok ? "草稿已保存" : "没有需要保存的改动"));
          break;
        case "finalize": requestFinalize(); break;
        case "find": setShowFind(true); break;
        case "format": formatDocument(); break;
        case "outline": setActivePanel((p) => (p === "outline" ? null : "outline")); break;
        case "settings": setActivePanel((p) => (p === "settings" ? null : "settings")); break;
        case "newChapter": newChapter(); break;
        case "split": toggleSplit(); break;
        case "capture": setCaptureOpen(true); break;
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // 依赖保持最小：currentDoc/projectId 变化时重新绑定即可，避免 details 每次刷新都重绑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentDoc, projectId, visible]);

  // 作品级排版参数（文档 06 第 4.3 节）：读出来规范化后写进 CSS 变量，正文区与大纲编辑区共用
  const typography = useMemo(
    () => normalizeTypography(planning.content.typography),
    [planning.content.typography],
  );
  useEffect(() => {
    applyTypography(typography);
  }, [typography]);

  function setTypography(next: Typography) {
    updatePlanning({ ...planning.content, typography: next });
  }

  /**
   * 最新一份资料的同步镜像（1.5.0 C3）。
   * 批量回填（起名助手一次建多个）不能各自展开 planning.content 快照 ——
   * 同一轮渲染里后者会覆盖前者，只留下最后一个。
   */
  const planningRef = useRef<Planning>(planning.content);
  planningRef.current = planning.content;

  /**
   * 这一轮改动开始前「用户看到的那一版」（1.8.0）。
   * 落盘时拿它跟最后的 next 比，只提交真的变过的键 —— 否则「改一个角色字段」
   * 会顺带把内存里的旧大纲写回去，盖掉脑图窗刚转出来的新大纲（版本号不冲突，内容冲突）。
   */
  const planningBaseRef = useRef<Planning | null>(null);

  function updatePlanning(next: Planning) {
    if (planningBaseRef.current === null) planningBaseRef.current = planningRef.current;
    planningRef.current = next;
    setPlanning((s) => ({ ...s, content: next }));
    clearTimeout(planningSaveTimer.current);
    planningSaveTimer.current = setTimeout(async () => {
      const base = planningBaseRef.current;
      planningBaseRef.current = null;
      const patch = diffOwnedKeys(base, next);
      // 没实质变化就不写：既省一次落盘，也不给别人刚写的字段制造覆盖机会
      if (Object.keys(patch).length === 0) return;
      try {
        // 只写自己负责且真变过的键（角色 / 设定 / 大纲 / 灵感），脑图归脑图窗管
        const result = await saveOwnedPlanning(projectId, patch, base);
        planningGenRef.current = result.generation;
        notifyChange("planning", projectId);
      } catch (e) {
        void reportSaveFailure(e, "保存资料失败");
      }
    }, 400);
  }

  /**
   * 1.5.0 C3：起名助手结果一键建成角色 / 设定（与 AI 提取回填同一口径：进未分类、名字截 30 字）。
   *
   * 一次可建多条：全部并进**同一份** planning 再保存一次，避免逐条 updatePlanning
   * 各自展开旧快照互相覆盖（同章多埋坑那类坑）。重名跳过，不重复建。
   */
  const adoptNames = useCallback(
    (names: string[], kind: "character" | "setting") => {
      const clean = names.map((n) => n.trim().slice(0, 30)).filter(Boolean);
      if (clean.length === 0) return;
      const p = planningRef.current;
      const existing = new Set(
        (kind === "character" ? (p.characters ?? []).map((c) => c.name) : (p.settings ?? []).map((s) => s.name)),
      );
      const fresh: string[] = [];
      for (const n of clean) {
        if (existing.has(n)) continue;
        existing.add(n);
        fresh.push(n);
      }
      if (fresh.length === 0) {
        showToast("这些名字都已存在，未重复新建");
        return;
      }
      if (kind === "character") {
        const added: Character[] = fresh.map((name) => ({
          id: crypto.randomUUID(),
          name,
          categoryId: undefined,
          aliases: [{ text: name, type: "本名" as const }],
          fields: {},
        }));
        updatePlanning({ ...p, characters: [...(p.characters ?? []), ...added] });
      } else {
        const added: Setting[] = fresh.map((name) => ({
          id: crypto.randomUUID(),
          name,
          categoryId: undefined,
          children: [],
        }));
        updatePlanning({ ...p, settings: [...(p.settings ?? []), ...added] });
      }
      setActivePanel(kind === "character" ? "characters" : "settings");
      const skipped = clean.length - fresh.length;
      showToast(
        `已新建 ${fresh.length} 个${kind === "character" ? "角色" : "设定"}${skipped > 0 ? `（${skipped} 个重名已跳过）` : ""}`,
      );
    },
    // updatePlanning / showToast 是组件内稳定行为函数，随渲染重建不影响正确性
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // —— 编辑区右键菜单的回调 ——
  /**
   * 右键「新建角色」：把选中文字建成角色（1.4.0：一律进「未分类」），并切到角色面板。
   * 返回新条目 id：右键菜单先建条目拿 id、再给正文标记写 refId（设计 §2.5 方案 B）。
   */
  function addCharacterByName(name: string): string {
    const p = planning.content;
    const c: Character = {
      id: uid(),
      name: name.slice(0, 30),
      categoryId: undefined,
      aliases: [],
    };
    updatePlanning({ ...p, characters: [...(p.characters ?? []), c] });
    setActivePanel("characters");
    showToast(`已新建角色「${c.name}」`);
    return c.id;
  }

  /** 右键「新建设定」：同上，返回新条目 id 供正文标记 refId */
  function addSettingByName(name: string): string {
    const p = planning.content;
    const s: Setting = {
      id: uid(),
      name: name.slice(0, 30),
      categoryId: undefined,
      children: [],
    };
    updatePlanning({ ...p, settings: [...(p.settings ?? []), s] });
    setActivePanel("settings");
    showToast(`已新建设定「${s.name}」`);
    return s.id;
  }

  /** 右键「存入灵感箱」：选中文字直接落成一条灵感，并锚定到当前章 */
  function addInspiration(text: string, tags: string[] = []) {
    if (!text) return;
    const p = planning.content;
    const item: InspirationItem = {
      id: uid(),
      text,
      tags,
      anchor: currentDoc ? { document_id: currentDoc } : null,
      created_at: new Date().toISOString(),
    };
    updatePlanning({ ...p, inspiration: [item, ...(p.inspiration ?? [])] });
    showToast("已存入灵感箱");
  }

  /**
   * 1.8.5：把选中的正文投给 AI 助手。
   *
   * 只发事件、不在这里开面板——面板可能在另一个窗口（独立面板窗），也可能就挂在
   * 右栏。接收方（AiPanel）把内容挂成「引用」放进待发区，发不发、怎么问由用户决定。
   * 限长 2000 字：再长的选段已经不是「这句怎么样」而是「整章怎么样」，
   * 那种场景应该走面板里勾选章节的挂载，别用这段路。
   */
  function askAi(text: string) {
    const body = text.trim();
    if (!body) return;
    const title = details?.documents.find((d) => d.id === currentDocRef.current)?.title ?? "";
    requestAskAi({ projectId, text: body.slice(0, 2000), source: title });
    showToast("已发给 AI 助手");
  }

  // ===== 灵感落地（文档 02 §7.5，2026-12-07 定：先弹窗选章；名称取灵感首句 12 字）=====
  /** 灵感文字 → 名称：取第一个句号 / 问叹号 / 分号 / 换行之前，超过 12 字截断 */
  function landName(text: string) {
    const first = text.trim().split(/[。！？；!?;\n]/)[0] ?? "";
    return (first || text.trim()).slice(0, 12);
  }

  /** 关掉捕捉浮层时清空，避免下次打开残留上次没存完的内容 */
  function closeCapture() {
    setCaptureOpen(false);
    setCapText("");
    setCapTags("");
  }

  function saveCapture() {
    const t = capText.trim();
    if (!t) return;
    addInspiration(
      t,
      capTags
        .split(/[,，、\s]+/)
        .map((x) => x.trim())
        .filter(Boolean),
    );
    setCapText("");
    setCapTags("");
    setCaptureOpen(false);
  }

  /** 把标记插到当前编辑器末尾；返回是否真的插进去了（没插进去就不能删灵感） */
  function insertLandMark(item: InspirationItem, kind: LandKind): boolean {
    const ed = activeEditor();
    if (!ed) {
      showToast("这一种作品暂不支持落地成标记", "warning");
      return false;
    }
    const label = landName(item.text);
    const marks =
      kind === "foreshadow"
        ? [{ type: "foreshadow", attrs: { id: uid(), resolved: false } }]
        : kind === "comment"
          ? [{ type: "comment", attrs: { text: item.text.slice(0, 200) } }]
          : [{ type: "status", attrs: { text: label } }];
    return ed
      .chain()
      .focus("end")
      .insertContent({ type: "paragraph", content: [{ type: "text", text: label, marks }] })
      .run();
  }

  /**
   * 落地后把这条灵感从箱子里移除。
   * ⚠️ 不能和别的 updatePlanning 连着调：两者会用同一份 planning 快照展开，后一次覆盖前一次。
   * 需要同时改两处时，用一次 updatePlanning 合并写（见 runLand 的角色 / 设定分支）。
   */
  function finishLand(itemId: string) {
    const p = planning.content;
    updatePlanning({ ...p, inspiration: (p.inspiration ?? []).filter((i) => i.id !== itemId) });
  }

  function runLand(docId: string) {
    if (!landTask) return;
    const item = (planning.content.inspiration ?? []).find((i) => i.id === landTask.itemId);
    const kind = landTask.kind;
    setLandTask(null);
    if (!item) return;

    // 角色 / 设定：新建条目 + 移除灵感必须一次写完（两次 updatePlanning 会互相覆盖）
    if (kind === "character" || kind === "setting") {
      const p = planning.content;
      const name = landName(item.text);
      const rest = (p.inspiration ?? []).filter((i) => i.id !== item.id);
      if (kind === "character") {
        // 1.4.0（R3 拍板）：灵感落地也进「未分类」，用户手动整理分组
        const c: Character = { id: uid(), name, categoryId: undefined, aliases: [] };
        updatePlanning({ ...p, characters: [...(p.characters ?? []), c], inspiration: rest });
        setActivePanel("characters");
        showToast(`已新建角色「${c.name}」`);
      } else {
        const s: Setting = { id: uid(), name, categoryId: undefined, children: [] };
        updatePlanning({ ...p, settings: [...(p.settings ?? []), s], inspiration: rest });
        setActivePanel("settings");
        showToast(`已新建设定「${s.name}」`);
      }
      return;
    }

    if (!docId) {
      showToast("还没有章节可以落地", "warning");
      return;
    }
    if (docId !== currentDoc) {
      // 换章后等目标章加载完再插
      setLandAfterLoad({ itemId: item.id, kind, docId });
      void switchDoc(docId);
      return;
    }
    if (!insertLandMark(item, kind)) return;
    finishLand(item.id);
    showToast("已落地到本章末尾");
  }

  // 换章落地：等目标章真的加载完（currentDoc 与 work 都对上）再插一次
  useEffect(() => {
    if (!landAfterLoad) return;
    // 还没切到目标章：给 8 秒，超时就放弃（灵感留在箱子里，不乱插到别的章）
    if (!work || currentDoc !== landAfterLoad.docId) {
      const give = setTimeout(() => {
        setLandAfterLoad(null);
        showToast("没能切到目标章，灵感还在箱子里", "warning");
      }, 8000);
      return () => clearTimeout(give);
    }
    const t = setTimeout(() => {
      const item = (planning.content.inspiration ?? []).find((i) => i.id === landAfterLoad.itemId);
      if (item && insertLandMark(item, landAfterLoad.kind)) {
        finishLand(item.id);
        showToast("已落地到该章末尾");
      }
      setLandAfterLoad(null);
    }, 180);
    return () => clearTimeout(t);
    // 只在目标章加载完成时跑一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [landAfterLoad, work, currentDoc]);

  // 左栏搜索框：≥2 字就在正文里找（标题过滤仍由树自己做）
  useEffect(() => {
    const q = treeQuery.trim();
    if (q.length < 2 || !details) {
      setBookHits([]);
      setBookSearching(false);
      return;
    }
    let alive = true;
    setBookSearching(true);
    const t = setTimeout(() => {
      searchBook(projectId, details.documents, q, DEFAULT_SEARCH_OPTIONS, 40)
        .then((h) => {
          if (alive) setBookHits(h);
        })
        .catch(() => {
          if (alive) setBookHits([]);
        })
        .finally(() => {
          if (alive) setBookSearching(false);
        });
    }, 300);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [treeQuery, details, projectId]);

  /** 删除一条手动定稿版本（不可恢复；最新版本后端会拒绝） */
  async function deleteRevision(revisionId: string) {
    if (!currentDoc) return;
    try {
      const next = await api.deleteRevision(projectId, currentDoc, revisionId);
      setHistory(next);
      // 删掉该章最后一条正式版本时「已定稿 ✓」要熄灭，和定稿流程一样刷新详情并广播
      api.projectDetails(projectId).then(setDetails).catch(() => {});
      notifyChange("history", projectId);
      showToast("已删除该版本");
    } catch (e) {
      showToast(errText(e), "warning");
      throw e;
    }
  }

  /**
   * 定位到「本章第 nth 处命中」。
   * 1.5.0：剧本章按显示顺序跨条目累计计数（一场戏 = N 个实例），
   * 小说 / 分镜仍是单实例。返回是否定位成功。
   */
  function locateNth(query: string, nth: number, opts: SearchOptions): boolean {
    if (isScriptKind(typeRef.current)) {
      const card = scriptRef.current;
      if (!card) return false;
      const hit = locateInCard(card.allEditors(), query, nth, opts);
      return hit ? card.locate(hit.itemId, hit.from, hit.to) : false;
    }
    const ed = editorRef.current?.editor;
    if (!ed) return false;
    const m = findMatchesInEditor(ed, query, opts)[nth];
    if (!m) return false;
    ed.chain().focus().setTextSelection({ from: m.from, to: m.to }).scrollIntoView().run();
    return true;
  }

  /** 查找结果跨章跳转：同章立即定位，异章先切过去 */
  function openSearchHit(documentId: string, query: string, nth: number, opts: SearchOptions) {
    if (documentId === currentDoc) {
      if (!locateNth(query, nth, opts)) showToast("这一处可能已被改动，没定位到", "warning");
      return;
    }
    setPendingLocate({ docId: documentId, query, nth, opts });
    void switchDoc(documentId);
  }

  // 切到目标章后再定位（等编辑器 / 条目实例用新内容重建）
  useEffect(() => {
    if (!pendingLocate || !work || currentDoc !== pendingLocate.docId) return;
    const t = setTimeout(() => {
      if (!locateNth(pendingLocate.query, pendingLocate.nth, pendingLocate.opts)) {
        showToast("这一处可能已被改动，没定位到", "warning");
      }
      setPendingLocate(null);
    }, 180);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingLocate, work, currentDoc]);

  // 灵感面板（含独立窗）派发的落地请求：独立窗走 Tauri 事件，右栏同窗走本地事件
  useEffect(() => {
    function take(detail?: { itemId?: string; kind?: LandKind }) {
      if (!detail?.itemId || !detail.kind) return;
      setLandTask({ itemId: detail.itemId, kind: detail.kind });
      setLandDoc(null);
    }
    function onLocal(e: Event) {
      take((e as CustomEvent).detail);
    }
    window.addEventListener("tw:land-inspiration", onLocal);
    let un: (() => void) | undefined;
    void onLandInspiration((r) => {
      if (r.projectId !== projectId) return;
      take({ itemId: r.itemId, kind: r.kind as LandKind });
    }).then((f) => {
      un = f;
    });
    return () => {
      window.removeEventListener("tw:land-inspiration", onLocal);
      un?.();
    };
  }, [projectId]);

  // 独立窗要知道主窗在写哪一章（钉住区 / 锚定按钮用它）
  useEffect(() => {
    if (projectId && currentDoc) localStorage.setItem(`tw.currentDoc.${projectId}`, currentDoc);
  }, [projectId, currentDoc]);

  /**
   * 右键「伏笔回收」：按配对 id 找到**原伏笔（埋坑处）**，写回已回收 + 回收位置。
   *
   * 1.4.0 #5：只改埋坑处（recovery 非 true），否则会把填坑标记也当成原伏笔
   * 改写、回收位置指向自己；改完立刻落盘（flushSave），避免切章丢改动。
   *
   * 1.5.0 P0（QA qa-undo-half-140）：**两侧标记必须是一个撤销单位**。
   *   · 同章：埋坑「已回收」+ 填坑 recovery=true 在**同一个事务**里打完
   *     （recoverPairInTransaction），Ctrl+Z 一次整体回退，不会留半截配对；
   *   · 跨章：埋坑在别章工作稿里（无历史），本章这笔填坑标记
   *     **addToHistory:false**，撤销正文时不会把配对撤成半截。
   * EditorMenu 不再自己打填坑标记，只把选区快照传进来。
   */
  async function recoverForeshadow(
    id: string,
    sourceDoc: string,
    recoveredText: string,
    range: { from: number; to: number } = { from: 0, to: 0 },
  ) {
    if (!id || !recoveredText) return;
    const attrsOf = (attrs: Record<string, unknown>) => ({
      ...attrs,
      resolved: true,
      recoveredDoc: currentDoc ?? "",
      recoveredText,
    });

    // 原伏笔就在当前章：埋坑 + 填坑合并单事务，避免本地工作稿与后端互相覆盖。
    // 1.5.0：剧本一场戏是 N 个条目实例，埋坑可能在别的条目里 ——
    // 填坑区间只交给「当前焦点条目」，其余实例只找埋坑（from=to=0 不打填坑标记）。
    if (sourceDoc === currentDoc) {
      const docId = currentDoc ?? "";
      const script = isScriptKind(typeRef.current) ? scriptRef.current : null;
      const fillEditor = script ? script.activeEditor() : editorRef.current?.editor;
      if (!fillEditor) return;
      const candidates: EditorInstance[] = script
        ? script.allEditors().map((e) => e.editor)
        : [fillEditor];
      let hitBury = false;
      let markedFill = false;
      for (const ed of candidates) {
        const isFill = ed === fillEditor;
        let result = { hitBury: false, markedFill: false };
        try {
          ed.commands.command(({ tr, state }) => {
            result = recoverPairInTransaction(tr, state.doc, {
              id,
              from: isFill ? range.from : 0,
              to: isFill ? range.to : 0,
              recoveredDoc: docId,
              recoveredText,
            });
            return result.hitBury || result.markedFill;
          });
        } catch {
          continue;
        }
        hitBury = hitBury || result.hitBury;
        markedFill = markedFill || result.markedFill;
      }
      if (!hitBury) {
        // 没命中就把可能已打上的填坑标记撤回去，绝不落半截配对（1.5.0 P0 口径）
        if (markedFill) {
          try {
            fillEditor.commands.undo();
          } catch {
            /* 撤销不可用：下面不落盘，本地稿也不会被写进库 */
          }
        }
        showToast("没找到对应伏笔");
        return;
      }
      // 剧本：条目实例的改动要先汇总成整份文档，否则 flushSave 读到的是旧稿
      script?.syncFromEditors();
      // 两处标记都在本地稿里了，立刻落盘（含 forceFlush 与在途保存落定）
      const saved = await flushSave();
      showToast(saved ? "已回收伏笔" : "已回收伏笔（落盘失败，请稍后重试）");
      return;
    }

    // 原伏笔在别的章：读那一章的工作稿，改完再存回。
    // 铁律（1.2.3 g / 1.4.0 #5）：**先把本章落盘再动别章**。
    // 本章刚打上的填坑标记还在 400ms 防抖里，若不先 flush，
    // 后面 loadWork / saveWork 期间用户切章就会把这笔改动丢掉。
    const localSaved = await flushSave();
    // 1.5.0 P0：跨章埋坑没有撤销历史，本章这笔填坑标记也不进历史，
    // 否则 Ctrl+Z 只回退填坑侧 → 埋坑已回收 / 填坑无标记的半截配对会落盘。
    const fillEditor = activeEditor();
    if (fillEditor && range.from < range.to && range.to <= fillEditor.state.doc.content.size) {
      try {
        fillEditor.commands.command(({ tr }) => {
          const type = tr.doc.type.schema.marks.foreshadow;
          if (!type) return false;
          tr.addMark(range.from, range.to, type.create({ id, resolved: true, recovery: true }));
          tr.setMeta("addToHistory", false);
          return true;
        });
      } catch {
        /* 位置换算失败：跳过本地填坑标记，不影响跨章回收配对 */
      }
    }
    try {
      const work = await api.loadWork(projectId, sourceDoc);
      const doc = JSON.parse(JSON.stringify(work.document)) as {
        marks?: { type: string; attrs?: Record<string, unknown> }[];
        content?: unknown[];
        // 后端工作稿顶层是 nodes（不是 Tiptap 的 content），两种都要遍历
        nodes?: unknown[];
      };
      let hit = false;
      const walk = (node: typeof doc) => {
        if (Array.isArray(node.marks)) {
          node.marks = node.marks.map((m) => {
            // 只改埋坑处；填坑处（recovery=true）不是原伏笔
            if (m.type === "foreshadow" && m.attrs?.id === id && m.attrs?.recovery !== true) {
              hit = true;
              return { ...m, attrs: attrsOf(m.attrs ?? {}) };
            }
            return m;
          });
        }
        for (const child of [...(node.content ?? []), ...(node.nodes ?? [])]) walk(child as typeof doc);
      };
      walk(doc);
      if (!hit) return showToast("没找到对应伏笔");
      await api.saveWork(projectId, sourceDoc, work.generation, uid(), doc);
      refreshMarkers();
      notifyChange("structure", projectId);
      showToast(localSaved ? "已回收伏笔" : "已回收伏笔（本章落盘失败，请稍后重试）");
    } catch (e) {
      console.error(e);
      showToast("回收伏笔失败");
    }
  }

  /**
   * 一键排版（文档 04 第 4 / 9 节，Ctrl+K）：
   * 删掉空白段落、去掉每段首尾多余空格与全角空格。不改正文文字本身。
   */
  function formatDocument() {
    // 1.5.0 R2：剧本顶栏 = 整场全部条目；右键菜单里那个 = 本条
    if (isScriptKind(typeRef.current)) {
      const n = scriptRef.current?.formatAll() ?? 0;
      showToast(n === 0 ? "无需排版" : `整场排版完成，清理 ${n} 处`);
      return;
    }
    const editor = editorRef.current?.editor;
    if (!editor) return;
    const n = formatEditor(editor);
    showToast(n === 0 ? "无需排版" : `排版完成，清理 ${n} 处`);
  }

  const tree: {
    grouped: { group: ManuscriptGroup; docs: DocumentSummary[]; total: number }[];
    ungrouped: DocumentSummary[];
    ungroupedTotal: number;
  } = useMemo(() => {
    if (!details) return { grouped: [], ungrouped: [], ungroupedTotal: 0 };
    const q = treeQuery.trim().toLowerCase();
    const match = (d: DocumentSummary) => !q || d.title.toLowerCase().includes(q);
    const grouped = details.groups
      .map((g) => {
        const all = details.documents.filter((d) => d.group_id === g.id);
        return { group: g, docs: all.filter(match), total: all.length };
      })
      .filter(({ docs }) => !q || docs.length > 0);
    const loose = details.documents.filter((d) => d.group_id === null);
    const ungrouped = loose.filter(match);
    const ungroupedTotal = loose.length;
    if (!reverse) return { grouped, ungrouped, ungroupedTotal };
    return {
      grouped: [...grouped].reverse().map((g) => ({ ...g, docs: [...g.docs].reverse() })),
      ungrouped: [...ungrouped].reverse(),
      ungroupedTotal,
    };
  }, [details, treeQuery, reverse]);

  // 「无归属」跟卷一样可折叠；搜索时强制展开，避免匹配项被藏起来
  const ungroupedCollapsed = !treeQuery.trim() && collapsed.includes(UNGROUPED_TREE_ID);

  // 高亮片段按章节分组（左树筛选用）
  const highlightsByDoc = useMemo(() => {
    const map = new Map<string, Marker[]>();
    for (const m of markers) {
      if (m.type !== "highlight") continue;
      const arr = map.get(m.documentId) ?? [];
      arr.push(m);
      map.set(m.documentId, arr);
    }
    return map;
  }, [markers]);

  // 打开导出弹窗：工具栏 = 整本；左栏右键 = 本章 / 本卷
  function openExport(granularity: "whole" | "chapter" | "group", groupId = "", docId?: string) {
    if (docId) void switchDoc(docId);
    setExportReq({ granularity, groupId });
  }

  // 左栏右键「提取章纲」（AI）：结果回填到这一章的章纲
  async function extractChapterOutline(d: DocumentSummary) {
    if (!aiConnected) return showToast(aiTip || "接入 API 后可用");
    try {
      const text = await joinedText(projectId, [d.id]);
      const r = await aiChatAuto(
        [
          { role: "system", content: "你是「故事编织者」的 AI 写作助手，回答用简体中文。" },
          {
            role: "user",
            content: `请从下面内容中提取当前章的章纲，每行一条，一句话概括本章核心（不要编号）。\n\n${text}`,
          },
        ],
        // 1.9.0：整章送检，给 180s（此前不传 = 不设超时）
        180_000,
      );
      const lines = (r.content || "")
        .split("\n")
        .map((x) => x.replace(/^[-•·*▪◦\d.、\s]+/, "").trim())
        .filter(Boolean);
      if (lines.length === 0) return showToast("AI 没有返回内容");
      const next = normalizeOutline(planning.content.outline);
      next.chapters = { ...(next.chapters ?? {}), [d.id]: (next.chapters?.[d.id] ?? "") + textToHtml(lines.join("\n")) };
      updatePlanning({ ...planning.content, outline: next });
      showToast(`已回填「${d.title}」的章纲`);
    } catch (e) {
      showToast(errText(e));
    }
  }

  // 章右键菜单（照蓝本清单：状态信息行 / 重命名 / 提取章纲 / 合并导出 / 版本记录 / 删除）
  function docMenuItems(d: DocumentSummary): MenuItem[] {
    const unit = docUnit(details?.type ?? "novel");
    return [
      {
        key: "status",
        status: (
          <div className="tw-menu-status">
            <span>{d.finalized ? "已定稿" : "草稿"}</span>
            <span>{d.word_count ?? 0} 字</span>
          </div>
        ),
      },
      { key: "rename", label: "重命名", onClick: () => startRename("doc", d.id, d.title) },
      {
        key: "outline",
        label: "提取章纲",
        disabled: !aiConnected,
        onClick: () => void extractChapterOutline(d),
      },
      { key: "export", label: `合并导出本${unit}`, onClick: () => openExport("chapter", "", d.id) },
      {
        key: "history",
        label: "版本记录",
        onClick: () => {
          void switchDoc(d.id);
          setActivePanel("history");
        },
      },
      {
        key: "del",
        label: `删除本${unit}`,
        danger: true,
        onClick: () => {
          void switchDoc(d.id);
          setConfirmDelete(true);
        },
      },
    ];
  }

  // 卷 / 集 / 幕右键菜单（照蓝本清单 + 删除卷：用户 2026-12-07 定）
  function groupMenuItems(group: ManuscriptGroup, total: number): MenuItem[] {
    const unit = docUnit(details?.type ?? "novel");
    const label = groupLabel(details?.type ?? "novel");
    const words = (details?.documents ?? [])
      .filter((d) => d.group_id === group.id)
      .reduce((sum, d) => sum + (d.word_count ?? 0), 0);
    return [
      {
        key: "status",
        status: (
          <div className="tw-menu-status">
            <span>{group.title}</span>
            <span>
              {total} {unit} · {words} 字
            </span>
          </div>
        ),
      },
      { key: "rename", label: "重命名", onClick: () => startRename("group", group.id, group.title) },
      { key: "add", label: `新建${unit}`, onClick: () => void newChapter(group.id) },
      { key: "export", label: `合并导出本${label}`, onClick: () => openExport("group", group.id) },
      {
        key: "del",
        label: `删除本${label}`,
        danger: true,
        onClick: () => setDeleteGroup({ id: group.id, title: group.title, count: total, words }),
      },
    ];
  }

  function renderDoc(d: DocumentSummary, groupTitle?: string | null) {
    const frags = hlFilter
      ? (highlightsByDoc.get(d.id) ?? []).filter((m) => (m.key || m.color) === hlFilter)
      : [];
    const isDrop = dropTarget === d.id;
    return (
      <div key={d.id}>
        {renaming?.kind === "doc" && renaming.id === d.id ? (
          <input
            className="tree-rename"
            autoFocus
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitRename();
              if (e.key === "Escape") setRenaming(null);
            }}
          />
        ) : (
          <div
            className={`tree-doc ${d.id === currentDoc ? "active" : ""}${isDrop ? " drop-before" : ""}`}
            role="button"
            tabIndex={0}
            draggable
            onDragStart={(e) => {
              setDragDoc(d.id);
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", d.id);
            }}
            onDragEnd={() => {
              setDragDoc(null);
              setDropTarget(null);
            }}
            onDragOver={(e) => {
              if (!dragDoc || dragDoc === d.id) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              if (dropTarget !== d.id) setDropTarget(d.id);
            }}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const from = dragDoc ?? e.dataTransfer.getData("text/plain");
              setDragDoc(null);
              setDropTarget(null);
              if (!from || from === d.id) return;
              void moveDoc(from, d.group_id ?? null, d.id);
            }}
            onClick={() => void switchDoc(d.id)}
            onDoubleClick={() => startRename("doc", d.id, d.title)}
            onContextMenu={(e) => treeMenu.open(e, docMenuItems(d))}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                void switchDoc(d.id);
              }
            }}
            title="双击改名；右键更多；可拖到别的卷下"
          >
            {d.finalized && (
              <span className="tree-doc-status" title="已定稿">
                ✓
              </span>
            )}
            <span className="tree-doc-name">{displayTitle(d.title, groupTitle)}</span>
            <span className="tree-doc-count">{d.word_count ?? 0}</span>
          </div>
        )}
        {hlFilter &&
          frags.map((m, i) => (
            <button
              key={i}
              className="hl-frag"
              title={m.text}
              onClick={() => void switchDoc(d.id)}
            >
              <span
                className="hl-dot"
                style={{ background: highlightDot(m.key ?? "", appearance) || m.color }}
              />
              <span className="hl-frag-text">{m.text}</span>
            </button>
          ))}
      </div>
    );
  }

  // AI 上下文（1.8.3）：改由后端组装 —— 本章正文 / 上一章结尾 / 本章章纲 / 总纲 /
  // 命中角色（带表格字段与别名）/ 命中设定（连带祖先链）全在 Rust 侧算，前端只把
  // 「编辑器里还没落盘的最新稿」带过去。旧实现是平铺全书角色+设定、正文 3000 字截断。
  const [aiContext, setAiContext] = useState("");
  const [aiContextStats, setAiContextStats] = useState<AiContextStats | null>(null);
  // 1.8.5：上下文包的块清单（含命中名单），面板拿来做「引用可追溯」
  const [aiContextBlocks, setAiContextBlocks] = useState<AiContextBlock[]>([]);
  useEffect(() => {
    if (!currentDoc) {
      setAiContext("");
      setAiContextStats(null);
      setAiContextBlocks([]);
      return;
    }
    // 剧本卡片按「人物：台词」给文本，普通正文按段落给
    const latest = isScriptKind(details?.type)
      ? cardText(card)
      : work
        ? jsonToText(work.document)
        : "";
    let cancelled = false;
    // 打字时不必每键一次往返：停手 600ms 再取
    const timer = window.setTimeout(() => {
      void api
        .aiContext(projectId, currentDoc, latest)
        .then((r) => {
          if (cancelled) return;
          setAiContext(r.text);
          setAiContextStats(r.stats);
          setAiContextBlocks(r.blocks ?? []);
        })
        .catch(() => {});
    }, 600);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [projectId, currentDoc, planning.content, work, card, details?.type]);

  /**
   * 一致性检查按范围取正文（1.5.0 A10）。
   * 当前章用内存里的最新稿（含未落盘的改动），本卷 / 全书从后端逐章读。
   *
   * 1.9.0 起**不再截断**：以前读满 3000 字就停，导致「本卷 / 全书」的结论只覆盖开头一小段
   * （用户 2026-12-11 实测反馈）。送检端已改成按段落切段、逐段请求，这里就按需读全量；
   * 只留一个防病态的大上限，避免误选整本书时把内存打满。
   */
  const loadConsistencyContext = useCallback(
    async (scope: ConsistencyScope, groupId: string): Promise<string> => {
      if (scope === "chapter") {
        return isScriptKind(details?.type) ? cardText(card) : work ? jsonToText(work.document) : "";
      }
      const ids = (details?.documents ?? [])
        .filter((d) => scope === "whole" || d.group_id === groupId)
        .map((d) => d.id);
      return joinedText(projectId, ids, CONSISTENCY_READ_CAP);
    },
    [details, work, card, projectId],
  );

  // 传给编辑器的名单按引用缓存：否则每次渲染都是新数组，自动标记 effect 会被反复触发
  const characters = useMemo(() => castCharacters(planning.content), [planning.content]);
  const settingsList = useMemo(() => castSettings(planning.content), [planning.content]);
  // 待回收伏笔（全书）：右键「伏笔回收」时按配对 id 选对应节点
  const foreshadowOptions = useMemo(
    () =>
      markers
        // 只列「未回收的埋坑处」：recovery=true 是填坑处，本身不是待回收的坑
        .filter((m) => m.type === "foreshadow" && m.note !== true && m.recovery !== true && !!m.foreshadowId)
        .map((m) => ({
          id: m.foreshadowId!,
          documentId: m.documentId,
          documentTitle: m.documentTitle,
          text: m.text,
        })),
    [markers],
  );

  // 正文初始内容按 work 缓存：避免每次渲染都产出新对象，让编辑器误判「外部内容变了」。
  // 动漫分镜只把「说明」栏交给编辑器，分镜图与时长由卡片承担。
  // 注意：所有 Hook 必须在此处（提前 return 之前）调用完。
  const editorContent = useMemo(() => {
    if (!work) return null;
    if (details?.type === "animation") {
      return fromBackend({
        schema_version: 1,
        document_id: currentDoc ?? "",
        nodes: captionBlocks(work.document),
      });
    }
    return fromBackend(work.document);
  }, [work, details?.type, currentDoc]);

  // 分屏对照可选的章节（按作品里的顺序，带卷名做分组）
  const compareChapters = useMemo<CompareChapter[]>(() => {
    const docs = details?.documents ?? [];
    const groups = details?.groups ?? [];
    const nameOf = new Map(groups.map((g) => [g.id, g.title]));
    return docs.map((d) => ({
      id: d.id,
      title: d.title,
      groupName: d.group_id ? nameOf.get(d.group_id) ?? null : null,
    }));
  }, [details]);

  // 对照章失效（换作品 / 那章被删 / 正好等于当前章）时，退到当前章的上一章或下一章
  useEffect(() => {
    if (!compareChapters.length) return;
    const ids = compareChapters.map((c) => c.id);
    const cur = currentDoc ?? "";
    setSplitDoc((prev) => {
      if (prev && prev !== cur && ids.includes(prev)) return prev;
      const at = ids.indexOf(cur);
      const next = at < 0 ? ids[0] : ids[at - 1] ?? ids[at + 1] ?? null;
      localStorage.setItem("tw.splitDoc", next ?? "");
      return next;
    });
  }, [compareChapters, currentDoc]);

  // 设置面板里的分屏开关：本窗口用自定义事件同步，其它窗口靠 storage 事件兜底
  useEffect(() => {
    function sync() {
      setSplit(localStorage.getItem("tw.split") === "1");
    }
    window.addEventListener("tw:split-changed", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("tw:split-changed", sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  /** 写分屏开关：localStorage 是真值来源（快捷键回调可能拿到旧闭包），并广播给其它标签/面板 */
  function applySplit(next: boolean) {
    localStorage.setItem("tw.split", next ? "1" : "0");
    setSplit(next);
    window.dispatchEvent(new Event("tw:split-changed"));
  }

  function toggleSplit() {
    const on = localStorage.getItem("tw.split") === "1";
    if (!on && compareChapters.filter((c) => c.id !== currentDoc).length === 0) {
      showToast("没有可对照的章节", "warning");
      return;
    }
    if (!on && winW <= 1000) showToast("窗口较窄，对照栏会先隐藏", "warning");
    applySplit(!on);
  }

  function pickSplitDoc(id: string) {
    setSplitDoc(id);
    localStorage.setItem("tw.splitDoc", id);
  }

  function closeSplit() {
    applySplit(false);
  }

  // 出错时不能把整个界面换成一条错误文字：保留返回书架的出口
  if (error) {
    return (
      <div className="writer" style={{ display: visible ? undefined : "none" }}>
        <div className="top-toolbar">
          <span className="tb-title">出错了</span>
        </div>
        <div className="error-bar">{error}</div>
        <div className="editor-placeholder">
          <button className="btn-primary" onClick={onClose}>返回书架</button>
        </div>
      </div>
    );
  }
  if (!details) return <div className="loading">加载中…</div>;

  const currentTitle = details.documents.find((d) => d.id === currentDoc)?.title ?? "";
  // 真的能显示对照栏：开关开着 + 对照章存在且不是当前章
  const splitOpen = split && !!splitDoc && compareChapters.some((c) => c.id === splitDoc);
  // 目标字数只有一个全局值（设置 → 写作；单章覆盖已于 2026-12-08 取消）
  const chapterGoal = writing.targetWords;
  const progressPct = Math.min(100, (wordCount / Math.max(1, chapterGoal)) * 100);
  // 三档进度色：未过半=青灰蓝，过半未达标=橙黄，达标=红（用户 2026-12-07 定）
  const progressStage = wordCount >= chapterGoal ? "over" : progressPct >= 50 ? "mid" : "low";
  // 1.5.0 A9 真修：剧本卡片形态的顶栏四键全部可用 ——
  // 撤销 / 重做作用于**当前焦点条目**（每条独立 History），一键排版作用于整场，
  // 查找给「本条 / 本卡」两档。不再置灰。
  const scriptMode = isScriptKind(details.type);

  return (
    <div className="writer" style={{ display: visible ? undefined : "none" }}>
      {/* 顶部工具栏（栏高 56px；按钮 = SVG 图标在上、小字名称在下，竖排，与右侧图标栏同一套语言；
          左区排版类、中间撑开、右区操作类；窄窗口自动只留图标） */}
      <div className="top-toolbar">
        {/* 1.6.0 #4：顶栏书名与作品标签重复，删除（错误态的 tb-title 保留）；字体按钮成为首元素 */}
        <div className="tb-pop-wrap">
          <button
            className={`tb${showFont ? " active" : ""}`}
            title="字体排版"
            ref={fontBtnRef}
            onClick={(e) => {
              setFontAnchor(e.currentTarget);
              setShowFont((v) => !v);
              setShowBg(false);
            }}
          >
            <Type size={16} />
            <span className="tb-text">字体</span>
          </button>
        </div>
        <div className="tb-pop-wrap">
          <button
            className={`tb${showBg ? " active" : ""}`}
            title="背景（模式 / 网格线）"
            ref={bgBtnRef}
            onClick={(e) => {
              setBgAnchor(e.currentTarget);
              setShowBg((v) => !v);
              setShowFont(false);
            }}
          >
            <Palette size={16} />
            <span className="tb-text">背景</span>
          </button>
        </div>

        <span className="tb-divider" />
        <button
          className="tb"
          title={scriptMode ? "撤销（Ctrl+Z）：作用于当前条目" : "撤销（Ctrl+Z）"}
          onClick={() => activeEditor()?.chain().focus().undo().run()}
        >
          <Undo2 size={16} />
          <span className="tb-text">撤销</span>
        </button>
        <button
          className="tb"
          title={scriptMode ? "重做（Ctrl+Y）：作用于当前条目" : "重做（Ctrl+Y）"}
          onClick={() => activeEditor()?.chain().focus().redo().run()}
        >
          <Redo2 size={16} />
          <span className="tb-text">重做</span>
        </button>
        <button className="tb" title={`定稿（${keys.finalize}）`} onClick={requestFinalize}>
          <CircleCheck size={16} />
          <span className="tb-text">定稿</span>
        </button>
        <button className="tb" title="删除" onClick={requestDelete}>
          <Trash2 size={16} />
          <span className="tb-text">删除</span>
        </button>
        <button
          className="tb"
          title={scriptMode ? `一键排版（${keys.format}）：作用于整场全部条目` : `一键排版（${keys.format}）`}
          onClick={formatDocument}
        >
          <AlignLeft size={16} />
          <span className="tb-text">一键排版</span>
        </button>

        <span className="tb-divider" />
        <button
          className="tb"
          title="一致性检查（人名、设定、时间线、前后矛盾）：可选当前章 / 本卷 / 全书，正文按段落切段逐段送检（不截断）"
          onClick={() => setShowConsistency(true)}
        >
          <ShieldCheck size={16} />
          <span className="tb-text">一致性检查</span>
        </button>

        <span className="tb-spacer" />

        <button
          className={`tb${split ? " active" : ""}`}
          title={`分屏对照（${keys.split}）`}
          onClick={toggleSplit}
        >
          <Columns2 size={16} />
          <span className="tb-text">双栏</span>
        </button>
        <button className="tb" title={`全屏（${keys.fullscreen}）`} onClick={toggleFullscreen}>
          <Maximize2 size={16} />
          <span className="tb-text">全屏</span>
        </button>
        <button
          className="tb"
          title="脑图（构思工具，与章节结构无关）"
          onClick={() => void openMindMapWindow(projectId)}
        >
          <Network size={16} />
          <span className="tb-text">脑图</span>
        </button>

        <span className="tb-divider" />
        {showFont && (
          <TbPop anchor={fontAnchor} onClose={() => setShowFont(false)}>
            <FontPanel value={typography} onChange={setTypography} onClose={() => setShowFont(false)} />
          </TbPop>
        )}
        {showBg && (
          <TbPop anchor={bgAnchor} onClose={() => setShowBg(false)}>
            <BackgroundPanel onClose={() => setShowBg(false)} />
          </TbPop>
        )}
        <button
          className="tb"
          title={scriptMode ? `查找替换（${keys.find}）：本条 / 本卡两档` : `查找替换（${keys.find}）`}
          onClick={() => setShowFind(true)}
        >
          <Search size={16} />
          <span className="tb-text">查找</span>
        </button>
        <button className="tb" title="成稿预览" onClick={() => setShowPreview(true)}>
          <Eye size={16} />
          <span className="tb-text">预览</span>
        </button>
        <button className="tb" title="导出" onClick={() => openExport("whole")}>
          <Download size={16} />
          <span className="tb-text">导出</span>
        </button>
        <button className="tb" title="导入文稿到本作品" onClick={importManuscriptHere}>
          <Upload size={16} />
          <span className="tb-text">导入</span>
        </button>

        <span className="tb-divider" />
        <button
          className="tb"
          title={`操作助手（${keys.help}）`}
          onClick={() => setActivePanel((p) => (p === "help" ? null : "help"))}
        >
          <CircleHelp size={16} />
          <span className="tb-text">助手</span>
        </button>
        <button
          className="tb"
          title="设置"
          onClick={() => {
            setSettingsInitialTab("appearance");
            setShowSettings(true);
          }}
        >
          <Settings size={16} />
          <span className="tb-text">设置</span>
        </button>
      </div>

      {showSettings && (
        <SettingsModal
          initialTab={settingsInitialTab}
          onClose={() => setShowSettings(false)}
          typography={typography}
          onTypographyChange={setTypography}
        />
      )}

      {/* 作品库写不进去：常驻横幅，直到存盘恢复正常才消失 */}
      {libraryDown !== null && (
        <div className="save-alert">
          <span>
            保存失败：作品库无法写入（{libraryDown}）。当前内容还只在编辑器里，没有存到磁盘。
          </span>
          <button className="save-alert-link" onClick={() => setShowLocation(true)}>
            去修改作品库位置
          </button>
        </div>
      )}

      {/* 工作稿读取失败：常驻提示，直到作者关掉（版本记录仍在，可去恢复） */}
      {recovered && (
        <div className="save-alert">
          <span>
            本章工作稿读取失败（文件损坏），已换成空白稿。版本记录仍然保留，可在「版本」面板查看并恢复。
          </span>
          <button className="save-alert-link" onClick={() => setActivePanel("history")}>
            查看版本记录
          </button>
          <button className="save-alert-link" onClick={() => setRecovered(false)}>
            知道了
          </button>
        </div>
      )}

      <div className={`writer-body${sidebarSwap ? " swapped" : ""}`}>
        {/* 左：章节树（照蓝本：搜索 → 新建章 / 新建卷 → 目录 + 高亮筛选 + 更多 → 卷章树 → 收起按钮 + 拖宽条） */}
        <aside className={`chapter-tree${leftOpen ? "" : " collapsed"}`} style={{ width: leftOpen ? leftWidth : 0 }}>
          {leftOpen && (
            <>
              <div className="tree-search-row">
                <span className="tw-search-icon">{Icons.search}</span>
                <input
                  className="tree-search"
                  placeholder="全书"
                  value={treeQuery}
                  onChange={(e) => setTreeQuery(e.target.value)}
                  onKeyDown={(e) => e.key === "Escape" && setTreeQuery("")}
                />
              </div>
              <div className="tree-actions">
                <button
                  className="tw-btn primary"
                  title={`新建${docUnit(details.type)}（${keys.newChapter}）`}
                  onClick={() => void newChapter()}
                >
                  新建{docUnit(details.type)}
                </button>
                {groupLabel(details.type) && (
                  <button className="tw-btn" title={`新建${groupLabel(details.type)}`} onClick={newGroup}>
                    新建{groupLabel(details.type)}
                  </button>
                )}
              </div>
              <div className="tree-tabs">
                <button
                  className={`tree-tab ${hlFilter === null ? "active" : ""}`}
                  onClick={() => setHlFilter(null)}
                >
                  目录
                </button>
                <button
                  className={`tree-tab${hlFilter !== null ? " active" : ""}`}
                  title="按正文高亮筛选"
                  onClick={(e) =>
                    treeMenu.open(e, [
                      { key: "none", label: "全部（不过滤）", onClick: () => setHlFilter(null) },
                      ...HIGHLIGHT_KEYS.map((key) => ({
                        key,
                        render: (
                          <span className="tw-menu-label">
                            <span className="hl-dot" style={{ background: highlightDot(key, appearance) }} />
                            {highlightLabel(key, appearance)}
                            {hlFilter === key ? " ✓" : ""}
                          </span>
                        ),
                        onClick: () => setHlFilter(key),
                      })),
                    ])
                  }
                >
                  {hlFilter && (
                    <span className="hl-dot" style={{ background: highlightDot(hlFilter, appearance) }} />
                  )}
                  {hlFilter ? highlightLabel(hlFilter, appearance) : "高亮"}
                </button>
                <span className="tree-spacer" />
                <button
                  className="tw-icon-btn"
                  title="更多"
                  onClick={(e) =>
                    treeMenu.open(e, [
                      {
                        key: "reverse",
                        label: reverse ? "正序显示" : "倒序显示",
                        onClick: () => {
                          setReverse((v) => {
                            const next = !v;
                            localStorage.setItem("tw.leftReverse", next ? "1" : "0");
                            return next;
                          });
                        },
                      },
                    ])
                  }
                >
                  {Icons.more}
                </button>
              </div>
              {treeQuery.trim().length >= 2 && (bookSearching || bookHits.length > 0) && (
                <div className="tree-hits">
                  <div className="tree-hits-head">
                    正文命中 {bookSearching ? "…" : `${bookHits.length} 处`}
                  </div>
                  {bookHits.map((h, i) => (
                    <button
                      key={`${h.documentId}-${h.nth}-${i}`}
                      className="tree-hit"
                      onClick={() =>
                        openSearchHit(h.documentId, treeQuery.trim(), h.nth, DEFAULT_SEARCH_OPTIONS)
                      }
                      title={`${h.title} · 第 ${h.nth + 1} 处`}
                    >
                      <span className="tree-hit-title">{h.title}</span>
                      <span className="tree-hit-text">
                        {h.before}
                        <mark>{h.match}</mark>
                        {h.after}
                      </span>
                    </button>
                  ))}
                </div>
              )}
              <div className="tree-list">
                {tree.grouped.map(({ group, docs, total }) => {
                  // 搜索时强制展开，否则折叠的组会把匹配项藏起来
                  const isCollapsed = !treeQuery.trim() && collapsed.includes(group.id);
                  return (
                    <section key={group.id} className="tree-group">
                      {renaming?.kind === "group" && renaming.id === group.id ? (
                        <input
                          className="tree-rename"
                          autoFocus
                          value={renameValue}
                          onChange={(e) => setRenameValue(e.target.value)}
                          onBlur={commitRename}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") commitRename();
                            if (e.key === "Escape") setRenaming(null);
                          }}
                        />
                      ) : (
                        <div
                          className={`tree-group-title${isCollapsed ? " collapsed" : ""}${dropTarget === `g:${group.id}` ? " drop-into" : ""}`}
                          title="单击折叠/展开；双击改名；右键更多；把章节拖到这里可移入本组"
                          onClick={() => toggleGroup(group.id)}
                          onDoubleClick={() => startRename("group", group.id, group.title)}
                          onContextMenu={(e) => treeMenu.open(e, groupMenuItems(group, total))}
                          onDragOver={(e) => {
                            if (!dragDoc) return;
                            e.preventDefault();
                            e.dataTransfer.dropEffect = "move";
                            if (dropTarget !== `g:${group.id}`) setDropTarget(`g:${group.id}`);
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const from = dragDoc ?? e.dataTransfer.getData("text/plain");
                            setDragDoc(null);
                            setDropTarget(null);
                            if (!from) return;
                            void moveDoc(from, group.id, null);
                          }}
                        >
                          <span className="tree-caret">{isCollapsed ? "▸" : "▾"}</span>
                          <span className="tree-group-name">{group.title}</span>
                          <span className="tree-group-count">
                            {total}
                            {docUnit(details.type)}
                          </span>
                          <span className="tree-group-ops" onClick={(e) => e.stopPropagation()}>
                            <button
                              className="tw-row-op"
                              title={`新建${docUnit(details.type)}`}
                              onClick={() => void newChapter(group.id)}
                            >
                              {Icons.plus}
                            </button>
                            <button
                              className="tw-row-op"
                              title="更多"
                              onClick={(e) => treeMenu.open(e, groupMenuItems(group, total))}
                            >
                              {Icons.more}
                            </button>
                          </span>
                        </div>
                      )}
                      {!isCollapsed && docs.map((d) => renderDoc(d, group.title))}
                    </section>
                  );
                })}
                {/* 无归属：常驻分类，跟卷一样可折叠 / 可拖入 */}
                <section className="tree-group tree-group-ungrouped">
                  <div
                    className={`tree-group-title${ungroupedCollapsed ? " collapsed" : ""}${dropTarget === "g:__none__" ? " drop-into" : ""}`}
                    title="单击折叠/展开；把章节拖到这里可移入无归属"
                    onClick={() => toggleGroup(UNGROUPED_TREE_ID)}
                    onDragOver={(e) => {
                      if (!dragDoc) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      if (dropTarget !== "g:__none__") setDropTarget("g:__none__");
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      const from = dragDoc ?? e.dataTransfer.getData("text/plain");
                      setDragDoc(null);
                      setDropTarget(null);
                      if (!from) return;
                      void moveDoc(from, null, null);
                    }}
                  >
                    <span className="tree-caret">{ungroupedCollapsed ? "▸" : "▾"}</span>
                    <span className="tree-group-name">无归属</span>
                    <span className="tree-group-count">
                      {tree.ungroupedTotal}
                      {docUnit(details.type)}
                    </span>
                  </div>
                  {!ungroupedCollapsed && tree.ungrouped.map((d) => renderDoc(d, null))}
                </section>
                {treeQuery.trim() &&
                  !bookSearching &&
                  tree.grouped.every(({ docs }) => docs.length === 0) &&
                  tree.ungrouped.length === 0 && (
                    <div className="empty-mini">
                      {bookHits.length > 0
                        ? "章节标题没有匹配，正文命中见上方"
                        : "没有匹配「" + treeQuery.trim() + "」的章节或正文"}
                    </div>
                  )}
              </div>
              <div
                className="tw-left-resize"
                title="拖动调整宽度"
                onMouseDown={(e) => {
                  e.preventDefault();
                  const startX = e.clientX;
                  const startW = leftWidth;
                  const max = Math.round(window.innerWidth * 0.33);
                  const move = (ev: MouseEvent) => {
                    // 互换后章节树在右侧、手柄在它左边缘，拖动方向要反过来
                    const dx = ev.clientX - startX;
                    const next = Math.max(200, Math.min(startW + (sidebarSwap ? -dx : dx), max));
                    setLeftWidth(next);
                  };
                  const up = () => {
                    document.removeEventListener("mousemove", move);
                    document.removeEventListener("mouseup", up);
                    setLeftWidth((w) => {
                      localStorage.setItem(widthKey("tw.leftWidth", sidebarSwap), String(w));
                      return w;
                    });
                  };
                  document.addEventListener("mousemove", move);
                  document.addEventListener("mouseup", up);
                }}
              />
            </>
          )}
          <button
            className="tw-left-toggle"
            title={leftOpen ? "收起章节栏" : "展开章节栏"}
            onClick={() =>
              setLeftOpen((v) => {
                const next = !v;
                localStorage.setItem("tw.leftOpen", next ? "1" : "0");
                return next;
              })
            }
          >
            {/* 展开时指向边缘（左），收起时指向内容（右）；互换后由 CSS 整体翻转 */}
            {leftOpen ? Icons.expand : Icons.collapse}
          </button>
        </aside>
        {treeMenu.menu && (
          <ContextMenu x={treeMenu.menu.x} y={treeMenu.menu.y} items={treeMenu.menu.items} onClose={treeMenu.close} />
        )}


        {/* 中：编辑器（动漫为分镜三栏卡片）；分屏时右侧另起只读对照栏 */}
        <main className={`editor-area${splitOpen ? " split" : ""}`}>
          <div className="editor-main">
          <div className="editor-title">{currentTitle}</div>
          {currentDoc && work ? (
            isScriptKind(details.type) ? (
              <ScriptCard
                ref={scriptRef}
                key={currentDoc}
                kind={details.type}
                card={card}
                onChange={updateCard}
                characters={characters}
                settings={settingsList}
                excludeScope={{ projectId, documentId: currentDoc }}
                onNewCharacter={addCharacterByName}
                onNewSetting={addSettingByName}
                onAddInspiration={addInspiration}
                onAskAi={askAi}
                foreshadows={foreshadowOptions}
                onRecoverForeshadow={(id, docId, text, range) => void recoverForeshadow(id, docId, text, range)}
                showFind={showFind}
                onCloseFind={() => setShowFind(false)}
                onNotice={(text) => showToast(text)}
              />
            ) : details.type === "animation" ? (
              <div className="sb-card">
                <StoryboardPicture
                  projectId={projectId}
                  asset={storyboard.asset}
                  onChange={(asset) =>
                    updateStoryboard({ ...storyboardRef.current, asset })
                  }
                />
                <section className="sb-section">
                  <div className="sb-label">说明（动作 / 台词 / 音效）</div>
                  <Editor
                    ref={editorRef}
                    key={currentDoc}
                    initialContent={editorContent}
                    onChange={handleChange}
                    characters={characters}
                    settings={settingsList}
                    showFind={showFind}
                    onCloseFind={() => setShowFind(false)}
                        onNewCharacter={addCharacterByName}
                    onNewSetting={addSettingByName}
                    foreshadows={foreshadowOptions}
                    onRecoverForeshadow={(id, docId, text, range) => void recoverForeshadow(id, docId, text, range)}
                    onAddInspiration={addInspiration}
                onAskAi={askAi}
                    onFormat={formatDocument}
                    excludeScope={{ projectId, documentId: currentDoc }}
                    searchContext={{
                      projectId,
                      documents: details.documents,
                      currentDoc,
                      onOpenHit: openSearchHit,
                    }}
                  />
                </section>
                <StoryboardDuration
                  inPoint={storyboard.inPoint}
                  outPoint={storyboard.outPoint}
                  onChange={(inPoint, outPoint) =>
                    updateStoryboard({ ...storyboardRef.current, inPoint, outPoint })
                  }
                />
              </div>
            ) : (
              <Editor
                ref={editorRef}
                key={currentDoc}
                initialContent={editorContent}
                onChange={handleChange}
                characters={characters}
                settings={settingsList}
                showFind={showFind}
                onCloseFind={() => setShowFind(false)}
                onNewCharacter={addCharacterByName}
                onNewSetting={addSettingByName}
                foreshadows={foreshadowOptions}
                onRecoverForeshadow={(id, docId, text, range) => void recoverForeshadow(id, docId, text, range)}
                onAddInspiration={addInspiration}
                onAskAi={askAi}
                onFormat={formatDocument}
                excludeScope={{ projectId, documentId: currentDoc }}
                searchContext={{
                  projectId,
                  documents: details.documents,
                  currentDoc,
                  onOpenHit: openSearchHit,
                }}
              />
            )
          ) : (
            <div className="editor-placeholder">加载正文…</div>
          )}
          {toast && (
            <div className={`toast toast-center${toast.kind === "warning" ? " toast-warning" : ""}`}>
              {toast.text}
            </div>
          )}
          </div>
          {splitOpen && splitDoc && (
            <ComparePane
              projectId={projectId}
              docId={splitDoc}
              chapters={compareChapters}
              currentId={currentDoc ?? null}
              onPick={pickSplitDoc}
              onClose={closeSplit}
            />
          )}
        </main>

        {/* 1.5.0 B1：渲染与图标栏同查一套准入（含简洁档），杜绝「面板在、图标没了」 */}
        {activePanel && panelAllowed(activePanel) && (
          <aside
            className={`panel${BLUEPRINT_PANELS.includes(activePanel) ? " panel-blueprint" : ""}`}
            style={{ width: panelWidth }}
          >
            {/* 左边缘拖宽条（与左栏一致，宽度按面板分别记忆） */}
            <div className="tw-right-resize" onMouseDown={startPanelResize} title="拖动调节面板宽度" />
            {/* 大纲 / 角色 / 设定 自带目录区控制行（只有「独立窗」文字按钮），不再套外层标题条；
                面板开合归图标栏、目录收放归接缝开关（1.4.0 #7） */}
            {!BLUEPRINT_PANELS.includes(activePanel) && (
              <div className="panel-title">
                <span>
                  {activePanel === "help"
                    ? "操作助手"
                    : (RAIL_ITEMS.find((r) => r.key === activePanel)?.label ?? "")}
                </span>
                {PANEL_TOOLS.includes(activePanel as (typeof PANEL_TOOLS)[number]) && (
                  <button
                    className="panel-expand"
                    title="在独立窗口中打开此面板"
                    onClick={() => void openPanelWindow(projectId, activePanel)}
                  >
                    独立窗
                  </button>
                )}
              </div>
            )}
            <div className="panel-body">
              {activePanel === "characters" && (
                <CharactersPanel
                  swap={sidebarSwap}
                  planning={planning.content}
                  update={updatePlanning}
                  markers={markers}
                  onOpenWindow={() => void openPanelWindow(projectId, "characters")}
                  onJump={(docId) => void switchDoc(docId)}
                  onExtract={() => setShowExtract(true)}
                />
              )}
              {activePanel === "settings" && (
                <SettingsPanel
                  swap={sidebarSwap}
                  planning={planning.content}
                  update={updatePlanning}
                  markers={markers}
                  onOpenWindow={() => void openPanelWindow(projectId, "settings")}
                  onJump={(docId) => void switchDoc(docId)}
                />
              )}
              {activePanel === "inspiration" && (
                <InspirationPanel
                  projectId={projectId}
                  planning={planning.content}
                  update={updatePlanning}
                  chapters={compareChapters.map((c) => ({ id: c.id, title: c.title }))}
                  currentDoc={currentDoc}
                />
              )}
              {activePanel === "history" && currentDoc && (
                <HistoryPanel
                  projectId={projectId}
                  documentId={currentDoc}
                  history={history}
                  getCurrentDocument={() => latestJsonRef.current ?? work?.document}
                  onFinalize={requestFinalize}
                  onRestore={restoreRevision}
                  onDelete={deleteRevision}
                />
              )}
              {activePanel === "outline" && (
                <OutlinePanel
                  swap={sidebarSwap}
                  projectId={projectId}
                  groups={details.groups}
                  documents={details.documents}
                  planning={planning.content}
                  update={updatePlanning}
                  markers={markers}
                  currentDocId={currentDoc}
                  onOpenWindow={() => void openPanelWindow(projectId, "outline")}
                  onJump={(docId) => void switchDoc(docId)}
                  onNewChapter={() => void newChapter()}
                  onNewGroup={newGroup}
                  onExtract={() => setShowExtract(true)}
                />
              )}
              {activePanel === "ai" && (
                <AiPanel
                  context={aiContext}
                  contextSummary={
                    aiContextStats
                      ? `上下文 ${aiContextStats.charactersHit}/${aiContextStats.charactersTotal} 角色 · ${aiContextStats.settingsHit}/${aiContextStats.settingsTotal} 设定 · ${aiContextStats.used} 字`
                      : undefined
                  }
                  contextBlocks={aiContextBlocks}
                  projectId={projectId}
                  groups={details.groups}
                  documents={details.documents}
                  planning={planning.content}
                  markers={markers}
                  currentDocId={currentDoc}
                />
              )}
              {activePanel === "proofread" && (
                <ProofreadPanel
                  text={work ? jsonToText(work.document) : ""}
                  characters={characters}
                  settings={settingsList}
                  editorRef={editorRef}
                  aiContext={aiContext}
                />
              )}
              {activePanel === "naming" && <NamingPanel onAdopt={adoptNames} />}
              {activePanel === "reference" && <ReferencePanel />}
              {activePanel === "help" && <HelpPanel />}
              {!["characters", "settings", "inspiration", "history", "outline", "ai", "proofread", "naming", "reference", "help"].includes(activePanel) && (
                <div>面板待实现</div>
              )}
            </div>
          </aside>
        )}

        {/* 右：图标栏永远贴在窗口最右侧（与蓝本一致），面板在它左边 */}
        <nav className="icon-rail">
          {railConfig.order
            .map((k) => RAIL_ITEMS.find((i) => i.key === k))
            .filter((x): x is RailItem => !!x)
            // 隐藏即冻结（文档 02 第 6.1 节）：被隐藏的按钮不显示，功能同时停用
            .filter((item) => !railConfig.hidden.includes(item.key))
            // 停用的插件不显示入口（文档 01 第 4 节：部件可选安装，可不装）
            .filter((item) => !item.plugin || pluginStates[item.key] !== false)
            // 简洁档收起非常用入口（核心 4 项 + 版本常驻）
            .filter((item) => writing.uiLevel === "full" || item.locked || item.key === "history")
            .map((item) => (
              <button
                key={item.key}
                className={`rail-btn ${activePanel === item.key ? "active" : ""}`}
                title={item.label}
                onClick={() => setActivePanel(activePanel === item.key ? null : item.key)}
              >
                {item.icon ? <item.icon size={18} /> : null}
                <span className="rail-text">{item.label}</span>
              </button>
            ))}
          <button
            className="rail-btn rail-gear"
            title="自定义图标栏"
            onClick={() => setShowRailCustom(true)}
          >
            <Settings2 size={18} />
            <span className="rail-text">自定义</span>
          </button>
        </nav>
      </div>

      {/* 底部状态栏：本章进度条（字数纯显示，目标统一走设置里的全局值） */}
      <footer className="status-bar">
        <span
          className={`word-count${wordCount > chapterGoal ? " over" : ""}`}
          title="目标字数在「设置 → 写作」里修改（全局）"
        >
          字数 {wordCount} / {chapterGoal}
        </span>
        <div className={`progress ${progressStage}`}>
          <div className="progress-fill" style={{ width: `${progressPct}%` }} />
        </div>
      </footer>

      {exportReq && (
        <ExportModal
          projectId={projectId}
          currentDoc={currentDoc}
          groups={details.groups}
          typography={typography}
          initialGranularity={exportReq.granularity}
          initialGroupId={exportReq.groupId}
          projectType={details.type}
          onClose={() => setExportReq(null)}
          onDone={(msg) => showToast(msg)}
        />
      )}

      {showPreview && (
        <PreviewModal
          projectId={projectId}
          currentDoc={currentDoc}
          groups={details.groups}
          onClose={() => setShowPreview(false)}
        />
      )}

      {newGroupModal && (
        <div className="modal-mask" onClick={() => setNewGroupModal(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>新建{groupLabel(details?.type ?? "novel")}</h2>
            <label className="tw-field">
              <span>名称</span>
              <input
                className="tw-input"
                autoFocus
                maxLength={40}
                value={newGroupModal.name}
                onChange={(e) => setNewGroupModal({ ...newGroupModal, name: e.target.value })}
                onKeyDown={(e) => e.key === "Enter" && void createGroupWithOutline()}
              />
            </label>
            <label className="tw-field">
              <span>短纲要（可留空，之后可在大纲面板写完整卷纲）</span>
              <textarea
                className="tw-input"
                rows={5}
                value={newGroupModal.outline}
                placeholder={`写这一${groupLabel(details?.type ?? "novel")}的大致内容…`}
                onChange={(e) => setNewGroupModal({ ...newGroupModal, outline: e.target.value })}
              />
            </label>
            <div className="modal-actions">
              <button onClick={() => setNewGroupModal(null)}>取消</button>
              <button className="btn-primary" onClick={() => void createGroupWithOutline()}>创建</button>
            </div>
          </div>
        </div>
      )}

      {confirmDelete && (
        <div className="modal-mask" onClick={() => setConfirmDelete(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>删除章节</h2>
            <p className="confirm-text">
              确定删除「{currentTitle}」吗？此操作不可撤销，删除后无法恢复。
            </p>
            <div className="modal-actions">
              <button onClick={() => setConfirmDelete(false)}>取消</button>
              <button className="btn-danger" onClick={confirmDeleteDoc}>
                删除
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteGroup && (
        <div className="modal-mask" onClick={() => setDeleteGroup(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>删除{groupLabel(details?.type ?? "novel")}</h2>
            {deleteGroup.count > 0 ? (
              <>
                <p className="confirm-text">
                  「{deleteGroup.title}」里有 {deleteGroup.count} 章、共 {deleteGroup.words} 字。请选择怎么处理这些章节：
                </p>
                <div className="modal-actions modal-actions-stack">
                  <button onClick={() => void runDeleteGroup("release")}>
                    只删卷，释放章节（章节保留，变为未归属）
                  </button>
                  <button className="btn-danger" onClick={() => void runDeleteGroup("delete")}>
                    连同 {deleteGroup.count} 章一起删除
                  </button>
                  <button onClick={() => setDeleteGroup(null)}>取消</button>
                </div>
                <p className="confirm-text danger-note">
                  ⚠️ 选「一起删除」会连章节正文与版本记录一并硬删，不可恢复。
                </p>
              </>
            ) : (
              <>
                <p className="confirm-text">确定删除「{deleteGroup.title}」吗？此操作不可撤销。</p>
                <div className="modal-actions">
                  <button onClick={() => setDeleteGroup(null)}>取消</button>
                  <button className="btn-danger" onClick={() => void runDeleteGroup("delete")}>
                    删除
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {finalizeOpen && (
        <div className="modal-mask" onClick={() => setFinalizeOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>定稿</h2>
            <p className="confirm-text">
              将「{currentTitle}」的当前工作稿固化为一版正式版本，章节状态置为已定稿。
            </p>
            <label>
              版本名（可留空，默认「正式版本」）
              <input
                value={finalizeLabel}
                autoFocus
                placeholder="如：初稿完成 / 第三稿"
                onChange={(e) => setFinalizeLabel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") finalize(finalizeLabel);
                  if (e.key === "Escape") setFinalizeOpen(false);
                }}
              />
            </label>
            <div className="modal-actions">
              <button onClick={() => setFinalizeOpen(false)}>取消</button>
              <button className="btn-primary" onClick={() => finalize(finalizeLabel)}>
                定稿
              </button>
            </div>
          </div>
        </div>
      )}

      {showLocation && (
        <LibraryLocationModal
          onClose={() => setShowLocation(false)}
          onChanged={() => {
            setShowLocation(false);
            setLibraryDown(null);
            showToast("作品库位置已更改");
            // 换到可写位置后立刻把当前草稿补存一次
            void flushSave().then((ok) => {
              if (ok) showToast("草稿已保存");
            });
          }}
        />
      )}

      {showConsistency && (
        <ConsistencyPanel
          context={aiContext}
          loadContext={loadConsistencyContext}
          groups={details.groups}
          currentGroupId={details.documents.find((d) => d.id === currentDoc)?.group_id ?? null}
          projectId={projectId}
          currentDocId={currentDoc}
          onClose={() => setShowConsistency(false)}
        />
      )}

      {showExtract && (
        <ExtractPanel
          projectId={projectId}
          groups={details.groups}
          documents={details.documents}
          currentDocId={currentDoc}
          planning={planning.content}
          update={updatePlanning}
          onClose={() => setShowExtract(false)}
        />
      )}

      {showRailCustom && (
        <RailCustomizer
          items={RAIL_ITEMS}
          config={railConfig}
          onChange={setRailConfig}
          pluginStates={pluginStates}
          onTogglePlugin={togglePlugin}
          uiLevel={writing.uiLevel}
          onClose={() => setShowRailCustom(false)}
        />
      )}

      {/* 灵感捕捉浮层（默认 Ctrl+Alt+I，键位可在设置里改）：回车即存，Shift+Enter 换行 */}
      {captureOpen && (
        <div className="cap-mask" onClick={closeCapture}>
          <div className="cap-box" onClick={(e) => e.stopPropagation()}>
            <textarea
              autoFocus
              rows={3}
              value={capText}
              placeholder="想到什么？回车收进灵感箱，Shift+Enter 换行"
              onChange={(e) => setCapText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  saveCapture();
                }
                if (e.key === "Escape") closeCapture();
              }}
            />
            <div className="cap-foot">
              <input
                value={capTags}
                placeholder="标签（逗号分隔，可留空）"
                onChange={(e) => setCapTags(e.target.value)}
              />
              <button className="btn-primary" onClick={saveCapture}>
                存入
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 灵感落地：先选目标章（默认当前章），伏笔 / 批注 / 状态都插到该章末尾；
          转角色 / 转设定只是新建条目，不写正文，所以不显示选章 */}
      {landTask && (
        <div className="modal-mask" onClick={() => setLandTask(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>
              {landTask.kind === "character" || landTask.kind === "setting"
                ? "新建条目"
                : "落地到哪一章"}
            </h2>
            <p className="confirm-text">
              {landTask.kind === "character"
                ? "会在角色面板新建一个角色（名称取灵感首句），不写进正文。"
                : landTask.kind === "setting"
                  ? "会在设定面板新建一条设定（名称取灵感首句），不写进正文。"
                  : "落到目标章末尾，并打上对应标记。"}
            </p>
            {landTask.kind !== "character" && landTask.kind !== "setting" && (
              <label>
                目标章
                <select
                  value={landDoc ?? currentDoc ?? compareChapters[0]?.id ?? ""}
                  onChange={(e) => setLandDoc(e.target.value)}
                >
                  {compareChapters.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="modal-actions">
              <button onClick={() => setLandTask(null)}>取消</button>
              <button
                className="btn-primary"
                onClick={() => {
                  runLand(landDoc ?? currentDoc ?? compareChapters[0]?.id ?? "");
                  setLandDoc(null);
                }}
              >
                确认落地
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
