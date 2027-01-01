import { describe, it, expect } from "vitest";
import { serializeSnippets } from "./snippetSerializer";
import { DEFAULT_ZIP_EXPORT_SETTINGS } from "./types";
import type { Snippet } from "@/features/snippets/api";

function fakeSnippet(overrides: Partial<Snippet> = {}): Snippet {
  return {
    id: "sn-1",
    projectId: "p1",
    title: "Test Snippet",
    content: "",
    tagsCache: null,
    sceneId: null,
    sourceChatMessageId: null,
    usageCount: 0,
    version: 0,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("snippetSerializer", () => {
  it("exports plain-text snippet bodies", () => {
    const [file] = serializeSnippets(
      [fakeSnippet({ content: "プレーンテキストのスニペット" })],
      DEFAULT_ZIP_EXPORT_SETTINGS,
    );
    expect(file.content).toContain("プレーンテキストのスニペット");
  });

  it("exports HTML snippet bodies as plain text", () => {
    const [file] = serializeSnippets(
      [fakeSnippet({ content: "<p>HTML <strong>body</strong></p>" })],
      DEFAULT_ZIP_EXPORT_SETTINGS,
    );
    expect(file.content).toContain("HTML body");
    expect(file.content).not.toContain("<p>");
  });

  it("exports ProseMirror JSON snippet bodies as markdown", () => {
    const [file] = serializeSnippets(
      [
        fakeSnippet({
          content:
            '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"PM snippet"}]}]}',
        }),
      ],
      DEFAULT_ZIP_EXPORT_SETTINGS,
    );
    expect(file.content).toContain("PM snippet");
  });

  it("keeps the text of a non-doc body that starts with a brace", () => {
    const [file] = serializeSnippets(
      [fakeSnippet({ content: "{主人公}は走った" })],
      DEFAULT_ZIP_EXPORT_SETTINGS,
    );
    expect(file.content).toMatch(/---\n\{主人公\}は走った\n$/);
  });

  it.each([
    ["<hero>こんにちは", "<hero>こんにちは\n"],
    ["<3", "<3\n"],
    ["a < b", "a < b\n"],
    ["<p>タグは段落です", "<p>タグは段落です\n"],
    ["　<p>タグ</p>", "　<p>タグ</p>\n"],
    ["<p>a</p>の説明", "<p>a</p>の説明\n"],
  ])("keeps the text of a plain body %j", (content, body) => {
    const [file] = serializeSnippets(
      [fakeSnippet({ content })],
      DEFAULT_ZIP_EXPORT_SETTINGS,
    );
    expect(file.content.endsWith("---\n" + body)).toBe(true);
  });

  it("keeps the exported text of a saved HTML body and a doc body unchanged", () => {
    const [html] = serializeSnippets(
      [fakeSnippet({ content: "<p>段落</p>" })],
      DEFAULT_ZIP_EXPORT_SETTINGS,
    );
    expect(html.content.endsWith("---\n段落\n")).toBe(true);
    const [doc] = serializeSnippets(
      [
        fakeSnippet({
          content:
            '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"PM snippet"}]}]}',
        }),
      ],
      DEFAULT_ZIP_EXPORT_SETTINGS,
    );
    expect(doc.content.endsWith("---\nPM snippet\n")).toBe(true);
  });
});
