// 全局「设置」弹窗（书架顶栏 + 写作页顶栏的齿轮入口）
//
// 页（文档 02/03/04 + 用户 2026-12-07 拍板）：
//   · 外观   —— 背景主题十套 / 高亮主题三套 / 每色自定义命名 / 网格线
//   · 排版   —— 字体 / 颜色 / 加粗 / 字号 / 行高 / 行宽 / 段间空行 / 首行缩进（作品级）
//   · 写作   —— 自动滚屏 / 自动高亮 / 净化 / 引号补齐 / 复制粘贴 / 提醒 / 目标字数
//   · 界面   —— 界面档位 / 侧栏互换 / 分屏对照（标记系统已内置，只作说明不作开关）
//   · 快捷键 —— 全部可改 / 冲突检测 / 恢复默认
//   · 作品库 —— 库位置 / 迁移 + 清缓存
//   · AI 接入 —— 多个完整模型配置 + 设默认（二级卡片）
//
// 1.6.0 #9 B 重构（用户确认样张后铺开）：左侧导航七页平铺 + 顶部设置搜索
// （按页名 / 设置项关键词过滤定位到页；分组标题按用户反馈删除）；
// 每页 PageHead + 作用域徽标；全部开关统一 Toggle、拼句控件统一
// 「标签 + 控件」标准行；字号三档见 styles.css。
import { useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import {
  allFontOptions,
  HIGHLIGHT_DEFAULT_NAMES,
  HIGHLIGHT_KEYS,
  HIGHLIGHT_THEMES,
  THEMES,
  TYPOGRAPHY_LIMITS,
  cssColor,
  getAppearance,
  gridDefaultColor,
  highlightColorOf,
  resetAppearance,
  setAppearance,
  subscribeAppearance,
  type Appearance,
  type GridLineStyle,
  type HighlightKey,
  type HighlightThemeId,
  type Typography,
} from "../theme";
import { importUserFont, useUserFonts } from "../userFonts";
import {
  BOTTOM_SPACE_OPTIONS,
  getWritingSettings,
  setWritingSettings,
  subscribeWritingSettings,
  type WritingSettings,
} from "../writingSettings";
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_ACTIONS,
  getShortcuts,
  normalizeEvent,
  resetShortcuts,
  setShortcut,
  subscribeShortcuts,
  type ShortcutAction,
} from "../shortcuts";
import LibraryLocationModal from "./LibraryLocationModal";
import ColorField from "./ColorField";
import { useConfirm } from "./panels/PanelKit";
import type { AiConfigStatus } from "../types";
import { api, invalidateAiConfig } from "../api/client";
import { errText } from "../errors";
import { activateAiModel, clearBackendAiConfig, currentModelId, ensureAiModels, loadAiModels, saveAiModels, thinkingKind, type AiModelConfig } from "../aiModels";

// 1.8.2 P1#6：页名联合导出给窗口层用——脑图窗的「去设置」跨窗发来 `{ tab: "ai" }`，
// 主窗要把这个值原样交给设置弹窗，所以它必须是公开类型而不是本文件私有。
export type SettingsTab = "appearance" | "typography" | "writing" | "interface" | "shortcuts" | "library" | "ai";
type Tab = SettingsTab;

interface Props {
  onClose: () => void;
  /** 当前作品的排版参数；书架打开时为空 */
  typography?: Typography;
  onTypographyChange?: (next: Typography) => void;
  /** 打开时直接停在某一页（1.5.0 C12：书架「作品库位置」跳这里，不再另开一套弹窗） */
  initialTab?: Tab;
  /** 库位置变更后通知外面（书架要刷新列表与提示） */
  onLibraryChanged?: () => void;
}

const THEME_IDS: HighlightThemeId[] = ["A", "B", "C"];

/**
 * 1.6.0 #9：统一开关控件（全部设置页通用）。
 * 原生 checkbox 视觉上换皮成滑动开关：label 左文案 + 右侧轨道滑块，整行可点。
 */
function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (on: boolean) => void; label: string }) {
  return (
    <label className="tw-toggle-row">
      <span className="tw-toggle-label">{label}</span>
      <span className={`tw-toggle${checked ? " on" : ""}`}>
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        <span className="tw-toggle-knob" />
      </span>
    </label>
  );
}

/** 1.6.0 #9：每页作用域徽标——用户一眼知道改的是「整个软件」还是「这本书」 */
function ScopeBadge({ scope }: { scope: "global" | "project" }) {
  return (
    <span className={`tw-scope-badge ${scope}`} title={scope === "global" ? "此页设置对整个软件生效" : "此页设置只对当前作品生效"}>
      {scope === "global" ? "全局" : "本作品"}
    </span>
  );
}

/** 1.6.0 #9：页头 = 页名 + 作用域徽标，各页统一 */
function PageHead({ title, scope }: { title: string; scope: "global" | "project" }) {
  return (
    <div className="tw-set-page-head">
      <h2>{title}</h2>
      <ScopeBadge scope={scope} />
    </div>
  );
}

