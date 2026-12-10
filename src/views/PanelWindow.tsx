// 面板独立窗（文档 02 第 7.9 节）
//
// 大纲 / 角色 / 设定 / AI 助手 / 资料库 / 灵感箱 的「放大」形态：
// 与右栏面板读写同一份 planning_state，任一窗口保存后发事件，其余窗口实时刷新。
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import { saveOwnedPlanning } from "../api/planning";
import { diffOwnedKeys } from "../api/planningKeys";
import { notifyChange, onDataChanged, requestJump, requestPanel } from "../api/sync";
import { hideCurrentWindow, PANEL_TITLES, rememberBounds } from "../api/windows";
import { errText } from "../errors";
import { withCategories } from "../roster";
import AiPanel from "../components/AiPanel";
import ReferencePanel from "../components/ReferencePanel";
import {
  CharactersPanel,
  InspirationPanel,
  SettingsPanel,
  joinedText,
} from "../components/panels";
import OutlineStudio from "../components/panels/OutlineStudio";
import type { AiContextBlock } from "../api/client";
import type { Marker, Planning, ProjectDetails } from "../types";
import { applyTypography, followExternalAppearance, normalizeTypography } from "../theme";
import { useMaximized, windowRootClass } from "../useMaximized";
import ResizeFrame from "../components/ResizeFrame";

interface Props {
  projectId: string;
  tool: string;
}

