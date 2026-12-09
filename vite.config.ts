import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Tauri 官方推荐配置：端口固定 1420，避免与后端冲突
export default defineConfig({
  base: "./",
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: "esnext",
    outDir: "dist",
    sourcemap: false,
  },
});
