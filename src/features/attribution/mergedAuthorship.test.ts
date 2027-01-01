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

  // 優先される印を先頭、後ろ、印なしの前後に置いて、並びで決めていないことを押さえる。
  it("先頭が人でも、後ろの AI を選ぶ（[人, AI]）", () => {
    const ai = mark("ai", { model: "m1" });
    expect(mergeAuthorship([mark("human"), ai])).toBe(ai);
  });

  it("先頭が不明でも、後ろの AI を選ぶ（[不明, AI]）", () => {
    const ai = mark("ai", { model: "m1" });
    expect(mergeAuthorship([mark("unknown"), ai])).toBe(ai);
  });

  it("後ろが印なしでも、先頭の AI を選ぶ（[AI, 印なし]）", () => {
    const ai = mark("ai", { model: "m1" });
    expect(mergeAuthorship([ai, null])).toBe(ai);
  });

  it("後ろが印なしでも、先頭の不明を選ぶ（[不明, 印なし]）", () => {
    const unknown = mark("unknown");
    expect(mergeAuthorship([unknown, null])).toBe(unknown);
  });

  it("先頭が不明でも、後ろの人より不明を選ぶ（[不明, 人]）", () => {
    const unknown = mark("unknown");
    expect(mergeAuthorship([unknown, mark("human")])).toBe(unknown);
  });

  it("後ろが人でも、先頭の人の印を選ぶ（[人, 人]）と、後ろの人は選ばない", () => {
    const first = mark("human", { timestamp: "t1" });
    expect(mergeAuthorship([first, mark("human", { timestamp: "t2" })])).toBe(
      first,
    );
  });

  it("先頭が AI なら、後ろの人を選ばず AI（[AI, 人]）", () => {
    const ai = mark("ai", { model: "m1" });
    expect(mergeAuthorship([ai, mark("human")])).toBe(ai);
  });

  it("先頭が AI なら、後ろの不明を選ばず AI（[AI, 不明]）", () => {
    const ai = mark("ai", { model: "m1" });
    expect(mergeAuthorship([ai, mark("unknown")])).toBe(ai);
  });

  it("人の印の後ろに印なしが来ても、人の印を返す（[人, 印なし]）", () => {
    const human = mark("human", { timestamp: "t1" });
    expect(mergeAuthorship([human, null])).toBe(human);
  });

  it("手動の印（manualOverride）の AI も、並びに関係なく AI の印として返す", () => {
    const manualAi = mark("ai", { model: "m1", manualOverride: true });
    expect(mergeAuthorship([manualAi, mark("human")])).toBe(manualAi);
  });
});
