// @vitest-environment happy-dom
import { strToU8, zipSync } from "fflate";
import { expect, it, vi } from "vitest";
import { serializeSceneContent } from "@/features/export/zipExport/sceneSerializer";
import { DEFAULT_ZIP_EXPORT_SETTINGS } from "@/features/export/zipExport/types";
import { markdownToPmJson } from "@/features/external-mount/markdownBridge";
import { createNode } from "@/features/tree/api";
import { importTree } from "./importApi";
import { chaptersToImportedNodes } from "./importTypes";
import {
  parseMarkdownMulti,
  parseMarkdownSingle,
  parseMarkdownZip,
} from "./markdownParser";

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

it.each([
  [
    "箇条書き",
    "single",
    "# C\n## S1\n- ```\n  LIST-CODE\n  ```\n## S2\nLIST-END",
  ],
  [
    "番号付き",
    "single",
    "# C\n## S1\n1. ```\n   ORDERED-CODE\n   ```\n## S2\nORDERED-END",
  ],
  ["閉じ忘れ", "single", "```md\nINTRO\n# C\n## S1\nFIRST\n## S2\nSECOND"],
  ["空白2個", "multi", "#  \nBODY-TWO"],
  ["空白1個", "multi", "# \nBODY-ONE"],
])(
  "%s: 元の本文行を場面に残し、書き込みまで届ける",
  async (_, mode, source) => {
    const roots =
      mode === "multi"
        ? parseMarkdownMulti([{ relPath: "First.md", content: source }]).tree
        : chaptersToImportedNodes(parseMarkdownSingle(source).chapters);
    const scenes = roots.flatMap((n) =>
      n.kind === "folder" ? n.children : [n],
    );
    const body = scenes.flatMap((n) =>
      n.kind === "scene" ? (n.bodyMarkdown?.split("\n") ?? []) : [],
    );
    const lines = source
      .split("\n")
      .filter((line) => line.trim() && !line.startsWith("#"));
    expect(body.filter((line) => line.trim())).toEqual(lines);

    vi.mocked(createNode).mockClear();
    expect((await importTree(roots)).errors).toEqual([]);
    const saved = vi
      .mocked(createNode)
      .mock.calls.map(([node]) => node.content);
    for (const line of lines) {
      // Fence delimiters become codeBlock nodes, not literal text.
      if (!line.includes("```")) {
        expect(saved.some((doc) => doc?.includes(line.trim()))).toBe(true);
      }
    }
  },
);
