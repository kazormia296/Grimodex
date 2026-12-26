import { describe, expect, it } from "vitest";
import type { CodexEntry } from "./api";
import { withoutMatchedKeys } from "./entryCopySources";

const row = {
  type: "character",
  name: "名前",
  aliases: '["別名"]',
  excludedAliases: null,
  childrenBudget: null,
  contextMode: "mentioned",
  tagsCache: '["札"]',
  icon: "star",
} as unknown as CodexEntry;
const screen = { name: "名前", readingsMatch: true };

describe("保存待ちの印", () => {
  it.each([
    { key: "type", same: "character", other: "location" },
    { key: "aliases", same: '["別名"]', other: "[]" },
    { key: "excludedAliases", same: "[]", other: '["x"]' },
    { key: "childrenBudget", same: "compact", other: "none" },
  ])("$key は行と同じ値の時だけ除く", ({ key, same, other }) => {
    expect(withoutMatchedKeys({ [key]: same }, row, screen)).toEqual({});
    const pending = { [key]: other };
    expect(withoutMatchedKeys(pending, row, screen)).toBe(pending);
  });

  it("名前は画面の名前が行と同じ時に除き、読みは表示が同じ時に一緒に除く", () => {
    const pending = { name: "打った名前", readings: "{}" };
    expect(withoutMatchedKeys(pending, row, screen)).toEqual({});
    expect(
      withoutMatchedKeys(pending, row, { ...screen, readingsMatch: false }),
    ).toEqual({ readings: "{}" });
    expect(
      withoutMatchedKeys(pending, row, { ...screen, name: "打った名前" }),
    ).toBe(pending);
  });

  it("複製が写さない欄と、読みだけの保存待ちは除かない", () => {
    const pending = {
      contextMode: "mentioned",
      tagsCache: '["札"]',
      icon: "star",
      readings: "{}",
    };
    expect(withoutMatchedKeys(pending, row, screen)).toBe(pending);
  });
});
