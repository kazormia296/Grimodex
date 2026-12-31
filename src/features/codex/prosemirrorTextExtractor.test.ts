import { describe, it, expect } from "vitest";
import { extractPlainText } from "./prosemirrorTextExtractor";

describe("extractPlainText", () => {
  it("returns empty string for empty input", () => {
    expect(extractPlainText("")).toBe("");
  });

  it("returns empty string for invalid JSON", () => {
    expect(extractPlainText("not-json")).toBe("");
    expect(extractPlainText("{unclosed")).toBe("");
  });

  it("extracts text from a simple text node", () => {
    const doc = JSON.stringify({ type: "text", text: "Hello" });
    expect(extractPlainText(doc)).toBe("Hello");
  });

  it("extracts text from a simple paragraph", () => {
    const doc = JSON.stringify({
      type: "paragraph",
      content: [{ type: "text", text: "Hello World" }],
    });
    expect(extractPlainText(doc)).toBe("Hello World");
  });

  it("extracts text from nested doc > paragraph > text", () => {
    const doc = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Nested text" }],
        },
      ],
    });
    expect(extractPlainText(doc)).toBe("Nested text");
  });

  it("ルビの親文字だけを隣の文字につなぎ、通常の text 間と段落の区切りは残す", () => {
    const ruby = {
      type: "ruby",
      attrs: { base: "東京", annotation: "とうきょう" },
    };
    const doc = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "次は" },
            { type: "text", text: "新" },
            ruby,
            { type: "text", text: "駅" },
            { type: "text", text: "です" },
          ],
        },
        { type: "paragraph", content: [ruby, ruby] },
        { type: "paragraph", content: [{ type: "text", text: "終点" }] },
      ],
    });
    expect(extractPlainText(doc)).toBe("次は 新東京駅 です 東京東京 終点");
  });

  it("親文字のないルビや別のノードの base では text 間の空白を消さない", () => {
    const doc = JSON.stringify({
      type: "paragraph",
      content: [
        { type: "text", text: "前" },
        { type: "ruby", attrs: { annotation: "よみ" } },
        { type: "ruby", attrs: { base: 42 } },
        { type: "mention", attrs: { base: "対象外" } },
        { type: "text", text: "後" },
      ],
    });
    expect(extractPlainText(doc)).toBe("前 後");
  });

  it("extracts text from multiple paragraphs", () => {
    const doc = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Hello" },
            { type: "text", text: "World" },
          ],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "Second paragraph" }],
        },
      ],
    });
    const result = extractPlainText(doc);
    expect(result).toContain("Hello");
    expect(result).toContain("Second paragraph");
  });

  it("skips nodes with no text (e.g. hardBreak)", () => {
    const doc = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Before" },
            { type: "hardBreak" },
            { type: "text", text: "After" },
          ],
        },
      ],
    });
    const result = extractPlainText(doc);
    expect(result).toContain("Before");
    expect(result).toContain("After");
    // hardBreak has no text so it's simply skipped
    expect(result).not.toContain("hardBreak");
  });

  it("collapses multiple whitespace into single space", () => {
    const doc = JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "a" }] },
        { type: "paragraph", content: [{ type: "text", text: "b" }] },
      ],
    });
    const result = extractPlainText(doc);
    expect(result).toMatch(/^a b$/);
  });
});
