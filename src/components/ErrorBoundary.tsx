// 渲染错误兜底（1.5.0 P0）
//
// 现场：畸形工作稿（nodes[].content 写成字符串）让 jsonToText 抛 TypeError，
// React 把整棵树卸载 → 全窗白屏、没有任何提示、重开还是白屏，用户无法自救。
// 解析侧已经加了容错，这里再兜一层：任何渲染期异常都变成**可操作的错误页**，
// 至少能重试 / 回书架 / 关掉这个作品标签，而不是对着一片白。

import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  /** 出错时显示的位置说明（如「写作区」），便于用户判断影响面 */
  label?: string;
  /** 「回书架」等逃逸动作；缺省时只显示重试 */
  onEscape?: () => void;
  escapeText?: string;
  /** 变化时自动清错重试（如切换作品 / 章节） */
  resetKey?: string;
}

interface State {
  error: Error | null;
  info: string;
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, info: "" };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // 留一份控制台证据，方便实机取证；不上传任何内容
    console.error("[TaleWeaver] 渲染异常", error, info.componentStack);
    this.setState({ info: (info.componentStack ?? "").trim().split("\n").slice(0, 4).join("\n") });
  }

  componentDidUpdate(prev: Props): void {
    if (this.state.error && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null, info: "" });
    }
  }

  private retry = (): void => {
    this.setState({ error: null, info: "" });
  };

  render(): ReactNode {
    const { error, info } = this.state;
    if (!error) return this.props.children;
    const { label = "界面", onEscape, escapeText = "返回书架" } = this.props;
    return (
      <div className="tw-crash">
        <div className="tw-crash-box">
          <h2>{label}出了点问题</h2>
          <p>
            这一屏没能正常显示，但你的作品数据还在库里，没有被改动。
            可以先重试；仍然不行就回书架重新打开，或换一个作品。
          </p>
          <pre className="tw-crash-msg">{error.message || String(error)}</pre>
          {info && <pre className="tw-crash-stack">{info}</pre>}
          <div className="tw-crash-actions">
            <button className="tw-btn primary" onClick={this.retry}>
              重试
            </button>
            {onEscape && (
              <button className="tw-btn" onClick={onEscape}>
                {escapeText}
              </button>
            )}
            <button className="tw-btn" onClick={() => window.location.reload()}>
              重载界面
            </button>
          </div>
          <p className="tw-crash-note">
            若反复出现，请把上面的错误信息反馈给我们；重载不会丢失已保存的正文。
          </p>
        </div>
      </div>
    );
  }
}