import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import {
  AGENT_RUN_FIXED_TEXT_KEYS,
  type AgentRunFixedTexts,
} from "../shared/agentRunResumeWire.js";
import type { FixedResultKey } from "./agentRunResumeBatch.js";

const FIXED_TEXT_KEYS = {
  fixed_rejected: "rejected",
  fixed_unexecuted: "notExecuted",
  fixed_superseded: "notExecuted",
  fixed_expired: "notExecuted",
  fixed_executed: "alreadyExecuted",
  fixed_failed: "executionFailed",
  stripped: "staleResult",
} as const satisfies Record<FixedResultKey, keyof AgentRunFixedTexts>;

export function matchFixedTextLocale(texts: AgentRunFixedTexts) {
  return Object.values(AGENT_RUN_FIXED_TEXT_LOCALES).find((locale) =>
    AGENT_RUN_FIXED_TEXT_KEYS.every((key) => texts[key] === locale[key]),
  );
}

export function toBatchFixedTexts(
  texts: AgentRunFixedTexts,
): Record<FixedResultKey, string> {
  return Object.fromEntries(
    Object.entries(FIXED_TEXT_KEYS).map(([result, key]) => [
      result,
      texts[key],
    ]),
  ) as Record<FixedResultKey, string>;
}
