import { expect, it } from "vitest";
import { parseMastraAgentTurnReplyTextPayload } from "./mastraAgentTurnReplyText.js";
import { MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX as max } from "./mastraAgentTurnWire.js";

const envelope = {
  turnId: "00000000-0000-4000-8000-000000000001",
  sequence: 1,
};
const kind = "response-text";

it("accepts reply text up to the reply's total bound", () => {
  for (const text of ["A", "A".repeat(max)]) {
    const payload = { ...envelope, event: { kind, text } };
    expect(parseMastraAgentTurnReplyTextPayload(payload)).toEqual({
      ok: true,
      value: payload,
    });
  }
});

it("rejects empty, missing, non-string, oversized and extra-key reply text", () => {
  const valid = { kind, text: "A" };
  expect(
    parseMastraAgentTurnReplyTextPayload({ ...envelope, event: valid }).ok,
  ).toBe(true);
  for (const event of [
    { kind, text: "" },
    { kind },
    { kind, text: 1 },
    { kind, text: ["A"] },
    { kind, text: "A".repeat(max + 1) },
    { ...valid, sendIndex: 1 },
    { kind: "memory-degraded", text: "A" },
    null,
  ]) {
    expect(
      parseMastraAgentTurnReplyTextPayload({ ...envelope, event }).ok,
    ).toBe(false);
  }
  for (const extra of [
    { turnId: "bad" },
    { sequence: 0 },
    { sequence: 1.5 },
    { extra: true },
  ]) {
    expect(
      parseMastraAgentTurnReplyTextPayload({
        ...envelope,
        event: valid,
        ...extra,
      }).ok,
    ).toBe(false);
  }
});
