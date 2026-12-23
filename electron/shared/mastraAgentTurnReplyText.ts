import {
  fail,
  isMastraAgentTurnId,
  isNonNegativeSafeInteger,
  keyIssue,
  MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX,
  plainEntries,
  type MastraAgentTurnParse,
  type MastraAgentTurnProgressPayload,
} from "./mastraAgentTurnWire.js";

export function parseMastraAgentTurnReplyTextPayload(
  value: unknown,
): MastraAgentTurnParse<MastraAgentTurnProgressPayload> {
  const entries = plainEntries(value);
  if (entries === null) return fail("not-object");
  const issue = keyIssue(entries, ["turnId", "sequence", "event"], []);
  if (issue !== null) return fail(issue);
  if (!isMastraAgentTurnId(entries.get("turnId"))) return fail("turn-id");
  const sequence = entries.get("sequence");
  if (!isNonNegativeSafeInteger(sequence) || sequence === 0) {
    return fail("progress-sequence");
  }
  const eventEntries = plainEntries(entries.get("event"));
  if (
    eventEntries === null ||
    keyIssue(eventEntries, ["kind", "text"], []) !== null
  ) {
    return fail("progress-event");
  }
  const text = eventEntries.get("text");
  if (
    eventEntries.get("kind") !== "response-text" ||
    typeof text !== "string" ||
    text.length === 0 ||
    text.length > MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX
  ) {
    return fail("progress-event");
  }
  return { ok: true, value: value as MastraAgentTurnProgressPayload };
}
