import { describe, expect, it } from "vitest";
import {
  prosemirrorToSceneText,
  prosemirrorToText,
  tiptapContentFromDb,
} from "./prosemirror";

describe("tiptapContentFromDb", () => {
  it("parses ProseMirror JSON string into object for TipTap", () => {
    const raw = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "hello" }],
        },
      ],
    });
    const out = tiptapContentFromDb(raw);
    expect(out).toEqual(JSON.parse(raw));
  });

  it("returns empty for empty or {}", () => {
    expect(tiptapContentFromDb("")).toBe("");
    expect(tiptapContentFromDb("{}")).toBe("");
  });

  it("passes through non-JSON (e.g. HTML) unchanged", () => {
    const html = "<p>x</p>";
    expect(tiptapContentFromDb(html)).toBe(html);
  });
});

describe("prosemirrorToText", () => {
  it("場面の読み取りだけに親文字を入れ、注釈位置と照合に使う本文は変えない", () => {
    const raw = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "heading",
          content: [
            { type: "ruby", attrs: { base: "𠮷田", annotation: "よしだ" } },
          ],
        },
        {
          type: "paragraph",
          content: [
            { type: "ruby", attrs: { annotation: "よみ" } },
            { type: "ruby", attrs: { base: 123 } },
            { type: "mention", attrs: { base: "別の属性" } },
            { type: "text", text: "次" },
          ],
        },
      ],
    });
    expect(prosemirrorToText(raw)).toBe("\n次\n");
    expect(prosemirrorToSceneText(raw)).toBe("𠮷田\n次\n");
  });

  const text = { type: "text", text: "本文" };
  const paragraph = { type: "paragraph", content: [text] };
  it.each([
    ["段落のみ", [paragraph]],
    ["見出し", [{ type: "heading", content: [text] }]],
    [
      "ハードブレイク",
      [{ type: "paragraph", content: [text, { type: "hardBreak" }, text] }],
    ],
    ["複数段落", [paragraph, paragraph]],
    ["空の doc", []],
  ])("ルビの無い文書では改行も含めて一致する：%s", (_, content) => {
    const raw = JSON.stringify({ type: "doc", content });
    expect(prosemirrorToSceneText(raw)).toBe(prosemirrorToText(raw));
  });

  it("前後の文字にルビの親文字だけをつなぐ", () => {
    const raw = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "新" },
            { type: "ruby", attrs: { base: "東京", annotation: "とうきょう" } },
            { type: "text", text: "駅" },
          ],
        },
      ],
    });
    expect(prosemirrorToSceneText(raw)).toBe("新東京駅\n");
  });

  it("extracts text from ProseMirror JSON string", () => {
    const raw = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "a" }],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "b" }],
        },
      ],
    });
    expect(prosemirrorToText(raw).trim()).toBe("a\nb");
  });
});
