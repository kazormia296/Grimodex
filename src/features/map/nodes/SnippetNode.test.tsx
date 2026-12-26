// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import type { NodeProps } from "@xyflow/react";
import { SnippetNode } from "./SnippetNode";

vi.mock("./FloatingHandle", () => ({ FloatingHandle: () => null }));
vi.mock("./NodeBranchToolbar", () => ({ NodeBranchToolbar: () => null }));

function renderNode(content: string, title: string | null = null) {
  const props = {
    id: "n1",
    data: { title, content },
    type: "snippet",
  } as unknown as NodeProps;
  const { container } = render(<SnippetNode {...props} />);
  const label = container.querySelector("span[title]")!;
  return { label, text: label.textContent, title: label.getAttribute("title") };
}

describe("SnippetNode", () => {
  it("shows plain HTML text for untitled content", () => {
    const result = renderNode(
      '<p><span data-authorship="ai">朝の雨が上がった。</span>傘を閉じる。</p>',
    );
    expect(result.text).toBe("朝の雨が上がった。傘を閉じる。");
    expect(result.title).toBe("朝の雨が上がった。傘を閉じる。");
  });
  it("preserves paragraph breaks from JSON", () => {
    const json = JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "一行目" }] },
        { type: "paragraph", content: [{ type: "text", text: "二行目" }] },
      ],
    });
    expect(renderNode(json).text).toBe("一行目\n二行目");
  });
  it("uses a 40-character plain label and ellipsis", () => {
    expect(renderNode(`<p>${"あ".repeat(50)}</p>`).text).toBe(
      `${"あ".repeat(40)}…`,
    );
  });
  it("keeps titled snippets on the title", () => {
    const result = renderNode("<p>本文</p>", "題");
    expect(result.text).toBe("題");
    expect(result.title).toBe("題");
  });
});
