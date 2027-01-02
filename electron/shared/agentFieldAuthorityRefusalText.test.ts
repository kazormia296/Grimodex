import { expect, it } from "vitest";
import { en, ja, refusals } from "../test-fixtures/fieldAuthorityRefusal.js";
import { fieldAuthorityRefusalText } from "./agentFieldAuthorityRefusalText.js";

it.each([
  ["ja-JP", refusals.update_event, ja],
  ["en", refusals.update_foreshadow, en],
  ["fr", "NEX_FIELD_AUTHORITY_DENIED", en],
  ["ja", "EVENT_AUTHOR_REVEAL_DELETE_DENIED", null],
] as const)("項目の権限の断りだけを訳す: %s %s", (language, message, text) => {
  expect(fieldAuthorityRefusalText(message, language)).toBe(text);
});
