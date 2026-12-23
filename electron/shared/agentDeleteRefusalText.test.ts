import { expect, it } from "vitest";
import { deleteAuthorityRefusalText } from "./agentDeleteRefusalText.js";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "./agentRunFixedTextLocales.js";

it.each(["NEX_FIELD_AUTHORITY_DENIED", "EVENT_AUTHOR_REVEAL_DELETE_DENIED"])(
  "削除の断りは言語に合う固定の文と一致する（%#）",
  (code) => {
    const message = `agent_event_delete: ${code}: failed`;
    for (const language of ["ja", "ja-JP", "en", "fr"]) {
      const locale = language === "ja" || language === "ja-JP" ? "ja" : "en";
      expect(deleteAuthorityRefusalText(message, language)).toBe(
        AGENT_RUN_FIXED_TEXT_LOCALES[locale].executionFailed,
      );
    }
  },
);

it("対象外の文には null を返す", () => {
  expect(
    deleteAuthorityRefusalText("update_event: version conflict", "ja"),
  ).toBeNull();
});
