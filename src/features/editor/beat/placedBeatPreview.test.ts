import { Schema } from "@tiptap/pm/model";
import { describe, it, expect } from "vitest";
import {
  clipPreview,
  extractPlacedBeatPreview,
  extractPlacedBeatPreviewFromDoc,
  extractPlacedBeatPreviewFromString,
} from "./placedBeatPreview";

function paragraph(text: string) {
  return { type: "paragraph", content: text ? [{ type: "text", text }] : [] };
}

function sceneBeat(text: string) {
  return { type: "sceneBeat", content: text ? [{ type: "text", text }] : [] };
}

function doc(blocks: object[]) {
  return { type: "doc", content: blocks };
}

describe("extractPlacedBeatPreview", () => {
  it("placed beat なし → '[]'", () => {
    expect(
      extractPlacedBeatPreview(doc([paragraph("intro"), paragraph("body")])),
    ).toBe("[]");
  });

  it("sceneBeat のテキストを doc 順に取り出す", () => {
    const result = extractPlacedBeatPreview(
      doc([sceneBeat("Beat 1"), paragraph("narration"), sceneBeat("Beat 2")]),
    );
    expect(JSON.parse(result)).toEqual(["Beat 1", "Beat 2"]);
  });

  it("空 sceneBeat はスキップする", () => {
    const result = extractPlacedBeatPreview(
      doc([sceneBeat(""), sceneBeat("real")]),
    );
    expect(JSON.parse(result)).toEqual(["real"]);
  });

  it("60 文字超は切り詰める / 改行は空白に正規化される", () => {
    const long = "あ".repeat(80);
    const result = extractPlacedBeatPreview(
      doc([sceneBeat("multi\nline\ttext"), sceneBeat(long)]),
    );
    const items = JSON.parse(result);
    expect(items[0]).toBe("multi line text");
    expect(items[1]).toHaveLength(60);
  });

  it("ネストした構造の中の sceneBeat も拾う", () => {
    const result = extractPlacedBeatPreview({
      type: "doc",
      content: [
        {
          type: "blockquote",
          content: [sceneBeat("nested")],
        },
      ],
    });
    expect(JSON.parse(result)).toEqual(["nested"]);
  });

  it("非オブジェクト入力は '[]' を返す", () => {
    expect(extractPlacedBeatPreview(null)).toBe("[]");
    expect(extractPlacedBeatPreview(undefined)).toBe("[]");
    expect(extractPlacedBeatPreview("string")).toBe("[]");
  });
});

describe("extractPlacedBeatPreviewFromString", () => {
  it("空文字 / '{}' は '[]'", () => {
    expect(extractPlacedBeatPreviewFromString("")).toBe("[]");
    expect(extractPlacedBeatPreviewFromString("{}")).toBe("[]");
  });

  it("壊れた JSON は '[]'", () => {
    expect(extractPlacedBeatPreviewFromString("not-json")).toBe("[]");
  });

  it("正常な PM JSON 文字列を解釈する", () => {
    const json = JSON.stringify(doc([sceneBeat("from-string")]));
    expect(JSON.parse(extractPlacedBeatPreviewFromString(json))).toEqual([
      "from-string",
    ]);
  });
});

describe("長さを指定した切り方", () => {
  it("指定した長さの境界でもサロゲートペアの直前で切る", () => {
    expect(clipPreview(`${"あ".repeat(9)}𠮷続き`, 10)).toBe("あ".repeat(9));
    expect(clipPreview("あ".repeat(12), 10)).toBe("あ".repeat(10));
  });
});

describe("60 文字の境界にある補助漢字", () => {
  const schema = new Schema({
    nodes: {
      doc: { content: "sceneBeat+" },
      sceneBeat: { content: "text*" },
      text: {},
    },
  });

  it.each([
    [58, `${"あ".repeat(58)}𠮷`],
    [59, "あ".repeat(59)],
    [60, "あ".repeat(60)],
  ])("先頭 %i 字の後の補助漢字は、文字の途中で切らない", (length, expected) => {
    const json = doc([sceneBeat(`${"あ".repeat(length)}𠮷`)]);
    const fromString = extractPlacedBeatPreviewFromString(JSON.stringify(json));
    const fromDoc = extractPlacedBeatPreviewFromDoc(schema.nodeFromJSON(json));

    expect(JSON.parse(fromString)).toEqual([expected]);
    expect(JSON.parse(fromDoc)).toEqual([expected]);
  });
});
