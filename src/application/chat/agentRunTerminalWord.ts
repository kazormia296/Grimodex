import type { AgentStoppedReason } from "@/features/chat/agent/agentLoop";
import { contextWindowUsageFromError } from "@/features/ai-context/contextWindowUsage";
import type { ChatStopCause } from "@/lib/activeTurnStopRegistry";
import { IpcInvokeError } from "@/lib/tauri";
import type { AgentRunTurnHooks } from "./agentRunTurnHooks";

type FinalizingWord = Parameters<AgentRunTurnHooks["finalizing"]>[0];

// DR-A3-23 の limit_calls／limit_questions → completed の変換は共有の stop word 表が担う。
const loopWords = {
  completed: "completed",
  limit_calls: "limit_calls",
  limit_questions: "limit_questions",
  limit_tokens: "limit_tokens",
  aborted: undefined,
} satisfies Record<AgentStoppedReason, FinalizingWord | undefined>;

export function terminalWordForAgentLoop(
  {
    stoppedReason,
    outputTruncated,
  }: { stoppedReason: AgentStoppedReason; outputTruncated: boolean },
  savedStopCause?: ChatStopCause,
): FinalizingWord | undefined {
  const word = loopWords[stoppedReason];
  if (word === undefined) {
    return savedStopCause === "author_stop" ? "author_stop" : undefined;
  }
  // agentLoop は上限後の最終応答も打ち切りとして返す。停止した応答は対象外。
  return outputTruncated ? "output_truncated" : word;
}

export function terminalWordForStop(
  stopCause: ChatStopCause | undefined,
): ChatStopCause {
  return stopCause ?? "author_stop";
}

export function failureWord(error: unknown) {
  if (error instanceof IpcInvokeError && error.code === "IPC_TIMEOUT") {
    return "timeout";
  }
  if (contextWindowUsageFromError(error)) {
    return "context_window_exceeded";
  }
  return "provider_error";
}
