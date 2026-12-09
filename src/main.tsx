import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";
import { applyAppearance } from "./theme";

// 启动先把外观（主题模式 / 高亮主题 / 网格线）写进 CSS 变量，避免首帧闪白
applyAppearance();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
