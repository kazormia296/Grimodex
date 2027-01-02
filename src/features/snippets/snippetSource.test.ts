import { describe, expect, it } from "vitest";
import { originalContent } from "@/features/import/ai/aiImportContent";
import { snippetSource } from "./snippetSource";

describe("snippetSource", () => {
  it("取り込んだ断片は、列が human でも human と数えない", () => {
    const content = originalContent(["書きためた台詞"], "text");
    expect(snippetSource({ content, contentSource: "human" })).toBe("unknown");
    expect(
      snippetSource({
        content: '<p><span data-authorship="unknown">台詞</span></p>',
        contentSource: null,
      }),
    ).toBe("unknown");
  });

  it("ほかの断片は今までどおり", () => {
    const text = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: '"source":"unknown"' }],
        },
      ],
    });
    expect(snippetSource({ content: text, contentSource: "human" })).toBe(
      "human",
    );
    expect(snippetSource({ content: "unknown", contentSource: null })).toBe(
      "human",
    );
    expect(
      snippetSource({
        content: originalContent(["a"], "text"),
        contentSource: "ai",
      }),
    ).toBe("ai");
  });
});
