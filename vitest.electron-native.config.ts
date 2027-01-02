/// <reference types="vitest/config" />
/**
 * 実 Native（N-API addon）を載せる Electron main の pipeline 試験用 config
 * （NIR-1 DA-1 DR-DA1-9）。既存の `electron` stage は addon を持たないので、
 * `*.pipeline.spec.ts` はこの config だけが拾う（`vitest.electron.config.ts` の
 * include は `*.test.ts` なので重ならない）。
 *
 * 実行（addon を作った後）:
 *   pnpm napi:build
 *   pnpm exec vitest --config vitest.electron-native.config.ts --run
 */
import path from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  resolve: {
    alias: [
      // CI の native job は workspace の package を build しないので、source を読む。
      {
        find: /^@grimodex\/scan-contract$/,
        replacement: path.resolve(
          __dirname,
          "./packages/scan-contract/src/index.ts",
        ),
      },
      {
        find: /^@grimodex\/scan-contract\/web-editor-handoff$/,
        replacement: path.resolve(
          __dirname,
          "./packages/scan-contract/src/webEditorWorkspaceHandoff.ts",
        ),
      },
      {
        find: /^@grimodex\/scan-core$/,
        replacement: path.resolve(
          __dirname,
          "./packages/scan-core/src/index.ts",
        ),
      },
      // The renderer's `@` alias, for the spec that runs the renderer's own API
      // functions against the real router and Native (d2bRendererWriters).
      { find: "@", replacement: path.resolve(__dirname, "./src") },
    ],
  },
  test: {
    name: "electron-native",
    environment: "node",
    include: ["electron/main/**/*.pipeline.spec.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    pool: "forks",
    fileParallelism: false,
  },
});
