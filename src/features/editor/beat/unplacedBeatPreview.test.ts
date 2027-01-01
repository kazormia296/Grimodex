import { describe, it, expect } from "vitest";
import {
  buildUnplacedBeatPreview,
  extractUnplacedBeatPreview,
} from "./unplacedBeatPreview";

type UnplacedBeatLike = { content: { text?: string }[] };

const beat = (text: string): UnplacedBeatLike => ({
  content: [{ text }],
});

it("表示外・空欄も含めて番号が重複する全行を番号なしにする", () => {
  const beats = ["a", "b", "c", "c", "d", "e", "f", "g", "a"].map((id) => ({
    id,
    ...beat(id),
  }));
  expect(
    buildUnplacedBeatPreview([...beats, { id: "b", content: [] }]),
  ).toEqual({
    unplacedBeatPreview: '["a","b","c","c","d","e","f","g"]',
    unplacedBeatIds: ["", "", "", "", "d", "e", "f", "g"],
  });
});

it.each([
  ["null の行", null],
  ["オブジェクトでない行", "不正"],
  ["content が null", { id: "bad", content: null }],
  ["content の要素が null", { id: "bad", content: [null] }],
  ["content が文字列", { id: "bad", content: "文字列" }],
  ["content が数", { id: "bad", content: 42 }],
])("%s でも投げず、有効な行の表示と番号を残す", (_, row) => {
  const rows = [
    { id: "a", ...beat("前") },
    row,
    { id: "b", ...beat("後") },
  ] as unknown as UnplacedBeatLike[];
  expect(buildUnplacedBeatPreview(rows)).toEqual({
    unplacedBeatPreview: '["前","後"]',
    unplacedBeatIds: ["a", "b"],
  });
});

it("同じ行の content の null・undefined だけを飛ばす", () => {
  const rows = [
    { id: "a", content: [null, { text: "前" }, undefined, { text: "後" }] },
  ] as unknown as UnplacedBeatLike[];
  expect(buildUnplacedBeatPreview(rows)).toEqual({
    unplacedBeatPreview: '["前後"]',
    unplacedBeatIds: ["a"],
  });
});

describe("extractUnplacedBeatPreview", () => {
  it("0件のとき空配列JSONを返す", () => {
    expect(extractUnplacedBeatPreview([])).toBe("[]");
  });

  it("1件の短いビートをJSON配列で返す", () => {
    expect(extractUnplacedBeatPreview([beat("Hello")])).toBe('["Hello"]');
  });

  it("60文字を超えるテキストは切り詰める", () => {
    const long = "あ".repeat(70);
    const result = JSON.parse(extractUnplacedBeatPreview([beat(long)]));
    expect(result[0]).toBe("あ".repeat(60));
  });

  it("先頭8件のみ使用する", () => {
    const beats = Array.from({ length: 10 }, (_, i) => beat(String(i)));
    const result = JSON.parse(extractUnplacedBeatPreview(beats));
    expect(result).toHaveLength(8);
    expect(result[0]).toBe("0");
    expect(result[7]).toBe("7");
  });

  it("JSON配列として有効な文字列を返す", () => {
    const result = extractUnplacedBeatPreview([beat("X"), beat("Y")]);
    expect(() => JSON.parse(result)).not.toThrow();
    expect(JSON.parse(result)).toEqual(["X", "Y"]);
  });

  it("content が空の場合はスキップする", () => {
    const beatsWithEmpty = [{ content: [] } as UnplacedBeatLike, beat("有効")];
    const result = JSON.parse(extractUnplacedBeatPreview(beatsWithEmpty));
    expect(result).toEqual(["有効"]);
  });

  it("text プロパティが undefined の場合はスキップする", () => {
    const beatsWithNoText = [
      { content: [{}] } as UnplacedBeatLike,
      beat("有効"),
    ];
    const result = JSON.parse(extractUnplacedBeatPreview(beatsWithNoText));
    expect(result).toEqual(["有効"]);
  });

  it("null を渡された場合は空配列JSONを返す", () => {
    expect(
      extractUnplacedBeatPreview(null as unknown as UnplacedBeatLike[]),
    ).toBe("[]");
  });

  it("改行・タブを半角スペースに正規化する", () => {
    const multiline = beat("line1\nline2\ttab");
    const result = JSON.parse(extractUnplacedBeatPreview([multiline]));
    expect(result[0]).toBe("line1 line2 tab");
  });
});

describe("60 文字の境界にあるサロゲートペア", () => {
  it.each([
    ["59 字の後の補助漢字", `${"あ".repeat(59)}𠮷続き`, "あ".repeat(59)],
    ["60 字の通常の文字", "あ".repeat(60), "あ".repeat(60)],
  ])("未配置ビートの見出しを文字の境界で切る（%s）", (_, text, expected) => {
    const items: string[] = JSON.parse(
      extractUnplacedBeatPreview([beat(text)]),
    );

    expect(items).toEqual([expected]);
    expect(items[0]).not.toMatch(/[\uD800-\uDFFF]/u);
  });
});
