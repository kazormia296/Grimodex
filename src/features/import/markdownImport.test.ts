// @vitest-environment happy-dom
import { strToU8, zipSync } from "fflate";
import { expect, it, vi } from "vitest";
import { serializeSceneContent } from "@/features/export/zipExport/sceneSerializer";
import { DEFAULT_ZIP_EXPORT_SETTINGS } from "@/features/export/zipExport/types";
import { markdownToPmJson } from "@/features/external-mount/markdownBridge";
import { createNode } from "@/features/tree/api";
import { importTree } from "./importApi";
import { parseMarkdownZip } from "./markdownParser";

vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "p",
}));
vi.mock("@/features/timelapse/rebaseline", () => ({
  rebaselineScenesAtTail: vi.fn(),
}));
vi.mock("@/features/tree/api", () => ({
  listNodes: async () => [],
  createNode: vi.fn(async () => ({})),
}));

it("ZIP→Markdown ZIP: コードブロック内の # 行を題名と取り違えない", () => {
  const body = "Intro\n\n```\n# KEEP-COMMENT\ncode\n```";
  const { markdown } = serializeSceneContent(
    JSON.stringify(markdownToPmJson(body)),
    DEFAULT_ZIP_EXPORT_SETTINGS,
  );
  expect(markdown).toContain("# KEEP-COMMENT");
  const parsed = parseMarkdownZip(
    zipSync({ "chapters/01-root/01-First.md": strToU8(markdown) }),
  );
  expect(parsed.projectTitle).toBe("First");
  expect(parsed.tree).toMatchObject([
    { children: [{ children: [{ title: "First", bodyMarkdown: body }] }] },
  ]);
});

it("Markdown ZIP: 表に続くコードブロックの # 行も保存する", async () => {
  const parsed = parseMarkdownZip(
    zipSync({
      "First.md": strToU8(
        "| Key | Value |\n| --- | --- |\n| 01 | CELL-ONLY |\n\n```\n# KEEP-COMMENT\ncode\n```",
      ),
    }),
  );
  expect(await importTree(parsed.tree)).toMatchObject({
    errors: [],
    imported: 1,
  });
  const content = vi.mocked(createNode).mock.calls[0]![0].content!;
  expect(content).toContain("CELL-ONLY");
  expect(JSON.parse(content)).toMatchObject({
    content: [
      { type: "table" },
      { type: "codeBlock", content: [{ text: "# KEEP-COMMENT\ncode" }] },
    ],
  });
});
