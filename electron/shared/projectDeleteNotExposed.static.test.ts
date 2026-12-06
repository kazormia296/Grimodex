import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * SRD/1 Z7：AI は作品を削除できない。取り込みの記録がある作品も削除できるようにする変更で、
 * アプリ内 AI の道具に作品の削除を足さないことを固定する。
 * MCP の道具名は grimodex-mcp の standalone_mcp_tool_names_are_pinned_without_identity_correction が固定する
 * （共有 Rust の試験から renderer の file を読むと、CI の対象の選び方が崩れるので、ここに置く）。
 */
const repoRoot = path.resolve(__dirname, "..", "..");
const CATALOGS = [
  path.join("src", "features", "chat", "agent", "toolDefinitions.ts"),
  path.join("electron", "shared", "agentReadToolDefinitions.ts"),
  path.join("electron", "shared", "mastraWriteToolDefinitions.ts"),
  path.join("electron", "shared", "mastraUiToolDefinitions.ts"),
];

describe("project deletion is not exposed as an AI tool", () => {
  it.each(CATALOGS)("%s names no project delete tool", (relative) => {
    const source = readFileSync(path.join(repoRoot, relative), "utf8");
    expect(source).toContain("name");
    expect(source).not.toMatch(
      /project_delete|delete_project|projectDelete|deleteProject/,
    );
  });
});
