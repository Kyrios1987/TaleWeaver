// 可自定义快捷键（设置面板「快捷键」页）
//
// 只覆盖 Writer 顶栏/面板这一组全局快捷键；编辑框内的 Enter/Esc 等上下文按键不动。
// 绑定存 localStorage，改动后立即对所有 Writer 实例生效。

export type ShortcutAction =
  | "help"
  | "fullscreen"
  | "save"
  | "finalize"
  | "find"
  | "format"
  | "outline"
  | "settings"
  | "showHelp"
  | "newChapter"
  | "split"
  | "capture";

export const SHORTCUT_ACTIONS: { key: ShortcutAction; label: string; group: string }[] = [
  { key: "save", label: "存草稿", group: "写作" },
  { key: "finalize", label: "定稿", group: "写作" },
  { key: "find", label: "查找", group: "写作" },
  { key: "format", label: "一键排版", group: "写作" },
  { key: "newChapter", label: "新建章节", group: "写作" },
  { key: "capture", label: "捕捉灵感", group: "写作" },
  { key: "outline", label: "大纲面板", group: "面板" },
  { key: "settings", label: "设定面板", group: "面板" },
  { key: "split", label: "分屏对照", group: "面板" },
  { key: "help", label: "操作助手", group: "其他" },
  { key: "showHelp", label: "查看快捷键", group: "其他" },
  { key: "fullscreen", label: "全屏", group: "其他" },
];

export const DEFAULT_SHORTCUTS: Record<ShortcutAction, string> = {
  save: "Ctrl+S",
  finalize: "Ctrl+Shift+S",
  find: "Ctrl+F",
  format: "Ctrl+K",
  newChapter: "Ctrl+N",
  outline: "Ctrl+1",
  settings: "Ctrl+2",
  split: "Ctrl+Shift+D",
  capture: "Ctrl+Alt+I",
  help: "F1",
  showHelp: "Ctrl+0",
  fullscreen: "F11",
};

const KEY = "tw.shortcuts";

/** 把 KeyboardEvent 归一成绑定串，如 Ctrl+Shift+S / F11 */
export function normalizeEvent(e: KeyboardEvent): string | null {
  const mod = e.ctrlKey || e.metaKey ? "Ctrl" : "";
  const alt = e.altKey ? "Alt" : "";
  const shift = e.shiftKey ? "Shift" : "";
  let key = e.key;
  if (key === " " || key === "Spacebar") key = "Space";
  if (key.length === 1) key = key.toUpperCase();
  else if (key.startsWith("Arrow")) key = key.slice(5);
  // 只有修饰键本身按下时不算绑定
  if (["Control", "Meta", "Alt", "Shift"].includes(key)) return null;
  if (!mod && !alt && !shift && !/^(F\d{1,2}|Escape|Enter|Delete|Home|End|PageUp|PageDown|Tab|Space)$/.test(key)) {
    return null;
  }
  return [mod, alt, shift, key].filter(Boolean).join("+");
}

export function prettyBinding(s: string): string {
  return s.replace(/\+Shift\+/g, "+Shift+").replace(/\+/g, " + ");
}

function read(): Record<ShortcutAction, string> {
  const out = { ...DEFAULT_SHORTCUTS };
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>;
    for (const { key } of SHORTCUT_ACTIONS) {
      if (typeof raw[key] === "string" && raw[key].trim()) out[key] = raw[key].trim();
    }
  } catch {
    /* 用默认值 */
  }
  return out;
}

let current: Record<ShortcutAction, string> = read();
const listeners = new Set<(m: Record<ShortcutAction, string>) => void>();

export function getShortcuts(): Record<ShortcutAction, string> {
  return current;
}

/** 改一个键位；冲突时返回冲突的动作名（不写入） */
export function setShortcut(action: ShortcutAction, binding: string): string | null {
  const hit = SHORTCUT_ACTIONS.find((a) => a.key !== action && current[a.key] === binding);
  if (hit) return hit.label;
  current = { ...current, [action]: binding };
  localStorage.setItem(KEY, JSON.stringify(current));
  listeners.forEach((fn) => fn(current));
  return null;
}

export function resetShortcuts(): Record<ShortcutAction, string> {
  current = { ...DEFAULT_SHORTCUTS };
  localStorage.setItem(KEY, JSON.stringify(current));
  listeners.forEach((fn) => fn(current));
  return current;
}

export function subscribeShortcuts(fn: (m: Record<ShortcutAction, string>) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
