import { useState } from "react";

export interface OnboardingPrefs {
  done: boolean;
  type: "novel" | "script";
}

interface Props {
  onDone: (prefs: OnboardingPrefs) => void;
}

export function loadPrefs(): OnboardingPrefs | null {
  try {
    const raw = localStorage.getItem("tw.onboarding");
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (p?.done) return p as OnboardingPrefs;
    return null;
  } catch {
    return null;
  }
}

// ===== 「继续上次」记录（文档 01/02/04：书架顶部卡片，一键回到上次编辑的作品 + 章节）=====
export interface LastSession {
  projectId: string;
  documentId: string | null;
  title: string;
  at: string;
}

const LAST_KEY = "tw.lastSession";

export function loadLastSession(): LastSession | null {
  try {
    const raw = localStorage.getItem(LAST_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (s?.projectId && s?.title) return s as LastSession;
    return null;
  } catch {
    return null;
  }
}

export function saveLastSession(session: LastSession): void {
  try {
    localStorage.setItem(LAST_KEY, JSON.stringify(session));
  } catch {
    /* 存不了就算了，不影响写作 */
  }
}

export function clearLastSession(): void {
  try {
    localStorage.removeItem(LAST_KEY);
  } catch {
    /* ignore */
  }
}

export default function Onboarding({ onDone }: Props) {
  const [type, setType] = useState<"novel" | "script">("novel");

  function finish() {
    const prefs: OnboardingPrefs = { done: true, type };
    localStorage.setItem("tw.onboarding", JSON.stringify(prefs));
    onDone(prefs);
  }

  return (
    <div className="onboarding">
      <div className="onboarding-card">
        <h1>欢迎使用 TaleWeaver · 故事编织者</h1>
        <p className="onboarding-sub">先问你一个小问题，好帮你把界面调到最顺手</p>

        <h2>你主要创作什么？</h2>
        <div className="onboarding-options">
          <button className={`ob-option ${type === "novel" ? "active" : ""}`} onClick={() => setType("novel")}>
            <span className="ob-emoji">📖</span>
            <span>小说</span>
            {/* 1.6.0 #1：与剧本卡片的「类型枚举」口径对齐，不再写层级结构 */}
            <small>长篇 / 短篇</small>
          </button>
          <button className={`ob-option ${type === "script" ? "active" : ""}`} onClick={() => setType("script")}>
            <span className="ob-emoji">🎬</span>
            <span>剧本</span>
            <small>影视 / 舞台 / 动漫 / 短剧</small>
          </button>
        </div>

        <div className="onboarding-actions">
          <button className="btn-primary" onClick={finish}>开始创作</button>
        </div>
      </div>
    </div>
  );
}
