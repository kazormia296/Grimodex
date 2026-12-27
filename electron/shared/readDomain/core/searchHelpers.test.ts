import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import * as searchHelpers from "./searchHelpers.js";
import { storedBodyPreviewText } from "../lib/storedBodyText.js";

it("差し込みのない preview は保存時の言及の文字を保つ", () => {
  const raw = '<p>前<span data-type="mention" data-id="v">@旧名</span></p>';
  expect(storedBodyPreviewText(raw)).toBe("前@旧名\n");
  expect(searchHelpers.snippetBodyExcerpt(raw, [])).toBe("前@旧名");
  expect(searchHelpers.snippetBodyExcerpt(raw, [], () => "@今の名")).toBe(
    "前@今の名",
  );
});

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
