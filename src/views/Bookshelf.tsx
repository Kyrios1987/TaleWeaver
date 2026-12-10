import { useEffect, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { api } from "../api/client";
import { loadPrefs, loadLastSession, clearLastSession, type LastSession } from "../components/Onboarding";
import SettingsModal, { type SettingsTab } from "../components/SettingsModal";
import { Cover, CoverEditor, type CoverValue } from "../components/Cover";
import {
  DEFAULT_COVER_COLOR,
  DEFAULT_ICON_BY_TYPE,
  DEFAULT_ICON_COLOR,
  STATUSES,
  statusOf,
  type ProjectStatus,
} from "../covericons";
import type { ProjectSummary, ProjectType } from "../types";
import { errText } from "../errors";

const TYPE_NAMES: Record<ProjectType, string> = {
  novel: "小说",
  film: "影视剧本",
  stage: "舞台剧本",
  short: "短剧",
  animation: "动漫",
};

const IMAGE_FILTER = {
  name: "图片",
  extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"],
};

const PACKAGE_FILTER = {
  name: "TaleWeaver 作品包",
  extensions: ["twbook", "zip"],
};

const MANUSCRIPT_FILTER = {
  name: "文稿",
  extensions: ["txt", "md", "markdown", "docx"],
};

/** 文件名里不能出现的字符换成下划线（导出作品包时用作默认文件名） */
function safeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, "_").trim() || "作品";
}

/** 编辑时长：不足 1 小时显示分钟，否则显示小时（最多一位小数） */
function formatMinutes(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} 分钟`;
  const hours = m / 60;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} 小时`;
}

function formatWords(words: number): string {
  return Math.max(0, Math.round(words)).toLocaleString("zh-CN");
}


/** 作品的有效封面：老作品没存过图标时按类型补一个默认图标 */
function coverOf(p: ProjectSummary, imageUrl: string | null): CoverValue {
  return {
    coverColor: p.coverColor ?? DEFAULT_COVER_COLOR,
    icon: p.icon ?? (p.type ? DEFAULT_ICON_BY_TYPE[p.type] : "h-feather"),
    iconColor: p.iconColor ?? DEFAULT_ICON_COLOR,
    imageUrl,
  };
}

interface Props {
  onOpen: (projectId: string) => void;
  onResume: (session: LastSession) => void;
  /**
   * 1.8.2 P1#6：主窗收到脑图窗的 `tw:open-settings` 后交下来的「打开设置到某页」请求。
   * 只有书架当前可见时才非 null——后台隐藏的书架不该抢着弹窗。
   */
  settingsRequest?: { tab: SettingsTab; seq: number } | null;
  /** 消费掉上面的请求（主窗据此清空，避免切回来时又弹一次） */
  onSettingsRequestDone?: () => void;
}

/** 新建 / 编辑共用的表单状态 */
interface FormState {
  title: string;
  author: string;
  status: ProjectStatus;
  coverColor: string;
  icon: string;
  iconColor: string;
  /** 刚选中的本地图片路径（尚未导入作品） */
  imagePath: string | null;
  /** 预览用的 data URL */
  imageUrl: string | null;
  /** 编辑时：原封面图片是否被明确去掉 */
  imageCleared: boolean;
}

function emptyForm(type: ProjectType): FormState {
  return {
    title: "",
    author: "",
    status: "未归类",
    coverColor: DEFAULT_COVER_COLOR,
    icon: DEFAULT_ICON_BY_TYPE[type],
    iconColor: DEFAULT_ICON_COLOR,
    imagePath: null,
    imageUrl: null,
    imageCleared: false,
  };
}

