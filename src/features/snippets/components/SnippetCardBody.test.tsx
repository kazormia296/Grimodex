// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { SnippetCardBody } from "./SnippetCardBody";
import type { Snippet } from "../api";

const snippet = (content: string): Snippet => ({
  id: "s1",
  projectId: "p1",
  title: "",
  content,
  tagsCache: null,
  contentSource: null,
  sceneId: null,
  sourceChatMessageId: null,
  usageCount: 0,
  version: 0,
  createdAt: "2025-01-01",
  updatedAt: "2025-01-01",
});

describe("SnippetCardBody", () => {
  it.each([
    [
      "HTML",
      '<p><span data-authorship="ai" data-timestamp="2026-01-01T00:00:00.000Z">朝の雨が上がった。</span>傘を閉じる。</p>',
      "朝の雨が上がった。傘を閉じる。",
      "15 字",
    ],
    [
      "doc",
      JSON.stringify({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "一行目" }] },
          { type: "paragraph", content: [{ type: "text", text: "二行目" }] },
        ],
      }),
      "一行目\n二行目",
      "7 字",
    ],
    ["plain", "<注> 1 < 2 の話", "<注> 1 < 2 の話", "12 字"],
    ["empty HTML", "<p></p>", "", "0 字"],
    ["unclosed HTML", "<p>閉じていない", "閉じていない", "6 字"],
  ])("renders %s as plain text", (_name, content, expected, count) => {
    const { container } = render(
      <SnippetCardBody snippet={snippet(content)} />,
    );
    expect(container.querySelector("p")?.textContent).toBe(expected);
    expect(container.textContent).toContain(count);
    expect(container.textContent).not.toContain("<p>");
    expect(container.textContent).not.toContain('{"type"');
  });
});
