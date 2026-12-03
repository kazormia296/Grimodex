import { describe, expect, it } from "vitest";
import {
  AGENT_RUN_STOP_WORDS,
  AGENT_RUN_STOP_WORD_TABLE,
  resolveAgentRunStopWord,
} from "./agentRunStopReason.js";
import {
  AGENT_RUN_INTERRUPT_REASONS,
  AGENT_RUN_TERMINAL_REASONS,
} from "./agentRunTypes.js";

const exits = [
  ["completed", "terminal", "completed", true],
  ["limit_calls", "terminal", "completed", true],
  ["limit_questions", "terminal", "completed", true],
  ["limit_tokens", "terminal", "limit_tokens", true],
  ["output_truncated", "terminal", "output_truncated", true],
  ["context_window_exceeded", "terminal", "context_window_exceeded", false],
  ["provider_error", "terminal", "provider_error", false],
  ["record_failed", "terminal", "record_failed", false],
  ["timeout", "terminal", "timeout", false],
  ["author_stop", "terminal", "user_stop", true],
  ["project_switch", "interrupt", "workspace_switched", false],
  ["workspace_switch", "interrupt", "workspace_switched", false],
  ["window_close", "interrupt", "app_shutdown", false],
  ["abandoned", "interrupt", "renderer_lost", false],
] as const;

describe("AgentRun stop words", () => {
  it("has exactly the agreed words and a table entry for each", () => {
    expect([...AGENT_RUN_STOP_WORDS].sort()).toEqual(
      exits.map(([word]) => word).sort(),
    );
    expect(Object.keys(AGENT_RUN_STOP_WORD_TABLE).sort()).toEqual(
      [...AGENT_RUN_STOP_WORDS].sort(),
    );
  });

  it.each(exits)(
    "%s を記録の有無に応じて対応する理由に写す",
    (word, kind, reason, savesRows) => {
      const mapping = { kind, reason, savesRows };
      expect(AGENT_RUN_STOP_WORD_TABLE[word]).toEqual(mapping);
      expect(resolveAgentRunStopWord(word, { recorded: true })).toEqual(
        mapping,
      );
      expect(resolveAgentRunStopWord(word, { recorded: false })).toEqual(
        kind === "terminal" || word === "abandoned"
          ? mapping
          : { kind: "terminal", reason: "user_stop", savesRows: true },
      );
      const reasons =
        kind === "terminal"
          ? AGENT_RUN_TERMINAL_REASONS
          : AGENT_RUN_INTERRUPT_REASONS;
      expect(reasons).toContain(AGENT_RUN_STOP_WORD_TABLE[word].reason);
    },
  );

  it.each(["unknown", "policy_revoked", "__proto__", "constructor"])(
    "does not resolve %s",
    (word) => {
      expect(resolveAgentRunStopWord(word, { recorded: true })).toBeUndefined();
      expect(
        resolveAgentRunStopWord(word, { recorded: false }),
      ).toBeUndefined();
    },
  );
});
