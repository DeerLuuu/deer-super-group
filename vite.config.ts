import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import {
  isReactCompilerBuild,
  reactCompilerBabelPlugins,
} from "./src/shell/reactCompilerBoundary.js";

export default defineConfig(({ command }) => {
  const compilerEnabled = isReactCompilerBuild(command);
  return {
  base: "./",
  plugins: [
    react(
      compilerEnabled
        ? {
            babel: {
              // RC1-0: one allowlisted renderer component only; tests/dev never load this.
              plugins: [...reactCompilerBabelPlugins()],
            },
          }
        : {},
    ),
  ],
  server: {
    port: 5173,
    strictPort: true,
  },
  test: {
    // branches/ 是本地 git worktree（整目录 gitignore）；从主工作树跑测试时
    // 不应把各分支副本再跑一遍（会双倍加载并触发 5s 超时）。
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/dist-electron/**",
      "**/branches/**",
    ],
    // 本机 Windows + SQLite 的 git/chat 集成用例在默认并行下会超过 5s；
    // 与本仓库文档中的验证命令保持一致，避免普通的 pnpm test 因负载闪断。
    testTimeout: 20_000,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      output: {
        manualChunks(id) {
          const path = id.replace(/\\/g, "/");
          if (!path.includes("/node_modules/")) return undefined;
          if (path.includes("/dockview/") || path.includes("/dockview-core/") || path.includes("/dockview-react/")) {
            return "vendor-dockview";
          }
          if (
            path.includes("/react-markdown/") ||
            path.includes("/remark-") ||
            path.includes("/rehype-") ||
            path.includes("/unified/") ||
            path.includes("/micromark") ||
            path.includes("/mdast-") ||
            path.includes("/hast-") ||
            path.includes("/property-information/") ||
            path.includes("/space-separated-tokens/") ||
            path.includes("/comma-separated-tokens/") ||
            path.includes("/vfile/") ||
            path.includes("/unist-") ||
            path.includes("/ccount/") ||
            path.includes("/character-entities/") ||
            path.includes("/decode-named-character-reference/") ||
            path.includes("/devlop/") ||
            path.includes("/html-url-attributes/") ||
            path.includes("/longest-streak/") ||
            path.includes("/markdown-table/") ||
            path.includes("/trim-lines/") ||
            path.includes("/zwitch/")
          ) {
            return "vendor-markdown";
          }
          if (
            path.includes("/react/") ||
            path.includes("/react-dom/") ||
            path.includes("/scheduler/")
          ) {
            return "vendor-react";
          }
          if (path.includes("/zod/")) return "vendor-zod";
          return undefined;
        },
      },
    },
  },
  };
});
