import { AGENT_RUN_FIXED_TEXT_LOCALES } from "./agentRunFixedTextLocales.js";

const DELETE_REFUSAL_CODES = [
  "NEX_FIELD_AUTHORITY_DENIED",
  "EVENT_AUTHOR_REVEAL_DELETE_DENIED",
] as const;

export function deleteAuthorityRefusalText(
  message: string,
  language: string,
): string | null {
  if (!DELETE_REFUSAL_CODES.some((code) => message.includes(code))) return null;
  return AGENT_RUN_FIXED_TEXT_LOCALES[language.startsWith("ja") ? "ja" : "en"]
    .executionFailed;
}