export default function Bookshelf({ onOpen, onResume, settingsRequest, onSettingsRequestDone }: Props) {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // 封面图片（projectId -> data URL）
  const [coverImages, setCoverImages] = useState<Record<string, string>>({});

  const [creating, setCreating] = useState(false);
  const [type, setType] = useState<ProjectType>(() =>
    loadPrefs()?.type === "script" ? "film" : "novel",
  );
  const [form, setForm] = useState<FormState>(() => emptyForm("novel"));
  const [busy, setBusy] = useState(false);

  const [editing, setEditing] = useState<ProjectSummary | null>(null);
  const [deleting, setDeleting] = useState<ProjectSummary | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // 1.5.0 C12：库位置只留设置里那一处入口，书架按钮跳过去（不再各开一套弹窗）
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("appearance");
  const [showSettings, setShowSettings] = useState(false);
  // 1.8.2 P1#6：跨窗「去设置」——按请求里的页名开弹窗，然后回一句「收了」。
  useEffect(() => {
    if (!settingsRequest) return;
    setSettingsTab(settingsRequest.tab);
    setShowSettings(true);
    onSettingsRequestDone?.();
  }, [settingsRequest, onSettingsRequestDone]);
  // 「继续上次」：只在记录的作品仍存在时显示
  const [last, setLast] = useState<LastSession | null>(null);
  // 拖拽改状态
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropStatus, setDropStatus] = useState<ProjectStatus | null>(null);

  async function refresh() {
    setLoading(true);
    setError(null);
    try {
      const list = await api.listProjects();
      setProjects(list);
      // 封面图片逐部读取；某部失败不影响其他
      const entries = await Promise.all(
        list.map(async (p) => {
          if (!p.coverImage) return [p.id, ""] as const;
          try {
            const r = await api.readAsset(p.id, p.coverImage);
            return [p.id, r.dataUrl] as const;
          } catch {
            return [p.id, ""] as const;
          }
        }),
      );
      setCoverImages(Object.fromEntries(entries.filter(([, url]) => url)));
      // 「继续上次」记录的作品若已不存在，清掉记录
      const session = loadLastSession();
      if (session && list.some((p) => p.id === session.projectId)) {
        setLast(session);
      } else {
        if (session) clearLastSession();
        setLast(null);
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    refresh();
  }, []);

  function patchForm(next: Partial<FormState>) {
    setForm((prev) => ({ ...prev, ...next }));
  }

  async function pickImage() {
    setError(null);
    try {
      const picked = await open({
        directory: false,
        multiple: false,
        title: "选择封面图片",
        filters: [IMAGE_FILTER],
      });
      if (typeof picked !== "string" || !picked) return;
      setBusy(true);
      const r = await api.previewImage(picked);
      patchForm({ imagePath: picked, imageUrl: r.dataUrl, imageCleared: false });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  function openCreate() {
    setForm(emptyForm(type));
    setCreating(true);
  }

  async function handleCreate() {
    const name = form.title.trim();
    if (!name) return;
    setBusy(true);
    try {
      const created = await api.createProject(type, name, {
        author: form.author.trim(),
        status: form.status,
        coverColor: form.coverColor,
        icon: form.icon,
        iconColor: form.iconColor,
      });
      // 封面图片要等作品目录建好才能复制进去
      if (form.imagePath) {
        const { asset } = await api.importAsset(created.id, form.imagePath);
        await api.updateProjectInfo(created.id, { coverImage: asset });
      }
      setCreating(false);
      onOpen(created.id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  function openEdit(p: ProjectSummary) {
    setEditing(p);
    setForm({
      title: p.title,
      author: p.author ?? "",
      status: statusOf(p.status),
      coverColor: p.coverColor ?? DEFAULT_COVER_COLOR,
      icon: p.icon ?? (p.type ? DEFAULT_ICON_BY_TYPE[p.type] : "h-feather"),
      iconColor: p.iconColor ?? DEFAULT_ICON_COLOR,
      imagePath: null,
      imageUrl: coverImages[p.id] ?? null,
      imageCleared: false,
    });
  }

  async function saveEdit() {
    if (!editing) return;
    const name = form.title.trim();
    if (!name) return;
    setBusy(true);
    try {
      const patch: Record<string, unknown> = {
        title: name,
        author: form.author.trim(),
        status: form.status,
        coverColor: form.coverColor,
        icon: form.icon,
        iconColor: form.iconColor,
      };
      if (form.imagePath) {
        const { asset } = await api.importAsset(editing.id, form.imagePath);
        patch.coverImage = asset;
      } else if (form.imageCleared) {
        patch.coverImage = null;
      }
      await api.updateProjectInfo(editing.id, patch);
      setEditing(null);
      refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    const title = deleting.title;
    try {
      await api.deleteProject(deleting.id);
      setDeleting(null);
      setNotice(`已删除：${title}`);
      refresh();
    } catch (e) {
      setError(errText(e));
      setDeleting(null);
    }
  }

  async function moveToStatus(projectId: string, status: ProjectStatus) {
    const target = projects.find((p) => p.id === projectId);
    if (!target || statusOf(target.status) === status) return;
    try {
      await api.updateProjectInfo(projectId, { status });
      setProjects((prev) =>
        prev.map((p) => (p.id === projectId ? { ...p, status } : p)),
      );
    } catch (e) {
      setError(errText(e));
    }
  }

  /** 导出整本作品包：正文 + 设定 + 角色 + 大纲 + 标记 + 历史版本，压成单个文件 */
  async function exportPackage(p: ProjectSummary) {
    setError(null);
    try {
      const target = await save({
        title: "导出整本作品包",
        defaultPath: `${safeFileName(p.title)}.twbook`,
        filters: [PACKAGE_FILTER],
      });
      if (!target) return;
      setBusy(true);
      const r = await api.exportPackage(p.id, target);
      setNotice(`已导出《${p.title}》作品包：${r.path}`);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  /** 导入作品包：在书架里多出一本独立作品，不覆盖现有作品 */
  async function importPackage() {
    setError(null);
    try {
      const picked = await open({
        directory: false,
        multiple: false,
        title: "选择要导入的作品包",
        filters: [PACKAGE_FILTER],
      });
      if (typeof picked !== "string" || !picked) return;
      setBusy(true);
      const restored = await api.restorePackage(picked);
      setNotice(`已导入《${restored.title}》。导入不会覆盖现有作品，可在作品信息里改名。`);
      refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  /** 导入外部文稿：按章节标题行自动拆章，新建一本作品（书名取文件名） */
  async function importManuscript() {
    setError(null);
    try {
      const picked = await open({
        directory: false,
        multiple: false,
        title: "选择要导入的文稿",
        filters: [MANUSCRIPT_FILTER],
      });
      if (typeof picked !== "string" || !picked) return;
      setBusy(true);
      const r = await api.importManuscript(picked);
      setNotice(`已导入《${r.title}》：拆成 ${r.chapters} 章，共 ${r.words} 字。`);
      refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  const grouped = STATUSES.map((status) => ({
    status,
    items: projects.filter((p) => statusOf(p.status) === status),
  }));

  /** 按纵向位置找最近的分组：落在分组之间的空隙里也能放（用户 2026-12-06 实测发现） */
  function statusAt(y: number): ProjectStatus | null {
    const sections = Array.from(document.querySelectorAll<HTMLElement>(".shelf-section"));
    if (sections.length === 0) return null;
    let best: { status: ProjectStatus; distance: number } | null = null;
    for (const el of sections) {
      const rect = el.getBoundingClientRect();
      const distance = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
      const status = el.dataset.status as ProjectStatus | undefined;
      if (!status) continue;
      if (!best || distance < best.distance) best = { status, distance };
    }
    return best?.status ?? null;
  }

  /** 弹窗里的实时预览卡（与书架卡片同版式） */
  function previewCard() {
    const kindName = editing
      ? editing.type
        ? TYPE_NAMES[editing.type]
        : "未知类型"
      : TYPE_NAMES[type];
    const words = editing ? editing.wordCount : 0;
    const minutes = editing ? editing.editMinutes : 0;
    return (
      <div className="shelf-card preview-card">
        <Cover
          value={{
            coverColor: form.coverColor,
            icon: form.icon,
            iconColor: form.iconColor,
            imageUrl: form.imageUrl,
          }}
        />
        <div className="meta">
          <div className="name">{form.title.trim() || "作品名"}</div>
          <div className="kind">
            {kindName} · {form.author.trim() || "未署名"} · {form.status}
          </div>
          <div className="days">
            编辑 {formatMinutes(minutes)} · {formatWords(words)} 字
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="bookshelf">
      <header className="shelf-header">
        <h1>TaleWeaver · 故事编织者</h1>
        <div className="shelf-header-ops">
          <button
            className="btn-ghost"
            onClick={() => {
              setSettingsTab("library");
              setShowSettings(true);
            }}
            title="作品库位置（在设置 → 作品库里更改 / 迁移）"
          >
            作品库位置
          </button>
          <button className="btn-ghost" onClick={importPackage} disabled={busy} title="导入整本作品包（.twbook）">
            导入作品包
          </button>
          <button className="btn-ghost" onClick={importManuscript} disabled={busy} title="导入 txt / md / docx 文稿，自动拆章">
            导入文稿
          </button>
          <button className="btn-ghost" onClick={() => setShowSettings(true)} title="设置">
            ⚙ 设置
          </button>
          <button className="btn-primary" onClick={openCreate}>
            ＋ 新建作品
          </button>
        </div>
      </header>

      {showSettings && (
        <SettingsModal
          initialTab={settingsTab}
          onClose={() => {
            setShowSettings(false);
            setSettingsTab("appearance");
          }}
          onLibraryChanged={() => {
            setNotice("作品库位置已更改");
            refresh();
          }}
        />
      )}

      {error && <div className="error-bar">{error}</div>}
      {notice && <div className="notice-bar">{notice}</div>}

      {last && !loading && (
        <button className="resume-card" onClick={() => onResume(last)}>
          <span className="resume-label">继续上次</span>
          <span className="resume-title">{last.title}</span>
          <span className="resume-time">
            {last.at.slice(0, 16).replace("T", " ")}
          </span>
        </button>
      )}

      <div
        className="shelf-scroll"
        onDragOver={(e) => {
          if (!dragId) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          const status = statusAt(e.clientY);
          if (status && dropStatus !== status) setDropStatus(status);
        }}
        onDrop={(e) => {
          e.preventDefault();
          const from = dragId ?? e.dataTransfer.getData("text/plain");
          setDragId(null);
          setDropStatus(null);
          const status = statusAt(e.clientY);
          if (from && status) void moveToStatus(from, status);
        }}
      >
        {loading && <div className="empty">加载中…</div>}
        {!loading && projects.length === 0 && (
          <div className="empty">还没有作品，点击右上角「新建作品」开始创作</div>
        )}
        {!loading &&
          grouped.map(({ status, items }) => (
            <section
              key={status}
              data-status={status}
              className={`shelf-section${items.length === 0 ? " is-empty" : ""}${
                dropStatus === status ? " drop-into" : ""
              }`}
              onDragOver={(e) => {
                if (!dragId) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (dropStatus !== status) setDropStatus(status);
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const from = dragId ?? e.dataTransfer.getData("text/plain");
                setDragId(null);
                setDropStatus(null);
                if (from) void moveToStatus(from, status);
              }}
            >
              <div className="shelf-section-head">
                <span className="shelf-section-name">{status}</span>
                <span className="shelf-section-count">{items.length}</span>
              </div>
              {items.length === 0 ? (
                <div className="shelf-section-empty">没有{status}的作品</div>
              ) : (
                <div className="shelf-grid">
                  {items.map((p) => (
                    <div
                      key={p.id}
                      className={`shelf-card${dragId === p.id ? " dragging" : ""}`}
                      role="button"
                      tabIndex={0}
                      draggable
                      onDragStart={(e) => {
                        setDragId(p.id);
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", p.id);
                      }}
                      onDragEnd={() => {
                        setDragId(null);
                        setDropStatus(null);
                      }}
                      onClick={() => onOpen(p.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onOpen(p.id);
                        }
                      }}
                    >
                      <Cover value={coverOf(p, coverImages[p.id] ?? null)} />
                      <div className="meta">
                        <div className="name">{p.title}</div>
                        <div className="kind">
                          {p.type ? TYPE_NAMES[p.type] : "未知类型"} · {p.author || "未署名"} ·{" "}
                          {statusOf(p.status)}
                        </div>
                        <div className="days">
                          编辑 {formatMinutes(p.editMinutes)} · {formatWords(p.wordCount)} 字
                        </div>
                      </div>
                      <button
                        className="card-edit"
                        title="作品信息"
                        onClick={(e) => {
                          e.stopPropagation();
                          openEdit(p);
                        }}
                      >
                        ⋯
                      </button>
                      <button
                        className="card-export"
                        title="导出整本作品包"
                        onClick={(e) => {
                          e.stopPropagation();
                          void exportPackage(p);
                        }}
                      >
                        ⇩
                      </button>
                      <button
                        className="card-del"
                        title="删除作品"
                        onClick={(e) => {
                          e.stopPropagation();
                          setDeleting(p);
                        }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          ))}
      </div>

      {creating && (
        <div className="modal-mask" onClick={() => setCreating(false)}>
          <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
            <h2>新建作品</h2>
            <div className="modal-columns">
              <div className="modal-form">
                <label>
                  作品名（必填）
                  <input
                    value={form.title}
                    onChange={(e) => patchForm({ title: e.target.value })}
                    autoFocus
                    placeholder="输入作品名"
                  />
                </label>
                <label>
                  类型（必填）
                  <select
                    value={type}
                    onChange={(e) => {
                      const next = e.target.value as ProjectType;
                      setType(next);
                      // 换类型时图标跟着换成该类型的默认图标（已手动改过则保留）
                      setForm((prev) => ({
                        ...prev,
                        icon:
                          prev.icon === DEFAULT_ICON_BY_TYPE[type]
                            ? DEFAULT_ICON_BY_TYPE[next]
                            : prev.icon,
                      }));
                    }}
                  >
                    {(Object.keys(TYPE_NAMES) as ProjectType[]).map((t) => (
                      <option key={t} value={t}>
                        {TYPE_NAMES[t]}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  作者
                  <input
                    value={form.author}
                    onChange={(e) => patchForm({ author: e.target.value })}
                    placeholder="未填写则显示「未署名」"
                  />
                </label>
                <label>
                  状态
                  <select
                    value={form.status}
                    onChange={(e) => patchForm({ status: e.target.value as ProjectStatus })}
                  >
                    {STATUSES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </label>
                <CoverEditor
                  value={{
                    coverColor: form.coverColor,
                    icon: form.icon,
                    iconColor: form.iconColor,
                    imageUrl: form.imageUrl,
                  }}
                  onChange={(next) => patchForm(next as Partial<FormState>)}
                  onPickImage={pickImage}
                  onClearImage={() => patchForm({ imagePath: null, imageUrl: null, imageCleared: true })}
                  busy={busy}
                />
              </div>
              <div className="modal-preview">
                <div className="preview-label">封面与卡片预览</div>
                {previewCard()}
              </div>
            </div>
            <div className="modal-actions">
              <button onClick={() => setCreating(false)}>取消</button>
              <button className="btn-primary" onClick={handleCreate} disabled={!form.title.trim() || busy}>
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {editing && (
        <div className="modal-mask" onClick={() => setEditing(null)}>
          <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
            <h2>作品信息</h2>
            <div className="modal-columns">
              <div className="modal-form">
                <label>
                  作品名
                  <input
                    value={form.title}
                    onChange={(e) => patchForm({ title: e.target.value })}
                    autoFocus
                  />
                </label>
                <label>
                  作者
                  <input
                    value={form.author}
                    onChange={(e) => patchForm({ author: e.target.value })}
                    placeholder="未填写则显示「未署名」"
                  />
                </label>
                <label>
                  状态
                  <select
                    value={form.status}
                    onChange={(e) => patchForm({ status: e.target.value as ProjectStatus })}
                  >
                    {STATUSES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </label>
                <CoverEditor
                  value={{
                    coverColor: form.coverColor,
                    icon: form.icon,
                    iconColor: form.iconColor,
                    imageUrl: form.imageUrl,
                  }}
                  onChange={(next) => patchForm(next as Partial<FormState>)}
                  onPickImage={pickImage}
                  onClearImage={() => patchForm({ imagePath: null, imageUrl: null, imageCleared: true })}
                  busy={busy}
                />
              </div>
              <div className="modal-preview">
                <div className="preview-label">封面与卡片预览</div>
                {previewCard()}
              </div>
            </div>
            <div className="modal-actions">
              <button onClick={() => setEditing(null)}>取消</button>
              <button className="btn-primary" onClick={saveEdit} disabled={!form.title.trim() || busy}>
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {deleting && (
        <div className="modal-mask" onClick={() => setDeleting(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>删除作品</h2>
            <p className="confirm-text">
              确定删除「{deleting.title}」吗？作品文件将从作品库中彻底删除，删除后不可恢复。
            </p>
            <div className="modal-actions">
              <button onClick={() => setDeleting(null)}>取消</button>
              <button className="btn-danger" onClick={confirmDelete}>
                删除
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
