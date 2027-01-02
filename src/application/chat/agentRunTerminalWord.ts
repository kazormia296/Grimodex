import type { AgentStoppedReason } from "@/features/chat/agent/agentLoop";
import type { TurnControl } from "@/features/chat/turn/turnCoordinator";
import { contextWindowUsageFromError } from "@/features/ai-context/contextWindowUsage";
import type { ChatStopCause } from "@/lib/activeTurnStopRegistry";
import { IpcInvokeError } from "@/lib/tauri";
import {
  AGENT_RUN_STOP_WORD_TABLE,
  type AgentRunStopWord,
} from "@/../electron/shared/agentRunStopReason";
import type { AgentRunTurnHooks } from "./agentRunTurnHooks";

type FinalizingWord = Parameters<AgentRunTurnHooks["finalizing"]>[0];

// DR-A3-23 の limit_calls／limit_questions → completed の変換は共有の stop word 表が担う。
const loopWords = {
  completed: "completed",
  limit_calls: "limit_calls",
  limit_questions: "limit_questions",
  limit_tokens: "limit_tokens",
} satisfies Record<Exclude<AgentStoppedReason, "aborted">, FinalizingWord>;

export function terminalWordForAgentLoop(
  {
    stoppedReason,
    outputTruncated,
  }: { stoppedReason: AgentStoppedReason; outputTruncated: boolean },
  control?: Pick<TurnControl, "aborted" | "stopCause">,
): AgentRunStopWord {
  if (control?.aborted || stoppedReason === "aborted") {
    return terminalWordForStop(control?.stopCause);
  }
  // agentLoop は上限後の最終応答も打ち切りとして返す。停止した応答は対象外。
  return outputTruncated ? "output_truncated" : loopWords[stoppedReason];
}

/**
 * 最後まで普通に答え終わった回か（上限で止めた後の普通の答えも含む）。
 * 出力が途中で切れた回と、停止した回は含まない。
 */
export function isNormalEndWord(word: AgentRunStopWord): boolean {
  return (
    word === "completed" ||
    word === "limit_calls" ||
    word === "limit_tokens" ||
    word === "limit_questions"
  );
}

export function terminalWordForStop(stopCause: ChatStopCause | undefined) {
  return stopCause ?? "abandoned";
}

export function isFinalizingWord(
  word: AgentRunStopWord,
): word is FinalizingWord {
  return AGENT_RUN_STOP_WORD_TABLE[word].savesRows;
}

export class AgentRunCancelledBeforeTransport extends Error {
  constructor() {
    super("CHAT_TURN_CANCELLED_BEFORE_TRANSPORT");
  }
}

export function failureWord(error: unknown) {
  if (error instanceof AgentRunCancelledBeforeTransport) return "abandoned";
  if (error instanceof IpcInvokeError && error.code === "IPC_TIMEOUT") {
    return "timeout";
  }
  if (
    contextWindowUsageFromError(error) ||
    (error instanceof Error && error.message === "AI_CONTEXT_WINDOW_EXCEEDED")
  ) {
    return "context_window_exceeded";
  }
  return "provider_error";
}
