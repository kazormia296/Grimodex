import { describe, expect, it } from "vitest";
import type { AgentStoppedReason } from "@/features/chat/agent/agentLoop";
import type { ChatStopCause } from "@/lib/activeTurnStopRegistry";
import { IpcInvokeError } from "@/lib/tauri";
import {
  failureWord,
  terminalWordForAgentLoop,
  terminalWordForStop,
} from "./agentRunTerminalWord";

const stopWords = {
  completed: ["completed", "output_truncated"],
  limit_calls: ["limit_calls", "output_truncated"],
  limit_questions: ["limit_questions", "output_truncated"],
  limit_tokens: ["limit_tokens", "output_truncated"],
  aborted: [undefined, undefined],
} satisfies Record<AgentStoppedReason, [unknown, unknown]>;

describe("AgentRun terminal words", () => {
  it.each(Object.entries(stopWords))(
    "maps loop stop %s with and without truncated output",
    (reason, [normal, truncated]) => {
      const stoppedReason = reason as AgentStoppedReason;
      expect(
        terminalWordForAgentLoop({ stoppedReason, outputTruncated: false }),
      ).toBe(normal);
      expect(
        terminalWordForAgentLoop({ stoppedReason, outputTruncated: true }),
      ).toBe(truncated);
    },
  );

  const stopCauses = [
    "author_stop",
    "project_switch",
    "workspace_switch",
    "window_close",
    undefined,
  ] satisfies (ChatStopCause | undefined)[];
  it.each(stopCauses)("maps stop cause %s", (cause) => {
    expect(terminalWordForStop(cause)).toBe(cause ?? "author_stop");
  });

  it.each([
    [
      "timeout",
      new IpcInvokeError("test", {
        code: "IPC_TIMEOUT",
        message: "IPC timeout after 10ms: test",
        retryable: false,
        outcome: "unknown",
      }),
    ],
    [
      "context_window_exceeded",
      {
        usage: {
          systemTokens: 8,
          conversationTokens: 5,
          toolTokens: 0,
          envelopeTokens: 0,
          safetyMarginTokens: 0,
          inputTokens: 13,
          outputReservedTokens: 2,
          reservedTotalTokens: 15,
          remainingTokens: -3,
        },
      },
    ],
    ["provider_error", new Error("network connection refused")],
    ["provider_error", undefined],
  ])("maps failure to %s (%#)", (word, error) => {
    expect(failureWord(error)).toBe(word);
  });
});
