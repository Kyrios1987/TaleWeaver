import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import type { Editor as EditorInstance } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import { MARK_EXTENSIONS } from "../marks";
import { AutoPair } from "../autopair";
import { AutoScroll } from "../autoscroll";
import {
  collectTargets,
  refreshAutoMarks,
  autoMarkOverGuard,
  addExclusion,
  loadExclusions,
  type AutoMarkExclusion,
} from "../automark";
import { subscribeWritingSettings } from "../writingSettings";
import EditorMenu, { type ForeshadowOption } from "./EditorMenu";
import FindReplace from "./FindReplace";
import type { SearchOptions } from "../search";
import type { DocumentSummary } from "../types";
import type { CastCharacter, CastSetting } from "../roster";

interface Props {
  initialContent: unknown;
  onChange: (json: unknown) => void;
  characters: CastCharacter[];
  settings: CastSetting[];
  showFind: boolean;
  onCloseFind: () => void;
  // —— 右键菜单回调（文档 04 第 2.2 节；编辑区不再有标记工具条）——
  /** 新建角色 / 设定：返回新条目 id（右键标记的 refId 一步到位，1.4.0 §2.5） */
  onNewCharacter?: (name: string) => string;
  onNewSetting?: (name: string) => string;
  onAddInspiration?: (text: string) => void;
  /** 1.8.5：选段投给 AI 助手 */
  onAskAi?: (text: string) => void;
  onFormat?: () => void;
  foreshadows?: ForeshadowOption[];
  /** 1.5.0 P0：range = 填坑选区快照，Writer 用它把埋坑 + 填坑合并成一个可整体撤销的事务 */
  onRecoverForeshadow?: (
    id: string,
    documentId: string,
    recoveredText: string,
    range: { from: number; to: number },
  ) => void;
  /**
   * 「本处不再自动标」排除名单的归属（1.5.0 B3）。
   * 传了就按章持久化；不传（大纲编辑区等）只在本次会话内生效。
   */
  excludeScope?: { projectId: string; documentId: string | null };
  /** 查找替换的跨章能力（本卷 / 全书）：缺省时查找框只保留「本处 / 本章」 */
  searchContext?: {
    projectId: string;
    documents: DocumentSummary[];
    currentDoc: string | null;
    onOpenHit: (documentId: string, query: string, nth: number, opts: SearchOptions) => void;
  };
}

export interface EditorHandle {
  editor: EditorInstance | null;
}

/**
 * 正文变化后重算自动标记的防抖窗口（1.4.0 #6）。
 * 取 350ms：比自动保存的 400ms 略短，保证「停手即高亮」，
 * 又不至于每敲一个字就全篇扫一遍名单。
 */
const AUTO_MARK_DEBOUNCE_MS = 350;

