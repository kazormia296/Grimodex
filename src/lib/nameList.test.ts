import { beforeEach, describe, expect, it, vi } from "vitest";

const { i18n } = vi.hoisted(() => ({
  i18n: {
    language: "ja",
    t: (key: string, options: { count: number }) => `${key}:${options.count}`,
  },
}));

vi.mock("@/lib/i18n", () => ({ default: i18n }));

import { formatNameList } from "./nameList";

beforeEach(() => {
  i18n.language = "ja";
});

describe("formatNameList", () => {
  it("5 件ちょうどは、すべての名前を並べ、「他」を付けない", () => {
    expect(formatNameList(["a", "b", "c", "d", "e"])).toBe("a、b、c、d、e");
  });

  it("6 件では先頭 5 件と「他 1 件」にする", () => {
    expect(formatNameList(["a", "b", "c", "d", "e", "f"])).toBe(
      "a、b、c、d、e、common.more:1",
    );
  });

  it("同じ名前は 1 回だけ並べ、「他」の件数は項目の数で数える", () => {
    expect(formatNameList(["a", "a", "b", "c", "d", "e", "f"])).toBe(
      "a、b、c、d、e、common.more:1",
    );
    expect(formatNameList(["a", "a"])).toBe("a");
  });

  it("英語では「, 」で区切る", () => {
    i18n.language = "en";
    expect(formatNameList(["a", "b", "c", "d", "e", "f"])).toBe(
      "a, b, c, d, e, common.more:1",
    );
  });
});
