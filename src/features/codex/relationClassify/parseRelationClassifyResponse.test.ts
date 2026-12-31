import { describe, expect, it } from "vitest";
import {
  parseRelationClassifyResponse,
  RelationClassifyResponseError,
} from "./parseRelationClassifyResponse";

const context = {
  sentNames: ["親子", "友人", "先輩", "知人"],
  allExistingCategories: [] as string[],
  closedNameKeys: new Set(["private"]),
};
function parse(assignments: unknown[], allExistingCategories: string[] = []) {
  return parseRelationClassifyResponse(
    JSON.stringify({ assignments, extra: true }),
    { ...context, allExistingCategories },
  );
}

describe("関係の分類の応答", () => {
  it("空の配列は分類がない結果として扱う", () => {
    expect(parse([])).toEqual({ assignments: new Map(), discarded: 0 });
  });

  it("送った名前に完全一致し、すべての条件を満たす最初の行を採る", () => {
    const result = parse([
      null,
      "row",
      { name: 1, category: "A" },
      { name: "親子", category: 3 },
      { name: "未送信", category: "A" },
      { name: "親子 ", category: "家族" },
      { name: "親子", category: "\n家族" },
      { name: "親子", category: " か\u3099 ", ignored: 1 },
      { name: "親子", category: "別" },
      { name: "友人", category: "Private\ufe0f" },
      { name: "先輩", category: "𠮷".repeat(41) },
      { name: "先輩", category: "𠮷".repeat(40) },
      { name: "知人", category: "　 " },
    ]);
    expect([...result.assignments]).toEqual([
      ["親子", "が"],
      ["先輩", "𠮷".repeat(40)],
    ]);
    expect(result.discarded).toBe(11);
  });

  it("送った名前の表記を変えず、JSONの引用符と波括弧を読む", () => {
    const name = 'a"}{b';
    const json = JSON.stringify({
      assignments: [
        { name: "é", category: "A" },
        { name: "A", category: "B" },
        { name, category: "C" },
      ],
    });
    const result = parseRelationClassifyResponse("前置き " + json + " 後記", {
      ...context,
      sentNames: ["e\u0301", "a", name],
    });
    expect([...result.assignments]).toEqual([[name, "C"]]);
    expect(result.discarded).toBe(2);
  });

  it.each([
    "",
    "内緒{",
    "内緒 {…} " +
      JSON.stringify({ assignments: [{ name: "親子", category: "家族" }] }),
    '{"assignments":{}}',
    '{"assignments":[{"name":"内緒","category":"家族"}]}',
  ])("有効な行がないときは内容を含まない共通の例外を返す (%#)", (text) => {
    const read = () => parseRelationClassifyResponse(text, context);
    expect(read).toThrow(RelationClassifyResponseError);
    expect(read).toThrow(/^No valid relation assignments$/);
  });

  it.each([
    "\u3164",
    "a\u0000b",
    "a\u200bb",
    "a\u2028",
    "a\u2029",
    "a\ud800",
    "\ta",
    "PRIVATE",
    "A".repeat(41),
  ])("分類の文字と非公開名の検査を通らない行は採らない (%#)", (category) => {
    expect(() => parse([{ name: "親子", category }])).toThrow(
      RelationClassifyResponseError,
    );
  });

  it("19種類なら新たに1種類を採り、その分類をほかの行でも使える", () => {
    const result = parse(
      [
        { name: "親子", category: "private" },
        { name: "外した名前", category: "X" },
        { name: "親子", category: "A" },
        { name: "友人", category: "a" },
        { name: "友人", category: " A " },
        { name: "先輩", category: "B" },
        { name: "知人", category: "1" },
      ],
      Array.from({ length: 19 }, (_, i) => String(i)),
    );
    expect([...result.assignments]).toEqual([
      ["親子", "A"],
      ["友人", "A"],
      ["知人", "1"],
    ]);
    expect(result.discarded).toBe(4);
  });

  it.each([20, 21])(
    "%i種類なら一覧から外した既存名も使え、新規名は採らない",
    (count) => {
      const categories = Array.from({ length: count }, (_, i) => "分類" + i);
      const last = categories[count - 1];
      const result = parse(
        [
          { name: "親子", category: "新規" },
          { name: "友人", category: last },
        ],
        categories,
      );
      expect([...result.assignments]).toEqual([["友人", last]]);
      expect(result.discarded).toBe(1);
    },
  );
});
