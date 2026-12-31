import { describe, it, expect } from "vitest";
import {
  kakuyomuBodyToProseMirror,
  parseKakuyomuSections,
  extractEpisodeBody,
} from "./kakuyomuMarkup";

function parseDoc(json: string) {
  return JSON.parse(json) as {
    type: string;
    content: {
      type: string;
      content?: unknown[];
    }[];
  };
}

describe("kakuyomuBodyToProseMirror", () => {
  it("converts plain text to one paragraph", () => {
    const doc = parseDoc(kakuyomuBodyToProseMirror("本文"));
    expect(doc.content).toHaveLength(1);
    expect(doc.content[0]?.content).toEqual([{ type: "text", text: "本文" }]);
  });

  it("converts auto-ruby on trailing kanji", () => {
    const doc = parseDoc(kakuyomuBodyToProseMirror("ルビ記法《きほう》"));
    const inline = doc.content[0]?.content ?? [];
    expect(inline).toEqual([
      { type: "text", text: "ルビ" },
      { type: "ruby", attrs: { base: "記法", annotation: "きほう" } },
    ]);
  });

  it("auto-ruby base spans a contiguous kanji run including ヶ (霞ヶ関)", () => {
    // ヶ(U+30F6) は 霞ヶ関 / 三ヶ月 等で漢字連続の一部。base が 関 だけに
    // 割れて 霞ヶ が literal 化する回帰を防ぐ (AozoraInputRules と parity)。
    const doc = parseDoc(kakuyomuBodyToProseMirror("霞ヶ関《かすみがせき》"));
    const inline = doc.content[0]?.content ?? [];
    expect(inline).toEqual([
      { type: "ruby", attrs: { base: "霞ヶ関", annotation: "かすみがせき" } },
    ]);
  });

  it("converts pipe ruby", () => {
    const doc = parseDoc(
      kakuyomuBodyToProseMirror("｜カタカナ《カタカナよみ》"),
    );
    const inline = doc.content[0]?.content ?? [];
    expect(inline).toEqual([
      {
        type: "ruby",
        attrs: { base: "カタカナ", annotation: "カタカナよみ" },
      },
    ]);
  });

  it("leaves katakana auto-ruby as literal", () => {
    const doc = parseDoc(kakuyomuBodyToProseMirror("カタカナ《よみ》"));
    const inline = doc.content[0]?.content ?? [];
    expect(inline).toEqual([{ type: "text", text: "カタカナ《よみ》" }]);
  });

  it("converts emphasis dots", () => {
    const doc = parseDoc(kakuyomuBodyToProseMirror("《《傍点》》"));
    const inline = doc.content[0]?.content ?? [];
    expect(inline).toEqual([
      {
        type: "text",
        text: "傍点",
        marks: [{ type: "emphasisDots" }],
      },
    ]);
  });

  it("handles innermost emphasis dots pair when nested", () => {
    const doc = parseDoc(kakuyomuBodyToProseMirror("《《a《《b》》c》》"));
    const inline = doc.content[0]?.content ?? [];
    expect(
      inline.some(
        (n) =>
          typeof n === "object" &&
          n !== null &&
          "type" in n &&
          n.type === "text" &&
          "text" in n &&
          n.text === "b" &&
          "marks" in n,
      ),
    ).toBe(true);
  });

  it("preserves full-width indent", () => {
    const doc = parseDoc(kakuyomuBodyToProseMirror("　全角インデント"));
    expect(doc.content[0]?.content?.[0]).toEqual({
      type: "text",
      text: "　全角インデント",
    });
  });

  it("normalizes CRLF and trims trailing blank lines", () => {
    const doc = parseDoc(kakuyomuBodyToProseMirror("line1\r\nline2\r\n\r\n"));
    expect(doc.content).toHaveLength(1);
    expect(doc.content[0]?.content?.[0]).toEqual({
      type: "text",
      text: "line1\nline2",
    });
  });

  it("splits paragraphs on blank lines", () => {
    const doc = parseDoc(kakuyomuBodyToProseMirror("p1\n\np2"));
    expect(doc.content).toHaveLength(2);
  });
});

describe("parseKakuyomuSections", () => {
  it.each([
    { tail: "\n　\n続き", hasFollowingText: true },
    { tail: "\n　\n", hasFollowingText: false },
    { tail: "", hasFollowingText: false },
  ])(
    "本文を終えた見出しと後続行の有無を返す（末尾: $tail）",
    ({ tail, hasFollowingText }) => {
      const result = parseKakuyomuSections(
        `【タイトル】\n話1\n【本文（1行）】\n本文\n\n【文字数】${tail}`,
      );
      expect(result.bodyBoundary).toEqual({
        heading: "文字数",
        hasFollowingText,
      });
    },
  );

  it.each(["本文", "本文（1行）"])(
    "【%s】で宣言直後でない既知の見出しも末尾まで残す",
    (heading) => {
      const body = "冒頭\n\n【通知】\n【タイトル】\nEND-ONLY";
      const { sections } = parseKakuyomuSections(`【${heading}】\n${body}`);
      expect(extractEpisodeBody(sections)).toBe(body);
    },
  );

  it("parses 【section】 blocks", () => {
    const text = "【タイトル】\r\n話1\r\n\r\n【本文（4行）】\r\n本文\r\n";
    const { sections } = parseKakuyomuSections(text);
    expect(sections.get("タイトル")).toBe("話1");
    expect(extractEpisodeBody(sections)).toBe("本文");
  });
});
