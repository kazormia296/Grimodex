import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import * as searchHelpers from "./searchHelpers.js";

it("compares plain-text tokens like SQLite LIKE", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const like = sqlite.prepare("select ? like ? as hit");
    for (const [text, token] of [
      ["pre A post", "a"],
      ["É", "é"],
      ["aÉB", "AÉb"],
      ["AB", "a%b"],
      ["a\n😀b", "a%_b"],
      ["a😀b", "a_b"],
      ["ab", "a_b"],
      ["axb", "a.b"],
      ["a.b", "a.b"],
      ["a([b", "a([b"],
      ["9", "[9]"],
      ["a\\b", "a\\b"],
      ["a\nb", "a_b"],
      ["ab\0c", "c"],
      ["xab\0c", "ab\0ignored"],
      ["xabx", "ab\0ignored"],
      ["", "%"],
      ["", "_"],
    ] as const) {
      expect(
        searchHelpers.likeContains(text, token),
        JSON.stringify([text, token]),
      ).toBe(like.get(text, `%${token}%`)?.["hit"] === 1);
    }
  } finally {
    sqlite.close();
  }
});
