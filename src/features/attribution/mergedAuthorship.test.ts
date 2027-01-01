import { describe, expect, it } from "vitest";
import type { AuthorshipAttributes, AuthorshipSource } from "./AuthorshipMark";
import { mergeAuthorship } from "./mergedAuthorship";

const mark = (
  source: AuthorshipSource,
  extra: Partial<AuthorshipAttributes> = {},
): AuthorshipAttributes => ({
  source,
  timestamp: null,
  model: null,
  chatMessageId: null,
  traceId: null,
  toolName: null,
  toolVersion: null,
  manualOverride: false,
  originalLength: null,
  ...extra,
});

describe("mergeAuthorship（まとめる範囲の出どころ）", () => {
  it("空の範囲は印なし", () => {
    expect(mergeAuthorship([])).toBeNull();
  });

  it("印の無い文字しか無ければ印なし", () => {
    expect(mergeAuthorship([null, null])).toBeNull();
  });

  it("全部が人の印なら、最初の人の印をそのまま返す", () => {
    const first = mark("human", { timestamp: "t1" });
    const second = mark("human", { timestamp: "t2" });
    expect(mergeAuthorship([first, second])).toBe(first);
  });

  it("人と印なしが混ざっても、人の印を返す（印なしは人扱い）", () => {
    const human = mark("human", { timestamp: "t1" });
    expect(mergeAuthorship([null, human])).toBe(human);
  });

  it("AI が一つでもあれば AI。人の印より AI の印を優先する", () => {
    const human = mark("human");
    const ai = mark("ai", { model: "m1", chatMessageId: "c1" });
    expect(mergeAuthorship([human, ai])).toBe(ai);
  });

  it("AI が複数なら、最初の AI の印（モデルなどの属性も全部）", () => {
    const firstAi = mark("ai", { model: "m1", chatMessageId: "c1" });
    const secondAi = mark("ai", { model: "m2", chatMessageId: "c2" });
    expect(mergeAuthorship([firstAi, secondAi])).toBe(firstAi);
  });

  it("AI と不明が混ざれば AI", () => {
    const unknown = mark("unknown", { traceId: "u1" });
    const ai = mark("ai", { model: "m1" });
    expect(mergeAuthorship([unknown, ai])).toBe(ai);
  });

  it("AI が無く不明があれば不明。最初の不明の印", () => {
    const human = mark("human");
    const firstUnknown = mark("unknown", { traceId: "u1" });
    const secondUnknown = mark("unknown", { traceId: "u2" });
    expect(mergeAuthorship([human, firstUnknown, secondUnknown])).toBe(
      firstUnknown,
    );
  });

  it("不明と印なしだけなら不明", () => {
    const unknown = mark("unknown");
    expect(mergeAuthorship([null, unknown])).toBe(unknown);
  });
});