export default function SettingsModal({
  onClose,
  typography,
  onTypographyChange,
  initialTab = "appearance",
  onLibraryChanged,
}: Props) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [appearance, setLocal] = useState<Appearance>(getAppearance);
  const [writing, setWriting] = useState<WritingSettings>(getWritingSettings);
  const [shortcuts, setShortcutsLocal] = useState(getShortcuts);
  const [capturing, setCapturing] = useState<ShortcutAction | null>(null);
  const [shortcutMsg, setShortcutMsg] = useState("");
  const [showLocation, setShowLocation] = useState(false);
  // 1.5.0 C1：删除 / 恢复默认 / 清缓存都走统一二次确认
  const { ask, dialog } = useConfirm();
  const [appearanceMsg, setAppearanceMsg] = useState("");
  // 左右侧栏互换（存 localStorage，写作窗监听事件即时生效）
  const [sidebarSwap, setSidebarSwap] = useState(() => localStorage.getItem("tw.sidebarSwap") === "1");
  // 版本号从 Tauri 运行时读，不硬编码 —— 硬编码会在下次改版本号时静默过时
  const [appVersion, setAppVersion] = useState("");
  useEffect(() => {
    void getVersion().then(setAppVersion).catch(() => setAppVersion(""));
  }, []);

  function applySidebarSwap(on: boolean) {
    setSidebarSwap(on);
    localStorage.setItem("tw.sidebarSwap", on ? "1" : "0");
    window.dispatchEvent(new Event("tw:sidebar-swap"));
  }
  function closeAll() {
    onClose();
  }
  // 分屏对照开关：与写作页顶栏「双栏」同源（localStorage + 广播事件）
  const [splitOn, setSplitOn] = useState(() => localStorage.getItem("tw.split") === "1");
  const [aiCfg, setAiCfg] = useState<AiConfigStatus | null>(null);
  const [aiList, setAiList] = useState<AiModelConfig[]>(() => loadAiModels());
  const [aiDefault, setAiDefault] = useState(() => currentModelId());
  // 1.6.0 #3：AI 页二级模式——aiDraft 非空 = 正在二级卡片页（添加/编辑），null = 一级列表
  const [aiDraft, setAiDraft] = useState<AiModelConfig | null>(null);
  const [aiMsg, setAiMsg] = useState("");
  /** 「高级设置」折叠区展开状态（进卡片时重置为收起） */
  const [aiAdvanced, setAiAdvanced] = useState(false);
  /** 未识别平台（thinking_kind=none）时点「手动配置」展开思考字段 */
  const [aiManual, setAiManual] = useState(false);
  /** 测试连接状态：testing=请求中；其余为结果文案 */
  const [aiTestState, setAiTestState] = useState<{ busy: boolean; text: string; ok: boolean }>({ busy: false, text: "", ok: false });
  /** 一级列表「测试」按钮的逐条结果（key=模型 id） */
  const [aiRowTest, setAiRowTest] = useState<Record<string, string>>({});
  useUserFonts();
  const fontFileRef = useRef<HTMLInputElement>(null);
  const [fontMsg, setFontMsg] = useState("");

  useEffect(() => subscribeAppearance(setLocal), []);
  useEffect(() => subscribeWritingSettings(setWriting), []);
  useEffect(() => subscribeShortcuts(setShortcutsLocal), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (capturing) { setCapturing(null); e.stopPropagation(); }
        else closeAll();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose, capturing]);

  // 捕获正在录制的快捷键（Capture 阶段，先于 Writer 的全局监听）
  useEffect(() => {
    if (!capturing) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const binding = normalizeEvent(e);
      if (!binding) return;
      const conflict = setShortcut(capturing, binding);
      setShortcutMsg(conflict ? `与「${conflict}」冲突，未改` : "已保存");
      setCapturing(null);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [capturing]);

  useEffect(() => {
    if (tab !== "ai") return;
    void (async () => {
      const cfg = await api.aiConfig().catch(() => null);
      setAiCfg(cfg);
      const list = await ensureAiModels(cfg);
      setAiList(list);
      const def = currentModelId() || list[0]?.id || "";
      setAiDefault(def);
      // 二级模式：进 AI 页停在一级列表，不自动打开编辑卡片
      setAiDraft(null);
    })();
  }, [tab]);

  const patchTypo = (p: Partial<Typography>) => {
    if (!typography || !onTypographyChange) return;
    onTypographyChange({ ...typography, ...p });
  };

  /** 进二级卡片页：添加 = 全空表单；编辑 = 预填。折叠区每次收起。 */
  function openAiCard(model: AiModelConfig | null) {
    setAiDraft(
      model ?? { id: crypto.randomUUID(), name: "", baseUrl: "", apiKey: "", model: "", effort: "", budget: null, price: null, balance: null },
    );
    setAiAdvanced(false);
    setAiManual(false);
    setAiMsg("");
    setAiTestState({ busy: false, text: "", ok: false });
  }

  /** 二级卡片「测试连接」：对草稿当前值发最小 chat 请求（Key 空则用后端已存 Key） */
  async function testAiDraft() {
    if (!aiDraft || aiTestState.busy) return;
    if (!aiDraft.baseUrl.trim() || !aiDraft.model.trim()) {
      setAiTestState({ busy: false, text: "请先填写接口地址与模型名", ok: false });
      return;
    }
    setAiTestState({ busy: true, text: "测试中…", ok: false });
    try {
      await api.aiTest({ baseUrl: aiDraft.baseUrl.trim(), model: aiDraft.model.trim(), apiKey: aiDraft.apiKey.trim() || undefined });
      setAiTestState({ busy: false, text: "连接成功", ok: true });
    } catch (e) {
      // D160-1：IPC reject 是结构化 {code,message} 对象，String(e) 会显示 [object Object]，统一 errText
      setAiTestState({ busy: false, text: `连接失败：${errText(e)}`, ok: false });
    }
  }

  /** 一级列表「测试」：对已存条目直接测，Key 用后端已存值（不传 apiKey） */
  async function testAiRow(m: AiModelConfig) {
    if (aiRowTest[m.id] === "测试中…") return;
    setAiRowTest((prev) => ({ ...prev, [m.id]: "测试中…" }));
    try {
      await api.aiTest({ baseUrl: m.baseUrl, model: m.model, apiKey: m.apiKey.trim() || undefined });
      setAiRowTest((prev) => ({ ...prev, [m.id]: "✓ 连接成功" }));
    } catch (e) {
      setAiRowTest((prev) => ({ ...prev, [m.id]: `✕ ${errText(e)}` }));
    }
  }

  /** 保存二级卡片：写列表 + 默认项写回后端 → 返回一级列表 */
  async function saveAiDraft() {
    if (!aiDraft) return;
    setAiMsg("");
    const draft: AiModelConfig = {
      ...aiDraft,
      name: aiDraft.name.trim() || aiDraft.model.trim(),
      baseUrl: aiDraft.baseUrl.trim(),
      model: aiDraft.model.trim(),
      apiKey: aiDraft.apiKey.trim(),
    };
    if (!draft.baseUrl || !draft.model) {
      setAiMsg("接口地址与模型名不能为空");
      return;
    }
    const list = aiList.some((m) => m.id === draft.id)
      ? aiList.map((m) => (m.id === draft.id ? draft : m))
      : [...aiList, draft];
    const def = aiDefault || draft.id;
    saveAiModels(list, def);
    setAiList(list);
    setAiDefault(def);
    if (def === draft.id) {
      try {
        await activateAiModel(def);
        setAiCfg(await api.aiConfig());
        invalidateAiConfig();
      } catch (e) {
        setAiMsg(`已保存配置，但切换默认模型失败：${errText(e)}`);
        return;
      }
    }
    // 保存成功 → 回一级列表
    setAiDraft(null);
    setAiMsg("已保存");
  }

  /**
   * 界面缓存白名单（1.5.0 A13）：只清布局记忆。
   * 外观 / 快捷键 / 写作设置 / AI 模型 / 引导状态 / 各作品的树折叠与当前章都不属于缓存，不能碰。
   */
  function clearUiCache() {
    const exact = ["tw.rail.config", "tw.leftReverse", "tw.sidebarSwap", "tw.split", "tw.splitDoc", "tw.leftOpen", "tw.studio.dirWidth"];
    const prefixes = ["tw.panel.", "tw.panelWidths", "tw.leftWidth"];
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (exact.includes(key) || prefixes.some((p) => key.startsWith(p))) doomed.push(key);
    }
    for (const key of doomed) localStorage.removeItem(key);
    location.reload();
  }

  function requestClearUiCache() {
    ask({
      title: "清理界面缓存",
      message: (
        <>
          将清空图标栏自定义、面板宽度、左右栏与分屏状态等界面记忆，并重载窗口。
          <span className="tw-confirm-sub">作品正文、外观主题、快捷键、写作设置与 AI 配置都不会被删除。</span>
        </>
      ),
      confirmText: "清理并重载",
      danger: false,
      onConfirm: clearUiCache,
    });
  }

  async function deleteAiModel(id: string) {
    const list = aiList.filter((m) => m.id !== id);
    setAiList(list);
    const def = aiDefault === id ? (list[0]?.id ?? "") : aiDefault;
    setAiDefault(def);
    saveAiModels(list, def);
    // 2.0.1：这三行以前是 `.catch(() => {})`。`activateAiModel` 会抛「这条模型还没填
    // 接口地址或模型名」，`api.setAiConfig` 现在也会把 ai.json 写盘失败报上来——全被吞掉时
    // 用户只看到「点了删除，没反应」，也不知道后端还留着旧配置。改用本条设置页既有的
    // aiMsg 提示（同 L284 的「已保存配置，但切换默认模型失败」）。
    setAiMsg("");
    try {
      if (def) await activateAiModel(def);
      // 1.6.0 #2：删光模型后把后端配置也清空，AI 入口回到「未配置模型」空态
      else await clearBackendAiConfig();
    } catch (e) {
      setAiMsg(def ? `已删除，但同步默认模型到后端失败：${errText(e)}` : `已删除，但清空后端配置失败：${errText(e)}`);
    }
    setAiCfg(await api.aiConfig().catch(() => null));
  }

  /**
   * 1.8.4：写前上下文预算。留空 = 交还给后端默认值（8000 字）。
   *
   * 这一项**不进模型卡片**：它不是某个模型的参数，而是「这一本书一次问答允许带多少资料」，
   * 所以挂在本页模型列表下方，跟着 ai.json 走，切模型不会丢。
   */
  async function saveContextBudget(raw: string) {
    const text = raw.trim();
    const value = text === "" ? null : Number(text);
    if (value !== null && (!Number.isFinite(value) || value < 2000 || value > 120_000)) {
      setAiMsg("上下文预算要落在 2000–120000 之间");
      return;
    }
    try {
      await api.setAiConfig({ contextBudget: value });
      setAiMsg(value === null ? "上下文预算已恢复默认" : `上下文预算已设为 ${value} 字`);
    } catch (e) {
      setAiMsg(`上下文预算保存失败：${errText(e)}`);
    }
    setAiCfg(await api.aiConfig().catch(() => null));
  }

  async function makeDefault(id: string) {    // 2.0.1：顺序反过来——先让后端接受，成功了才改本地默认项。
    // 反过来做的话，后端拒绝（条目缺地址/写盘失败）时本地已经显示「默认」，
    // 与真正生效的配置不符，而且用户拿不到任何提示。
    try {
      await activateAiModel(id);
    } catch (e) {
      setAiMsg(`设置默认失败：${errText(e)}`);
      setAiCfg(await api.aiConfig().catch(() => null));
      return;
    }
    setAiDefault(id);
    saveAiModels(aiList, id);
    setAiMsg("");
    setAiCfg(await api.aiConfig().catch(() => null));
  }

  // 1.6.0 #9：导航七页平铺（用户 2026-12-09 反馈删掉分组标题）；
  // keywords 供设置搜索匹配（页名 + 各页设置项标题）
  const NAV_TABS: { key: Tab; label: string; keywords: string[] }[] = [
    {
      key: "appearance",
      label: "外观",
      keywords: [
        "主题", "背景主题", "浅色", "深色", "皮肤", "配色",
        ...THEMES.map((t) => t.name),
        "高亮主题", "颜色命名", "网格线", "恢复默认",
      ],
    },
    { key: "typography", label: "排版", keywords: ["字体", "文字颜色", "加粗", "字号", "行高", "行宽", "段间空行", "首行缩进"] },
    { key: "writing", label: "写作", keywords: ["自动滚屏", "自动高亮", "净化", "空行", "空格", "引号", "复制", "粘贴", "久坐提醒", "目标字数"] },
    { key: "interface", label: "界面", keywords: ["简洁", "完整", "档位", "侧栏互换", "分屏", "对照", "标记系统"] },
    { key: "shortcuts", label: "快捷键", keywords: ["改键", "键位", "冲突", "恢复默认"] },
    { key: "library", label: "作品库", keywords: ["库位置", "迁移", "缓存", "清理"] },
    { key: "ai", label: "AI 接入", keywords: ["模型", "接口", "API", "Key", "测试连接", "默认模型", "单价", "余额", "思考"] },
  ];
  // 设置搜索：按页名 / 设置项关键词过滤导航（简单包含匹配，不做全文搜索）
  const [navQuery, setNavQuery] = useState("");
  const query = navQuery.trim().toLowerCase();
  const filteredTabs = query
    ? NAV_TABS.filter(
        (t) =>
          t.label.toLowerCase().includes(query) ||
          t.keywords.some((k) => k.toLowerCase().includes(query)),
      )
    : NAV_TABS;

  return (
    <div className="tw-modal-mask" onClick={closeAll}>
      <div className="tw-modal tw-settings" onClick={(e) => e.stopPropagation()}>
        <div className="tw-modal-head">
          <h2>设置</h2>
          <button className="tw-icon-btn" title="关闭" onClick={closeAll}>✕</button>
        </div>

        <div className="tw-settings-body">
          <nav className="tw-settings-nav">
            {/* 1.6.0 #9：设置搜索——按页名 / 设置项关键词过滤导航，点结果直达该页 */}
            <input
              className="tw-input tw-settings-search"
              type="search"
              value={navQuery}
              placeholder="搜索设置…"
              onChange={(e) => setNavQuery(e.target.value)}
            />
            {filteredTabs.length === 0 && (
              <p className="tw-settings-nav-empty">没有匹配的设置项</p>
            )}
            {filteredTabs.map((t) => (
              <button
                key={t.key}
                className={`tw-settings-tab${tab === t.key ? " active" : ""}`}
                onClick={() => setTab(t.key)}
              >
                {t.label}
              </button>
            ))}
          </nav>

          <div className="tw-settings-content">
            {tab === "appearance" && (
              <>
                {/* 1.6.0 #9 样张：页头 + 作用域徽标 + 标准「标签 + 控件」行 */}
                <PageHead title="外观" scope="global" />
                {/* 1.7.0 #14：原「浅色 / 深色」两档换成十套背景主题选择器。
                    每项 = 色板预览（该套自己的字面色值）+ 中文名 + 一句话定位。 */}
                <section className="tw-set-sec">
                  <h3>背景主题</h3>
                  <div className="tw-theme-grid">
                    {THEMES.map((t) => (
                      <button
                        key={t.id}
                        className={`tw-theme-card${appearance.themeId === t.id ? " active" : ""}`}
                        title={`${t.name} · ${t.desc}`}
                        onClick={() => setAppearance({ themeId: t.id })}
                      >
                        <span className="tw-theme-swatch" style={{ background: t.swatch.paper }}>
                          <span className="tw-theme-swatch-card" style={{ background: t.swatch.card }}>
                            <span className="tw-theme-swatch-line" style={{ background: t.swatch.text }} />
                            <span className="tw-theme-swatch-line short" style={{ background: t.swatch.text }} />
                          </span>
                          <span className="tw-theme-swatch-dot" style={{ background: t.swatch.accent }} />
                        </span>
                        <span className="tw-theme-card-name">
                          {t.name}
                          <span className="tw-theme-card-desc">{t.desc}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                  <p className="tw-set-hint">
                    主题只改界面配色，不动正文内容与排版参数；正文高亮七色按浅 / 深自动取对应方案。
                  </p>
                </section>

                <section className="tw-set-sec">
                  <h3>正文高亮主题</h3>
                  <div className="tw-hl-themes">
                    {THEME_IDS.map((id) => {
                      const t = HIGHLIGHT_THEMES[id];
                      return (
                        <button
                          key={id}
                          className={`tw-hl-theme${appearance.highlightTheme === id ? " active" : ""}`}
                          onClick={() => setAppearance({ highlightTheme: id })}
                        >
                          <div className="tw-hl-theme-name">
                            {t.name}
                            <span className="tw-hl-theme-desc">{t.desc}</span>
                          </div>
                          <div className="tw-hl-theme-swatches">
                            {HIGHLIGHT_KEYS.map((k) => {
                              const c = t[appearance.mode][k];
                              return (
                                <span
                                  key={k}
                                  className="tw-hl-sw"
                                  style={{
                                    background: c.bg,
                                    boxShadow: c.border ? `inset 0 0 0 1px ${c.border}` : undefined,
                                  }}
                                  title={appearance.highlightNames[k]}
                                />
                              );
                            })}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </section>

                <section className="tw-set-sec">
                  <h3>高亮颜色命名</h3>
                  <p className="tw-set-hint">
                    给每个颜色起你自己认得的名字（如「感情戏」「待修改」），正文标记工具条与筛选菜单都会显示这个名字。
                  </p>
                  <div className="tw-hl-names">
                    {HIGHLIGHT_KEYS.map((k: HighlightKey) => {
                      const c = highlightColorOf(k, appearance.mode);
                      return (
                        <label key={k} className="tw-hl-name">
                          <span
                            className="tw-hl-sw"
                            style={{
                              background: c.bg,
                              boxShadow: c.border ? `inset 0 0 0 1px ${c.border}` : undefined,
                            }}
                          />
                          <input
                            value={appearance.highlightNames[k]}
                            maxLength={12}
                            placeholder={HIGHLIGHT_DEFAULT_NAMES[k]}
                            onChange={(e) =>
                              setAppearance({ highlightNames: { [k]: e.target.value } })
                            }
                          />
                        </label>
                      );
                    })}
                  </div>
                  <button
                    className="tw-link"
                    onClick={() => setAppearance({ highlightNames: { ...HIGHLIGHT_DEFAULT_NAMES } })}
                  >
                    恢复默认命名
                  </button>
                </section>

                <section className="tw-set-sec">
                  <h3>网格线</h3>
                  <div className="tw-row">
                    <span className="tw-row-label">样式</span>
                    <div className="tw-seg">
                      {(
                        [
                          ["none", "无"],
                          ["solid", "实线"],
                          ["dashed", "虚线"],
                        ] as [GridLineStyle, string][]
                      ).map(([v, label]) => (
                        <button
                          key={v}
                          className={`tw-seg-btn${appearance.gridLine === v ? " active" : ""}`}
                          onClick={() => setAppearance({ gridLine: v })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="tw-row">
                    <span className="tw-row-label">颜色</span>
                    <ColorField
                      label="网格线颜色"
                      value={appearance.gridColor || gridDefaultColor(appearance.themeId)}
                      text={appearance.gridColor || "默认"}
                      onChange={(hex) => setAppearance({ gridColor: hex })}
                    />
                    {appearance.gridColor && (
                      <button className="tw-link" onClick={() => setAppearance({ gridColor: "" })}>
                        恢复默认
                      </button>
                    )}
                  </div>
                  <p className="tw-set-hint">
                    网格线按字号 / 行高 / 行宽实时绘制，只在编辑器内显示，导出一律不带。
                  </p>
                </section>

                {/* 1.8.0：纸面装饰层（主题自带底图）总开关 */}
                <section className="tw-set-sec">
                  <h3>纸张装饰</h3>
                  <div className="tw-row">
                    <span className="tw-row-label">底图</span>
                    <div className="tw-seg">
                      {(
                        [
                          [true, "显示"],
                          [false, "关闭"],
                        ] as [boolean, string][]
                      ).map(([v, label]) => (
                        <button
                          key={String(v)}
                          className={`tw-seg-btn${appearance.paperDeco === v ? " active" : ""}`}
                          onClick={() => setAppearance({ paperDeco: v })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <p className="tw-set-hint">
                    主题自带的纸面底图：宣纸的帘纹、青瓷的冰裂、石墨的网格点、终端的扫描线、烛夜的暖光衰减；其余主题是纯净纸面。
                    只在编辑器内显示，导出一律不带。
                  </p>
                </section>

                {/* 1.5.0 A13：外观恢复默认归外观页自己管，不再混在「清缓存」里 */}
                <section className="tw-set-sec">
                  <h3>恢复默认</h3>
                  <p className="tw-set-hint">
                    把背景主题、高亮配色方案、各色命名、网格线、纸张装饰全部恢复出厂；不影响作品正文与排版参数。
                  </p>
                  <div className="tw-row">
                    <button
                      className="tw-btn"
                      onClick={() =>
                        ask({
                          title: "恢复默认外观",
                          message: "确定把主题、高亮配色与命名、网格线、纸张装饰全部恢复默认？你自定义过的外观会被覆盖。",
                          confirmText: "恢复默认",
                          danger: false,
                          onConfirm: () => {
                            resetAppearance();
                            setAppearanceMsg("已恢复默认外观");
                          },
                        })
                      }
                    >
                      恢复默认外观
                    </button>
                    {appearanceMsg && <span className="tw-set-hint">{appearanceMsg}</span>}
                  </div>
                </section>
              </>
            )}

            {tab === "typography" && (
              <>
                {/* 1.6.0 #9：页头 + 「本作品」徽标；书架打开时保留空态提示 */}
                <PageHead title="排版" scope="project" />
                {!typography ? (
                  <p className="tw-set-hint">排版参数按作品保存，进入某个作品后在这里修改。</p>
                ) : (
                  <>
                    <section className="tw-set-sec">
                      <h3>字体</h3>
                      <div className="tw-row">
                        <span className="tw-row-label">正文字体</span>
                        <select
                          className="tw-select"
                          value={typography.font}
                          onChange={(e) => patchTypo({ font: e.target.value })}
                        >
                          {allFontOptions().map((f) => (
                            <option key={f.id} value={f.id}>
                              {f.label}
                            </option>
                          ))}
                        </select>
                        <input
                          ref={fontFileRef}
                          type="file"
                          accept=".ttf,.otf,.woff,.woff2"
                          hidden
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            if (!file) return;
                            void importUserFont(file)
                              .then((meta) => {
                                patchTypo({ font: meta.id });
                                setFontMsg(`已添加：${meta.family}`);
                              })
                              .catch((err: unknown) =>
                                setFontMsg(err instanceof Error ? err.message : "字体导入失败"),
                              )
                              .finally(() => {
                                if (fontFileRef.current) fontFileRef.current.value = "";
                              });
                          }}
                        />
                        <button className="tw-link" onClick={() => fontFileRef.current?.click()}>
                          ＋ 添加字体
                        </button>
                        {fontMsg && <span className="tw-row-value">{fontMsg}</span>}
                      </div>
                      <div className="tw-row">
                        <span className="tw-row-label">文字颜色</span>
                        <ColorField
                          label="正文文字颜色"
                          value={typography.fontColor || cssColor("--body-color-default", "#2a2620")}
                          text={typography.fontColor || "跟随主题"}
                          onChange={(hex) => patchTypo({ fontColor: hex })}
                        />
                        {typography.fontColor && (
                          <button className="tw-link" onClick={() => patchTypo({ fontColor: "" })}>
                            恢复默认
                          </button>
                        )}
                      </div>
                      {/* 1.6.0 #9：加粗从颜色行尾的 checkbox 拆成独立 Toggle 行 */}
                      <Toggle
                        checked={typography.bold}
                        onChange={(on) => patchTypo({ bold: on })}
                        label="正文加粗"
                      />
                    </section>

                    <section className="tw-set-sec">
                      <h3>版式</h3>
                      <div className="tw-row">
                        <span className="tw-row-label">字号</span>
                        <input
                          className="tw-slider"
                          type="range"
                          min={TYPOGRAPHY_LIMITS.fontSize.min}
                          max={TYPOGRAPHY_LIMITS.fontSize.max}
                          step={TYPOGRAPHY_LIMITS.fontSize.step}
                          value={typography.fontSize}
                          onChange={(e) => patchTypo({ fontSize: Number(e.target.value) })}
                        />
                        <span className="tw-row-value">{typography.fontSize}px</span>
                      </div>
                      <div className="tw-row">
                        <span className="tw-row-label">行高</span>
                        <input
                          className="tw-slider"
                          type="range"
                          min={TYPOGRAPHY_LIMITS.lineHeight.min}
                          max={TYPOGRAPHY_LIMITS.lineHeight.max}
                          step={TYPOGRAPHY_LIMITS.lineHeight.step}
                          value={typography.lineHeight}
                          onChange={(e) => patchTypo({ lineHeight: Number(e.target.value) })}
                        />
                        <span className="tw-row-value">{typography.lineHeight.toFixed(1)}</span>
                      </div>
                      <div className="tw-row">
                        <span className="tw-row-label">行宽</span>
                        <input
                          className="tw-slider"
                          type="range"
                          min={TYPOGRAPHY_LIMITS.lineWidth.min}
                          max={TYPOGRAPHY_LIMITS.lineWidth.max}
                          step={TYPOGRAPHY_LIMITS.lineWidth.step}
                          value={typography.lineWidth}
                          onChange={(e) => patchTypo({ lineWidth: Number(e.target.value) })}
                        />
                        <span className="tw-row-value">{typography.lineWidth}px</span>
                      </div>
                      {/* 1.6.0 #9：并排 checkbox 拆成两条 Toggle 标准行 */}
                      <Toggle
                        checked={typography.emptyLineOnParagraph}
                        onChange={(on) => patchTypo({ emptyLineOnParagraph: on })}
                        label="段间空行"
                      />
                      <Toggle
                        checked={typography.textIndent}
                        onChange={(on) => patchTypo({ textIndent: on })}
                        label="首行缩进"
                      />
                    </section>
                  </>
                )}
              </>
            )}

            {tab === "writing" && (
              <>
                {/* 1.6.0 #9 样张：拼句控件全部改「标签 + 控件」标准行；开关统一为 Toggle */}
                <PageHead title="写作" scope="global" />
                <section className="tw-set-sec">
                  <h3>自动滚屏</h3>
                  <div className="tw-row">
                    <span className="tw-row-label">触发时机</span>
                    <div className="tw-seg">
                      <button
                        className={`tw-seg-btn${writing.lineScroll === "newline" ? " active" : ""}`}
                        onClick={() => setWritingSettings({ lineScroll: "newline" })}
                      >换行时</button>
                      <button
                        className={`tw-seg-btn${writing.lineScroll === "enter" ? " active" : ""}`}
                        onClick={() => setWritingSettings({ lineScroll: "enter" })}
                      >回车时</button>
                    </div>
                  </div>
                  <div className="tw-row">
                    <span className="tw-row-label">触发位置</span>
                    <select
                      className="tw-select"
                      value={writing.bottomSpace}
                      onChange={(e) => setWritingSettings({ bottomSpace: Number(e.target.value) })}
                    >
                      {BOTTOM_SPACE_OPTIONS.map((v) => (
                        <option key={v} value={v}>可视区 {Math.round((1 - v) * 100)}% 高度</option>
                      ))}
                    </select>
                  </div>
                  <p className="tw-set-hint">内容达到所选高度时自动滚屏；滚轮只滚动正文不会切章。</p>
                </section>

                <section className="tw-set-sec">
                  <h3>自动高亮</h3>
                  <Toggle
                    checked={writing.autoHighlightRole}
                    onChange={(on) => setWritingSettings({ autoHighlightRole: on })}
                    label="自动高亮角色名"
                  />
                  <Toggle
                    checked={writing.autoHighlightSetting}
                    onChange={(on) => setWritingSettings({ autoHighlightSetting: on })}
                    label="自动高亮设定词"
                  />
                  <div className="tw-row">
                    <span className="tw-row-label">标记时机</span>
                    <select
                      className="tw-select"
                      value={writing.highlightOccurrence}
                      onChange={(e) => setWritingSettings({ highlightOccurrence: e.target.value as WritingSettings["highlightOccurrence"] })}
                    >
                      <option value="first">单个章节首次出现</option>
                      <option value="every">每次出现</option>
                    </select>
                  </div>
                  <div className="tw-row">
                    <span className="tw-row-label">标记样式</span>
                    <select
                      className="tw-select"
                      value={writing.highlightFormat}
                      onChange={(e) => setWritingSettings({ highlightFormat: e.target.value as WritingSettings["highlightFormat"] })}
                    >
                      <option value="underline">下划线 + 高亮</option>
                      <option value="only">仅高亮</option>
                    </select>
                  </div>
                  <p className="tw-set-hint">可在角色 / 设定目录的分类右键菜单设置单个分类的高亮色。</p>
                </section>

                <section className="tw-set-sec">
                  <h3>净化与输入</h3>
                  <Toggle
                    checked={writing.stripEmptyLines}
                    onChange={(on) => setWritingSettings({ stripEmptyLines: on })}
                    label="段间取消多余空行"
                  />
                  <Toggle
                    checked={writing.stripSpaces}
                    onChange={(on) => setWritingSettings({ stripSpaces: on })}
                    label="段间取消多余空格"
                  />
                  <Toggle
                    checked={writing.autoQuote}
                    onChange={(on) => setWritingSettings({ autoQuote: on })}
                    label="引号等双符号自动补齐"
                  />
                  <p className="tw-set-hint">净化在「一键排版」时生效。</p>
                </section>

                <section className="tw-set-sec">
                  <h3>复制粘贴</h3>
                  <Toggle
                    checked={writing.copyWithFormat}
                    onChange={(on) => setWritingSettings({ copyWithFormat: on })}
                    label="复制时包含格式（首行缩进 + 段间空行）"
                  />
                  <p className="tw-set-hint">默认不含格式，复制为纯文本。Ctrl+C / Ctrl+X 同样遵循此设置。</p>
                </section>

                <section className="tw-set-sec">
                  <h3>写作提醒</h3>
                  <div className="tw-row">
                    <span className="tw-row-label">久坐提醒</span>
                    <input
                      className="tw-input tw-num"
                      type="number"
                      min={1}
                      max={240}
                      value={writing.sitMinutes}
                      onChange={(e) => setWritingSettings({ sitMinutes: Number(e.target.value) })}
                    />
                    <span className="tw-set-unit">分钟</span>
                  </div>
                  <p className="tw-set-hint">连续码字达到时长后提醒休息；10 分钟无输入重新计时。</p>
                  <div className="tw-row">
                    <span className="tw-row-label">目标字数</span>
                    <input
                      className="tw-input tw-num"
                      type="number"
                      min={100}
                      max={100000}
                      value={writing.targetWords}
                      onChange={(e) => setWritingSettings({ targetWords: Number(e.target.value) })}
                    />
                    <span className="tw-set-unit">字 / 章</span>
                  </div>
                  <p className="tw-set-hint">全部章节共用；写到目标 − 500 字时提示收尾。</p>
                </section>
              </>
            )}

            {tab === "interface" && (
              <>
                {/* 1.6.0 #9：页头 + 标准行 + Toggle；置灰假开关「标记系统」改说明文字 */}
                <PageHead title="界面" scope="global" />
                <section className="tw-set-sec">
                  <h3>界面档位</h3>
                  <div className="tw-row">
                    <span className="tw-row-label">档位</span>
                    <div className="tw-seg">
                      <button
                        className={`tw-seg-btn${writing.uiLevel === "simple" ? " active" : ""}`}
                        onClick={() => setWritingSettings({ uiLevel: "simple" })}
                      >简洁</button>
                      <button
                        className={`tw-seg-btn${writing.uiLevel === "full" ? " active" : ""}`}
                        onClick={() => setWritingSettings({ uiLevel: "full" })}
                      >完整</button>
                    </div>
                  </div>
                  <p className="tw-set-hint">这里切换档位；简洁档收起非常用入口。</p>
                </section>
                <section className="tw-set-sec">
                  <h3>侧栏布局</h3>
                  <Toggle
                    checked={sidebarSwap}
                    onChange={applySidebarSwap}
                    label="左右侧栏互换"
                  />
                  <p className="tw-set-hint">
                    开启后左侧依次是「图标按钮 → 面板目录 → 面板内容」，章节树移到右侧；拖宽与折叠照旧。
                  </p>
                </section>
                <section className="tw-set-sec">
                  <h3>高级功能</h3>
                  <Toggle
                    checked={splitOn}
                    onChange={(on) => {
                      setSplitOn(on);
                      localStorage.setItem("tw.split", on ? "1" : "0");
                      // 写作页监听这个事件同步开关状态
                      window.dispatchEvent(new Event("tw:split-changed"));
                    }}
                    label="分屏对照（写作区右侧打开只读对照栏）"
                  />
                  {/* 1.6.0 #9：不是可操作项就不该长得像开关——原置灰假 checkbox 改为一行说明 */}
                  <p className="tw-set-hint">标记系统（高亮 / 伏笔 / 角色 / 设定 / 批注 / 状态）已内置，无需开关。</p>
                </section>
              </>
            )}

            {tab === "shortcuts" && (
              <>
              {/* 1.6.0 #9：页头 + 作用域徽标 */}
              <PageHead title="快捷键" scope="global" />
              <section className="tw-set-sec">
                <h3>改键</h3>
                <p className="tw-set-hint">点右侧按键后直接按新组合；Esc 取消录制。冲突的组合不会被保存。</p>
                {["写作", "面板", "其他"].map((group) => (
                  <div key={group}>
                    <h4 className="tw-set-sub">{group}</h4>
                    {SHORTCUT_ACTIONS.filter((a) => a.group === group).map((a) => (
                      <div className="tw-row" key={a.key}>
                        <span className="tw-row-label">{a.label}</span>
                        <button
                          className={`tw-keycap${capturing === a.key ? " capturing" : ""}`}
                          onClick={() => { setCapturing(a.key); setShortcutMsg(""); }}
                        >
                          {capturing === a.key ? "请按键…" : shortcuts[a.key]}
                        </button>
                        {shortcuts[a.key] !== DEFAULT_SHORTCUTS[a.key] && (
                          <button className="tw-link" onClick={() => setShortcut(a.key, DEFAULT_SHORTCUTS[a.key])}>
                            默认
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                ))}
                <div className="tw-row">
                  <button
                    className="tw-btn"
                    onClick={() =>
                      ask({
                        title: "恢复默认键位",
                        message: "确定把全部快捷键恢复成默认键位？你自定义过的绑定会被覆盖。",
                        confirmText: "恢复默认",
                        danger: false,
                        onConfirm: () => {
                          resetShortcuts();
                          setShortcutMsg("已恢复默认");
                        },
                      })
                    }
                  >
                    恢复全部默认
                  </button>
                  {shortcutMsg && <span className="tw-set-hint">{shortcutMsg}</span>}
                </div>
              </section>
              </>
            )}

            {/* 1.6.0 #9：原来两个 tab==="library" 块（作品库 / 界面缓存）合并为一块，顺序可控 */}
            {tab === "library" && (
              <>
                <PageHead title="作品库" scope="global" />
                <section className="tw-set-sec">
                  <h3>作品库</h3>
                  <p className="tw-set-hint">默认在「文档\TaleWeaver」，不可写时自动回退。迁移 = 移动（复制成功后删除原库）。</p>
                  <button className="tw-btn" onClick={() => setShowLocation(true)}>更改位置 / 迁移</button>
                </section>
                <section className="tw-set-sec">
                  <h3>界面缓存</h3>
                  <p className="tw-set-hint">
                    只清界面布局记忆：图标栏自定义、各面板宽度、左右栏互换与倒序、分屏状态、大纲导图目录宽度。
                    作品正文、外观主题、快捷键、写作设置、AI 配置都不动。
                  </p>
                  <button className="tw-btn" onClick={requestClearUiCache}>清理界面缓存并重载</button>
                </section>
              </>
            )}
            {tab === "ai" && (
              <>
              {/* 1.6.0 #9：页头 + 「全局」徽标（一二级都保留页头） */}
              <PageHead title="AI 接入" scope="global" />
              <section className="tw-set-sec">
                {!aiDraft ? (
                  <>
                    {/* 一级：模型列表（1.6.0 #3 二级模式） */}
                    <h3>模型列表（可配多个，设一个默认）</h3>
                    <p className="tw-set-hint">每条都是完整配置（接口 + Key + 模型名）。AI 助手左上角的模型下拉会列出全部条目，默认项排第一。</p>
                    {aiList.length === 0 && (
                      <div className="tw-ai-empty">
                        <p>还没有模型。</p>
                        <p className="tw-set-hint">点下方「＋ 添加模型」，填入接口地址、API Key 与模型名即可接入。</p>
                      </div>
                    )}
                    <div className="tw-ai-list">
                      {aiList.map((m) => (
                        <div key={m.id} className={`tw-ai-item${m.id === aiDefault ? " active" : ""}`}>
                          <div className="tw-ai-item-main">
                            <span className="tw-ai-item-name" title={`${m.baseUrl} · ${m.model}`}>{m.name}</span>
                            {m.id === aiDefault ? (
                              <span className="tw-ai-default">默认</span>
                            ) : (
                              <button className="tw-link" onClick={() => void makeDefault(m.id)}>设为默认</button>
                            )}
                            <span className="tw-ai-item-actions">
                              <button className="tw-btn" onClick={() => openAiCard(m)}>编辑</button>
                              <button className="tw-btn" disabled={aiRowTest[m.id] === "测试中…"} onClick={() => void testAiRow(m)}>测试</button>
                              <button
                                className="tw-btn"
                                onClick={() =>
                                  ask({
                                    title: "删除模型",
                                    message: (
                                      <>
                                        确定删除模型「{m.name}」？接口地址与 Key 会一并清除，删除后无法恢复。
                                        {m.id === aiDefault && (
                                          <span className="tw-confirm-sub">它是当前默认模型，删除后会自动改用列表里的第一个。</span>
                                        )}
                                      </>
                                    ),
                                    onConfirm: () => void deleteAiModel(m.id),
                                  })
                                }
                              >
                                删除
                              </button>
                            </span>
                          </div>
                          {aiRowTest[m.id] && <p className="tw-set-hint tw-ai-item-test">{aiRowTest[m.id]}</p>}
                        </div>
                      ))}
                    </div>
                    <div className="tw-row">
                      <button className="tw-btn primary" onClick={() => openAiCard(null)}>＋ 添加模型</button>
                      {aiMsg && <span className="tw-set-hint">{aiMsg}</span>}
                    </div>
                    <p className="tw-set-hint">
                      {aiList.length === 0
                        ? "未配置模型 · AI 功能接入后可用"
                        : aiCfg
                          ? `当前默认：${aiCfg.baseUrl && aiCfg.model ? (aiList.find((m) => m.id === aiDefault)?.name ?? aiCfg.model) : "未配置模型"}${aiCfg.hasKey ? "" : " · 未填 API Key"} · 累计 ${aiCfg.usage.total} token${aiCfg.cost !== null && aiCfg.cost !== undefined ? ` · 费用 ¥${aiCfg.cost.toFixed(4)}` : ""}`
                          : ""}
                    </p>
                    <div className="tw-field">
                      <span>写前上下文预算（字符数）</span>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <input
                          key={`budget-${aiCfg?.contextBudget ?? "none"}`}
                          className="tw-input tw-num"
                          style={{ width: 110 }}
                          type="number"
                          min={2000}
                          max={120000}
                          step={1000}
                          defaultValue={aiCfg?.contextBudget ?? ""}
                          placeholder={String(aiCfg?.contextBudgetDefault ?? 8000)}
                          onBlur={(e) => void saveContextBudget(e.target.value)}
                        />
                        <button className="tw-btn" onClick={() => void saveContextBudget("")}>恢复默认</button>
                      </div>
                    </div>
                    <p className="tw-set-hint">
                      每次问答最多带进多少字：本章章纲、上一章结尾、命中的角色与设定按优先级装到这个数为止。
                      数值越大给模型的资料越多，花掉的 token 也越多（2000–120000）。
                    </p>
                  </>
                ) : (
                  <>
                    {/* 二级：添加 / 编辑详细卡片（1.6.0 #3） */}
                    <div className="tw-ai-card-head">
                      <button className="tw-link" onClick={() => { setAiDraft(null); setAiMsg(""); }}>← 返回</button>
                      <h3>{aiList.some((m) => m.id === aiDraft.id) ? "编辑模型" : "添加模型"}</h3>
                    </div>
                    <div className="tw-ai-card">
                      <label className="tw-field"><span>名称（下拉里显示，留空用模型名）</span>
                        <input className="tw-input" value={aiDraft.name} onChange={(e) => setAiDraft({ ...aiDraft, name: e.target.value })} placeholder="如：DeepSeek 主力" />
                      </label>
                      <label className="tw-field"><span>接口地址</span>
                        <input className="tw-input" value={aiDraft.baseUrl} onChange={(e) => setAiDraft({ ...aiDraft, baseUrl: e.target.value })} placeholder="https://api.deepseek.com" />
                      </label>
                      <label className="tw-field"><span>API Key（编辑时留空 = 保留后端已保存的 Key）</span>
                        <input className="tw-input" type="password" value={aiDraft.apiKey} onChange={(e) => setAiDraft({ ...aiDraft, apiKey: e.target.value })} placeholder="sk-..." />
                      </label>
                      <label className="tw-field"><span>模型名</span>
                        <input className="tw-input" value={aiDraft.model} onChange={(e) => setAiDraft({ ...aiDraft, model: e.target.value })} placeholder="deepseek-chat" />
                      </label>
                      <div className="tw-row">
                        <button className="tw-btn" disabled={aiTestState.busy} onClick={() => void testAiDraft()}>
                          {aiTestState.busy ? "测试中…" : "测试连接"}
                        </button>
                        {aiTestState.text && (
                          <span className={`tw-set-hint${aiTestState.ok ? " tw-ai-test-ok" : aiTestState.busy ? "" : " tw-ai-test-fail"}`}>{aiTestState.text}</span>
                        )}
                      </div>

                      {/* 高级设置折叠区：思考字段按平台动态 + 单价 + 余额（用户 2026-12-09 拍板①） */}
                      <button className="tw-link tw-ai-adv-toggle" onClick={() => setAiAdvanced((v) => !v)}>
                        {aiAdvanced ? "▾ 高级设置" : "▸ 高级设置"}
                      </button>
                      {aiAdvanced && (() => {
                        const kind = thinkingKind(aiDraft.baseUrl, aiDraft.model);
                        return (
                          <div className="tw-ai-adv">
                            {kind === "effort" && (
                              <label className="tw-field"><span>思考强度 reasoning_effort</span>
                                <select className="tw-select" value={aiDraft.effort ?? ""} onChange={(e) => setAiDraft({ ...aiDraft, effort: e.target.value })}>
                                  <option value="">不设置</option>
                                  <option value="low">low（低）</option>
                                  <option value="medium">medium（中）</option>
                                  <option value="high">high（高）</option>
                                </select>
                              </label>
                            )}
                            {kind === "budget" && (
                              <label className="tw-field"><span>思考 token 预算（可空）</span>
                                <input className="tw-input" type="number" min={0} value={aiDraft.budget ?? ""} onChange={(e) => setAiDraft({ ...aiDraft, budget: e.target.value === "" ? null : Number(e.target.value) })} placeholder="如 2048" />
                              </label>
                            )}
                            {kind === "model" && (
                              <label className="tw-field"><span>思考模型（可空，推理 / 快速切换用）</span>
                                <input className="tw-input" value={aiDraft.thinkingModel ?? ""} onChange={(e) => setAiDraft({ ...aiDraft, thinkingModel: e.target.value })} placeholder="deepseek-reasoner" />
                              </label>
                            )}
                            {kind === "none" && !aiManual && (
                              <p className="tw-set-hint">
                                该平台未识别到统一的思考标准，思考设置已隐藏。中转站 / 新模型可
                                <button className="tw-link" onClick={() => setAiManual(true)}>手动配置</button>
                              </p>
                            )}
                            {(kind === "none" && aiManual) && (
                              <>
                                <label className="tw-field"><span>思考模型（可空）</span>
                                  <input className="tw-input" value={aiDraft.thinkingModel ?? ""} onChange={(e) => setAiDraft({ ...aiDraft, thinkingModel: e.target.value })} />
                                </label>
                                <label className="tw-field"><span>思考强度 reasoning_effort（可空）</span>
                                  <select className="tw-select" value={aiDraft.effort ?? ""} onChange={(e) => setAiDraft({ ...aiDraft, effort: e.target.value })}>
                                    <option value="">不设置</option>
                                    <option value="low">low（低）</option>
                                    <option value="medium">medium（中）</option>
                                    <option value="high">high（高）</option>
                                  </select>
                                </label>
                                <label className="tw-field"><span>思考 token 预算（可空）</span>
                                  <input className="tw-input" type="number" min={0} value={aiDraft.budget ?? ""} onChange={(e) => setAiDraft({ ...aiDraft, budget: e.target.value === "" ? null : Number(e.target.value) })} />
                                </label>
                              </>
                            )}
                            <label className="tw-field"><span>单价（元 / token，可空）</span>
                              <input className="tw-input" type="number" min={0} step="any" value={aiDraft.price ?? ""} onChange={(e) => setAiDraft({ ...aiDraft, price: e.target.value === "" ? null : Number(e.target.value) })} placeholder="如 0.000002" />
                            </label>
                            <label className="tw-field"><span>余额（元，可空，手动维护）</span>
                              <input className="tw-input" type="number" min={0} step="any" value={aiDraft.balance ?? ""} onChange={(e) => setAiDraft({ ...aiDraft, balance: e.target.value === "" ? null : Number(e.target.value) })} placeholder="如 100" />
                            </label>
                          </div>
                        );
                      })()}

                      <div className="tw-row">
                        <button className="tw-btn primary" onClick={() => void saveAiDraft()}>保存</button>
                        <button className="tw-btn" onClick={() => { setAiDraft(null); setAiMsg(""); }}>取消</button>
                        {aiMsg && <span className="tw-set-hint">{aiMsg}</span>}
                      </div>
                    </div>
                  </>
                )}
              </section>
              </>
            )}
          </div>
        </div>

        {/* 版本号常驻底部：装完能判断是哪一版；不硬编码，走 Tauri 运行时读取 */}
        <div className="tw-settings-foot">
          <span className="tw-settings-version">
            TaleWeaver · 故事编织者{appVersion && ` v${appVersion}`}
          </span>
        </div>
      </div>

      {showLocation && (
        <LibraryLocationModal
          onClose={() => setShowLocation(false)}
          onChanged={() => {
            setShowLocation(false);
            onLibraryChanged?.();
          }}
        />
      )}
      {dialog}
    </div>
  );
}
