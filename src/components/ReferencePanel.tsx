import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../api/client";
import { errText } from "../errors";
import { useConfirm } from "./panels/PanelKit";

interface RefEntry {
  id: string;
  name: string;
  category?: string;
  aliases?: string[];
  description?: string;
  source?: string;
  region?: string;
  period?: string;
}

interface RefPack {
  id: string;
  name: string;
  group?: string;
  version?: number;
  entries?: RefEntry[];
  managedBy?: string;
}

interface InstalledPlugin {
  id: string;
  name: string;
  version: number;
  packCount: number;
}

const PLUGIN_ID = "reference-library";

export default function ReferencePanel() {
  const [packs, setPacks] = useState<RefPack[]>([]);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [installed, setInstalled] = useState<InstalledPlugin | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  // 1.5.0 C1：卸载插件前二次确认
  const { ask, dialog } = useConfirm();

  async function refresh() {
    setLoading(true);
    try {
      const [list, plugins] = await Promise.all([api.libraryPacks(), api.listPlugins()]);
      setPacks(list as RefPack[]);
      setInstalled((plugins as InstalledPlugin[]).find((p) => p.id === PLUGIN_ID) ?? null);
    } catch {
      setPacks([]);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  // 安装 / 更新插件包（.twplugin）
  async function install() {
    setNote("");
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: "TaleWeaver 插件", extensions: ["twplugin"] }],
      });
      if (typeof picked !== "string") return;
      setBusy(true);
      const manifest = await api.pluginManifest(picked);
      await api.changeReferencePlugin(manifest, installed?.version ?? null);
      setNote("插件已安装");
      await refresh();
    } catch (e) {
      setNote(`安装失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function uninstall() {
    setNote("");
    setBusy(true);
    try {
      await api.changeReferencePlugin(null, installed?.version ?? null);
      setNote("插件已卸载（你自己导入的资料包不受影响）");
      await refresh();
    } catch (e) {
      setNote(`卸载失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  const q = query.trim().toLowerCase();
  const filtered = packs
    .map((p) => {
      if (!q) return p;
      const entries = (p.entries ?? []).filter(
        (e) =>
          e.name.toLowerCase().includes(q) ||
          (e.aliases ?? []).some((a) => a.toLowerCase().includes(q)) ||
          (e.description ?? "").toLowerCase().includes(q),
      );
      return { ...p, entries };
    })
    .filter((p) => !q || (p.entries?.length ?? 0) > 0);

  return (
    <div className="panel-list reference">
      <input
        className="ref-search"
        value={query}
        placeholder="搜索资料条目…"
        onChange={(e) => setQuery(e.target.value)}
      />

      {/* 插件安装入口（文档 01 第 4 节：资料库是可选插件） */}
      <div className="ref-plugin-bar">
        <span className="ref-plugin-state">
          {installed ? `已装：${installed.name} v${installed.version}（${installed.packCount} 个资料包）` : "尚未安装参考资料库插件"}
        </span>
        <span className="ref-plugin-ops">
          <button className="mk-btn" onClick={install} disabled={busy}>
            {installed ? "更新插件" : "安装插件"}
          </button>
          {installed && (
            <button
              className="mk-btn"
              disabled={busy}
              onClick={() =>
                ask({
                  title: "卸载资料库插件",
                  message: (
                    <>
                      确定卸载「{installed.name}」？它带的 {installed.packCount} 个资料包会从资料库移除。
                      <span className="tw-confirm-sub">你自己导入的资料包不受影响；重新安装插件即可恢复。</span>
                    </>
                  ),
                  confirmText: "卸载",
                  onConfirm: () => void uninstall(),
                })
              }
            >
              卸载
            </button>
          )}
        </span>
      </div>
      {note && <div className="ai-hint">{note}</div>}

      {loading && <div className="empty-mini">加载中…</div>}
      {!loading && packs.length === 0 && (
        <div className="empty-mini">
          资料库是可选插件（.twplugin）。点上方「安装插件」选一个插件包；不装也不影响其它功能。
        </div>
      )}

      {filtered.map((p) => (
        <div key={p.id} className="ref-pack">
          <button className="ref-pack-head" onClick={() => setOpen(open === p.id ? null : p.id)}>
            <span className="ref-pack-name">{p.name}</span>
            <span className="ref-pack-meta">
              {p.entries?.length ?? 0} 条 · {p.group ?? ""}
            </span>
            <span className="ref-arrow">{open === p.id ? "▾" : "▸"}</span>
          </button>
          {open === p.id && (
            <div className="ref-entries">
              {(p.entries ?? []).map((e) => (
                <div key={e.id} className="ref-entry">
                  <div className="ref-entry-head">
                    <span className="ref-entry-name">{e.name}</span>
                    {e.category && <span className="tag">{e.category}</span>}
                  </div>
                  {e.aliases && e.aliases.length > 0 && (
                    <div className="ref-aliases">别称：{e.aliases.join("、")}</div>
                  )}
                  {e.description && <div className="ref-desc">{e.description}</div>}
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
      {dialog}
    </div>
  );
}
