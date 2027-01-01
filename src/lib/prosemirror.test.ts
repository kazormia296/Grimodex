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

describe("prosemirrorToSceneText", () => {
  it("名前を渡したときだけ、項目の言及を今の名前で読み、親文字と改行を保つ", () => {
    const mention = (id: string, kind?: string) => ({
      type: "mention",
      attrs: { id, kind, label: "旧名" },
    });
    const raw = JSON.stringify({
      type: "doc",
      content: [
        { type: "heading", content: [mention("a")] },
        {
          type: "paragraph",
          content: [
            mention("b", "codex"),
            mention("missing"),
            mention("a", "scene"),
            mention("b", "note"),
            { type: "text", text: "は" },
            { type: "ruby", attrs: { base: "港", annotation: "みなと" } },
          ],
        },
      ],
    });
    const names = new Map([
      ["a", "東岸"],
      ["b", "紺"],
    ]);
    expect(prosemirrorToSceneText(raw)).toBe("\nは港\n");
    expect(prosemirrorToSceneText(raw, names)).toBe("@東岸\n@紺は港\n");
    expect(prosemirrorToText(raw)).toBe("\nは\n");
  });

  it("言及の隣に壊れた節があっても、名前表を使う経路は保存 JSON を返さない", () => {
    const raw = JSON.stringify({
      type: "doc",
      content: [
        { type: "mention", attrs: { id: "hidden", label: "旧名" } },
        null,
      ],
    });
    expect(prosemirrorToSceneText(raw)).toBe(raw);
    expect(prosemirrorToSceneText(raw, new Map())).toBe("");
    expect(prosemirrorToSceneText(raw.slice(0, -1), new Map())).toBe("");
    expect(prosemirrorToSceneText("旧形式の平文", new Map())).toBe(
      "旧形式の平文",
    );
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
