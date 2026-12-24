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
  aborted: ["abandoned", "abandoned"],
} satisfies Record<AgentStoppedReason, [unknown, unknown]>;

describe("AgentRun terminal words", () => {
  it.each(Object.entries(stopWords))(
    "ループの %s を出力打切りの有無に応じた語に写す",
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
  it.each(stopCauses)("停止理由 %s を通知の語に写す", (cause) => {
    expect(terminalWordForStop(cause)).toBe(cause ?? "abandoned");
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
    ["context_window_exceeded", new Error("AI_CONTEXT_WINDOW_EXCEEDED")],
    ["provider_error", new Error("network connection refused")],
    ["provider_error", undefined],
  ])("maps failure to %s (%#)", (word, error) => {
    expect(failureWord(error)).toBe(word);
  });
});