export default function PanelWindow({ projectId, tool }: Props) {
  // 1.6.0 #5：最大化时关掉窗口内侧描边
  const maximized = useMaximized();
  const [details, setDetails] = useState<ProjectDetails | null>(null);
  const [planning, setPlanning] = useState<Planning>({});
  const [markers, setMarkers] = useState<Marker[]>([]);
  const [context, setContext] = useState("");
  const [ctxBlocks, setCtxBlocks] = useState<AiContextBlock[]>([]);
  // 写作窗当前在写哪一章（它把章 id 写进 localStorage；跨窗切章靠 storage 事件同步，
  // 供灵感箱的钉住区与「锚到本章」使用）
  const [curDoc, setCurDoc] = useState<string | null>(() =>
    localStorage.getItem(`tw.currentDoc.${projectId}`),
  );
  useEffect(() => {
    function sync() {
      setCurDoc(localStorage.getItem(`tw.currentDoc.${projectId}`));
    }
    sync();
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [projectId]);
  const [error, setError] = useState<string | null>(null);
  const genRef = useRef(0);
  const saveTimer = useRef<number | undefined>(undefined);
  const docTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    rememberBounds("panel", tool);
  }, [tool]);

  const reload = useCallback(async () => {
    const [d, p, m] = await Promise.all([
      api.projectDetails(projectId),
      api.loadPlanning(projectId),
      api.markers(projectId),
    ]);
    setDetails(d);
    setMarkers(m);
    // 旧数据没有分类实体：读入时补齐（角色 / 设定各一个「未分类」）
    setPlanning(withCategories((p?.content as Planning) ?? {}));
    genRef.current = p?.generation ?? 0;
  }, [projectId]);

  useEffect(() => {
    void reload().catch((e) => setError(errText(e)));
  }, [reload]);

  // AI 上下文（1.8.3）：写作窗有「当前章」时取后端组装的上下文包（章纲 / 上一章结尾 /
  // 命中角色 / 命中设定）；独立窗没有当前章概念时退回全书正文（截断）。
  useEffect(() => {
    if (!details) return;
    let cancelled = false;
    if (curDoc) {
      void api
        .aiContext(projectId, curDoc)
        .then((r) => {
          if (!cancelled) { setContext(r.text); setCtxBlocks(r.blocks ?? []); }
        })
        .catch(() => {});
    } else {
      void joinedText(
        projectId,
        details.documents.map((d) => d.id),
      ).then((text) => {
        if (!cancelled) setContext(text);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [details, projectId, curDoc]);

  // 其它窗口改了数据 → 实时刷新（自己发的事件已被 onDataChanged 过滤）
  useEffect(() => {
    let un: (() => void) | undefined;
    void onDataChanged((e) => {
      if (e.projectId !== projectId) return;
      if (e.scope === "document") {
        // 正文落盘很频繁：只刷标记，且 2 秒内最多一次
        window.clearTimeout(docTimer.current);
        docTimer.current = window.setTimeout(() => {
          void api.markers(projectId).then(setMarkers).catch(() => {});
        }, 2000);
        return;
      }
      void reload().catch(() => {});
    }).then((f) => {
      un = f;
    });
    return () => un?.();
  }, [projectId, reload]);

  // 1.7.4：主窗换肤后独立窗要跟着变。独立窗是单独的 WebView document，
  // 主窗改 documentElement 上的 CSS 变量传不过来，只能靠 localStorage 的 storage 事件重读。
  useEffect(() => followExternalAppearance(), []);

  // 独立窗里的大纲 / 角色 / 设定编辑区与正文共用同一套作品级排版参数
  const typographyKey = JSON.stringify(planning.typography ?? null);
  useEffect(() => {
    applyTypography(normalizeTypography(planning.typography));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typographyKey]);

  /**
   * 这一轮改动开始前「用户看到的那一版」（1.8.0）。
   * 面板窗是独立 WebView document，与写作区各持一份内存快照；落盘前跟底稿比一遍，
   * 只提交真的变过的键，别把这边记着的旧大纲盖到脑图窗刚转出来的新大纲上。
   */
  const baseRef = useRef<Planning | null>(null);

  function update(next: Planning) {
    if (baseRef.current === null) baseRef.current = planning;
    setPlanning(next);
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(async () => {
      const base = baseRef.current;
      baseRef.current = null;
      const patch = diffOwnedKeys(base, next);
      if (Object.keys(patch).length === 0) return;
      try {
        // 只写自己负责且真变过的键（角色 / 设定 / 大纲 / 灵感），脑图归脑图窗管
        const result = await saveOwnedPlanning(projectId, patch, base);
        genRef.current = result.generation;
        notifyChange("planning", projectId);
      } catch (e) {
        setError(errText(e));
      }
    }, 400);
  }

  const title = PANEL_TITLES[tool] ?? tool;

  return (
    <div className={windowRootClass("desk-window", maximized)}>
      {/* 1.4.0 #9：系统标题栏已去掉，这一条就是标题栏——空白处可拖窗 / 双击最大化。
          照蓝本不放最小化 / 最大化 / 关闭三键：关闭走「回到侧边栏」（= 隐藏，不销毁）。 */}
      <div className="desk-head" data-tauri-drag-region>
        <span className="desk-title" data-tauri-drag-region>
          {title}
        </span>
        {details && (
          <span className="desk-sub" data-tauri-drag-region>
            {details.title}
          </span>
        )}
        <span className="desk-spacer" data-tauri-drag-region />
        <button
          className="desk-return"
          title="回到主窗侧边栏（关闭独立窗后仍可从右侧图标栏打开）"
          onClick={() => {
            requestPanel(projectId, tool);
            void hideCurrentWindow();
          }}
        >
          回到侧边栏
        </button>
      </div>

      {error && (
        <div className="save-alert">
          <span>{error}</span>
          <button className="save-alert-link" onClick={() => setError(null)}>
            知道了
          </button>
        </div>
      )}

      <div className="desk-body">
        {tool === "outline" && details && (
          <OutlineStudio
            projectId={projectId}
            groups={details.groups}
            documents={details.documents}
            planning={planning}
            update={update}
            markers={markers}
          />
        )}
        {tool === "characters" && (
          <CharactersPanel
            planning={planning}
            update={update}
            markers={markers}
            independent
            onJump={(docId) => requestJump(projectId, docId)}
          />
        )}
        {tool === "settings" && (
          <SettingsPanel
            planning={planning}
            update={update}
            markers={markers}
            independent
            onJump={(docId) => requestJump(projectId, docId)}
          />
        )}
        {tool === "inspiration" && (
          <InspirationPanel
            projectId={projectId}
            planning={planning}
            update={update}
            chapters={(details?.documents ?? []).map((d) => ({ id: d.id, title: d.title }))}
            currentDoc={curDoc}
          />
        )}
        {tool === "ai" && details && (
          <AiPanel
            context={context}
            contextBlocks={ctxBlocks}
            projectId={projectId}
            groups={details.groups}
            documents={details.documents}
            planning={planning}
            markers={markers}
          />
        )}
        {tool === "reference" && <ReferencePanel />}
      </div>

      {/* 1.8.2 P2#8：独立窗和主窗一样是无边框窗口，系统缩放带只有约 2px —— 同样铺一圈 6px 热区。
          最大化时不渲染（否则会吞掉贴屏幕边缘的点击）。 */}
      {!maximized && <ResizeFrame />}
    </div>
  );
}