// 正文编辑器：Tiptap + StarterKit + 占位符 + 6 类标记 + 查找替换 + 自动标记
const Editor = forwardRef<EditorHandle, Props>(function Editor(
  {
    initialContent,
    onChange,
    characters,
    settings,
    showFind,
    onCloseFind,
    onNewCharacter,
    onNewSetting,
    onAddInspiration,
  onAskAi,
    onFormat,
    foreshadows,
    onRecoverForeshadow,
    excludeScope,
    searchContext,
  },
  ref,
) {
  const editor = useEditor({
    extensions: [
      StarterKit,
      Placeholder.configure({ placeholder: "开始书写你的故事…" }),
      AutoPair,
      AutoScroll,
      ...MARK_EXTENSIONS,
    ],
    content: initialContent as never,
    onUpdate: ({ editor }) => onChange(editor.getJSON()),
  });

  useImperativeHandle(ref, () => ({ editor }), [editor]);

  // 外部内容变化（如「恢复历史版本」）时同步进编辑器。
  //
  // 必须按「内容是否真的变了」判断，不能按引用判断：父组件每次渲染都会
  // fromBackend() 出一个新对象，引用永远不等，若按引用比较就会在每次按键后
  // 触发 setContent —— 正文被重置、光标丢失、无法正常输入（2026-12-06 回归）。
  const lastLoadedRef = useRef<string>(JSON.stringify(initialContent ?? null));
  useEffect(() => {
    if (!editor) return;
    const next = JSON.stringify(initialContent ?? null);
    // 1.2.1 修复（恢复历史版本后同章编辑器不刷新）：缓存签名只记「传进来的
    // 内容」，而编辑器里实际显示的内容可能已经被用户改掉（打字不回写 work），
    // 缓存会因此过时。恢复「编辑器最后一次外部加载的那一版」时，传入内容与
    // 缓存判等就跳过 setContent，正文停留在改稿后的旧内容。所以除了比对
    // 缓存，还要比对编辑器当前内容：外部传入的内容与编辑器实际显示的不一致
    // 时同样必须 setContent。两者都一致才跳过 —— 逐键输入时父组件回传的
    // 正是编辑器自己的内容，两边判等都成立，防逐键重置的防线不变。
    const current = JSON.stringify(editor.getJSON());
    if (lastLoadedRef.current === next && current === next) return;
    lastLoadedRef.current = next;
    editor.commands.setContent(initialContent as never, false);
  }, [editor, initialContent]);

  // 自动标记（文档 04 第 2.3 节）：角色 / 设定名在正文出现时自动加标记。
  // 只加 Mark、不改文字；「首次出现」档每个名称全篇只标一次。
  //
  // 1.4.0 #6：原实现的 effect 只依赖名单（characters / settings），所以
  // **正文里新打出的名字不会即时高亮**，必须去改一次名单才触发重标。
  // 现在补两条触发源：① 正文变化（防抖 350ms，避免每键全书扫描）；
  // ② 写作设置变化（自动高亮开关 / 首次-每次 / 下划线-仅底色）。
  // 重标本身走 refreshAutoMarks：单事务、不动光标、addToHistory:false。
  /** 正文重标防抖定时器 */
  const autoMarkTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 写作设置版本号：订阅到变化就 +1，驱动下面这个 effect 重算 */
  const [writingRev, setWritingRev] = useState<number>(0);
  useEffect(() => subscribeWritingSettings(() => setWritingRev((n) => n + 1)), []);

  /**
   * 按当前名单重算整篇自动标记。
   *
   * 注意：**不能用「名单签名没变就跳过」当门槛**。名单不变而正文变了正是
   * 本任务要修的场景（新打出的名字），签名判等会把这条路径整个挡掉。
   * 无谓开销由 refreshAutoMarks 自己兜底：没有增删时 tr.docChanged 为 false，
   * 不会 dispatch，也就不会触发保存与重渲染。
   *
   * @param fromRoster true = 名单 / 设置变化触发（可越过性能护栏做一次全量重标）
   */
  /**
   * 1.5.0 B3：「本处不再自动标」名单。
   * 用 ref 而不是 state：重标是定时器回调，读 ref 才拿得到最新值；
   * 同时避免每次登记都重建 runAutoMark、把 update 监听拆装一遍。
   */
  const exclusionsRef = useRef<AutoMarkExclusion[]>([]);
  const scopeProject = excludeScope?.projectId;
  const scopeDoc = excludeScope?.documentId ?? null;
  useEffect(() => {
    exclusionsRef.current = loadExclusions(scopeProject, scopeDoc);
  }, [scopeProject, scopeDoc]);

  const onMarksCleared = useCallback(
    (entries: AutoMarkExclusion[]) => {
      exclusionsRef.current = [...exclusionsRef.current, ...entries].slice(-500);
      for (const e of entries) addExclusion(scopeProject, scopeDoc, e);
    },
    [scopeProject, scopeDoc],
  );

  const runAutoMark = useCallback(
    (fromRoster: boolean) => {
      if (!editor || editor.isDestroyed) return;
      const targets = collectTargets(characters, settings);
      // 性能护栏：超长正文 / 超大名单只在名单或设置变化时全量重标一次，
      // 不随正文逐键重扫（否则长章打字会明显卡顿）。
      if (!fromRoster && autoMarkOverGuard(editor, targets.length)) return;
      refreshAutoMarks(editor, targets, { exclusions: exclusionsRef.current });
    },
    [editor, characters, settings],
  );

  // 名单 / 设置变化：立即重标（用户刚改完东西，要马上看到结果）
  useEffect(() => {
    runAutoMark(true);
  }, [runAutoMark, writingRev]);

  // 正文变化：防抖重标。挂在 Tiptap 的 update 事件上而不是 initialContent，
  // 因为用户打字不回写 work，initialContent 根本不变（这正是原缺陷的根因）。
  useEffect(() => {
    if (!editor) return;
    const onUpdate = () => {
      if (autoMarkTimer.current) clearTimeout(autoMarkTimer.current);
      autoMarkTimer.current = setTimeout(() => {
        autoMarkTimer.current = null;
        runAutoMark(false);
      }, AUTO_MARK_DEBOUNCE_MS);
    };
    editor.on("update", onUpdate);
    return () => {
      editor.off("update", onUpdate);
      if (autoMarkTimer.current) {
        clearTimeout(autoMarkTimer.current);
        autoMarkTimer.current = null;
      }
    };
  }, [editor, runAutoMark]);

  return (
    <>
      {showFind && editor && (
        <FindReplace
          editor={editor}
          onClose={onCloseFind}
          projectId={searchContext?.projectId}
          documents={searchContext?.documents}
          currentDoc={searchContext?.currentDoc}
          onOpenHit={searchContext?.onOpenHit}
        />
      )}
      {/* 编辑区保持干净：标记 / 排版 / AI 全部走右键菜单（照蓝本） */}
      <EditorMenu
        editor={editor}
        target="editor"
        characters={characters}
        settings={settings}
        onNewCharacter={onNewCharacter}
        onNewSetting={onNewSetting}
        onAddInspiration={onAddInspiration}
          onAskAi={onAskAi}
        onFormat={onFormat}
        onMarksCleared={onMarksCleared}
        foreshadows={foreshadows}
        onRecoverForeshadow={onRecoverForeshadow}
      />
      <EditorContent editor={editor} className="editor-content" />
    </>
  );
});

export default Editor;
