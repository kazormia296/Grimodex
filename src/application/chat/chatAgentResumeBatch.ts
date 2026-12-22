import type { AgentRunResumeBatch } from "@/../electron/shared/agentRunResumeWire";
import {
  AGENT_RUN_STOP_WORD_TABLE,
  type AgentRunStopWord,
} from "@/../electron/shared/agentRunStopReason";
import { DEFAULT_MAX_USER_QUESTIONS } from "@/features/chat/agent/agentLoopDefaults";
import { rebuildAgentLoopResume } from "@/features/chat/agent/agentLoopResume";
import type { ToolCallRecord } from "@/features/chat/agent/agentTypes";
import {
  recordMessageResumeMark,
  type ChatWriteScope,
} from "@/features/chat/chatTypedWrites";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { parseMetadataRecord } from "./chatMessageMetadata";

export function isResuming(metadata: Record<string, unknown>): boolean {
  return metadata.resuming === true || metadata.resuming === 1;
}

export function isPartialAssistant(
  metadata: string | null | undefined,
): boolean {
  const record = parseMetadataRecord(metadata);
  return record.stop_reason === "approval_timeout" || isResuming(record);
}

export function previousAssistantText(
  storedText: string | undefined,
  batch: AgentRunResumeBatch,
): string {
  return (
    storedText ||
    batch.turns
      .map(({ text }) => text)
      .filter(Boolean)
      .join("\n\n")
  );
}

export function prepareBatchResume(
  batch: AgentRunResumeBatch,
  currentLimits: { tokenBudget: number; maxToolCalls: number },
  {
    callLimitMessage,
    tokenBudgetMessage,
    userQuestionLimitMessage,
  }: Pick<
    Parameters<typeof rebuildAgentLoopResume>[0],
    "callLimitMessage" | "tokenBudgetMessage" | "userQuestionLimitMessage"
  >,
  toolCallRecords?: readonly ToolCallRecord[],
) {
  const { research, uiOperations, ir } = batch.counters;
  return {
    ...rebuildAgentLoopResume({
      ...batch,
      currentLimits: {
        ...currentLimits,
        maxUserQuestions: DEFAULT_MAX_USER_QUESTIONS,
      },
      callLimitMessage,
      tokenBudgetMessage,
      userQuestionLimitMessage,
      toolCallRecords,
    }),
    parentAuditExecutionId: batch.turns.at(-1)?.executionId ?? null,
    research,
    uiOperations,
    ir,
  };
}

export async function beginPartialAssistantResume(
  scope: ChatWriteScope,
  messageId: string,
  rawMetadata: string | null | undefined,
): Promise<string | null | undefined> {
  const metadata = parseMetadataRecord(rawMetadata);
  if (metadata.stop_reason !== "approval_timeout" || isResuming(metadata))
    return rawMetadata;
  const { updated } = await recordMessageResumeMark(
    scope,
    messageId,
    "beginResume",
  );
  if (updated !== 1) throw new Error("Assistant resume mark was not updated");
  delete metadata.stop_reason;
  return JSON.stringify({ ...metadata, resuming: true });
}

export async function clearAssistantResuming(
  scope: ChatWriteScope,
  messageId: string,
) {
  try {
    const { updated } = await recordMessageResumeMark(
      scope,
      messageId,
      "clearResuming",
    );
    if (updated !== 1) throw new Error("Assistant resume mark was not cleared");
    return true;
  } catch (error) {
    debugLog.warn("ChatStore", "clear assistant resuming", errorDetail(error));
    return false;
  }
}

export function withResumeMarkCleanup(
  close: (word: AgentRunStopWord) => Promise<void>,
  cleanup: () => Promise<void>,
) {
  return async (word: AgentRunStopWord) => {
    await close(word);
    if (AGENT_RUN_STOP_WORD_TABLE[word].kind === "terminal") await cleanup();
  };
}
