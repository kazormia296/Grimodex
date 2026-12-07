import type {
  AgentRunCheckpointBatch,
  AgentRunCheckpointV1,
} from "./agentRunCheckpoint.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";

export type AgentRunAdoptLedger = readonly Pick<
  AgentRunLedgerEntry,
  "executionId" | "toolCallId" | "name"
>[];

export function buildAgentRunAdoptBatch(
  checkpoint: Pick<AgentRunCheckpointV1, "conversation">,
  ledger: AgentRunAdoptLedger,
): AgentRunCheckpointBatch {
  const names = new Map<string, string | undefined>();
  for (const { executionId, toolCallId, name } of ledger) {
    const key = JSON.stringify([executionId, toolCallId]);
    names.set(key, names.has(key) || !name ? undefined : name);
  }

  const { conversation } = checkpoint;
  const latest = conversation.at(-1);
  const tools: AgentRunCheckpointBatch["tools"] = new Map();
  let toolUseCount = 0;
  let userQuestionCalls = 0;
  for (const response of conversation) {
    for (const toolCallId of response.toolUseIds) {
      const name = names.get(
        JSON.stringify([response.executionId, toolCallId]),
      );
      toolUseCount += 1;
      if (name === "ask_user") userQuestionCalls += 1;
      if (response === latest)
        tools.set(toolCallId, name ? { name } : undefined);
    }
  }
  return {
    tools,
    totalCalls: toolUseCount - userQuestionCalls,
    userQuestionCalls,
  };
}
