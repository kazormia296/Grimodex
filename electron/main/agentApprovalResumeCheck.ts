import { AGENT_APPROVAL_PROTECTED_TOOLS } from "./agentApprovalProtectedTools.js";
import type {
  AgentRunLedgerEntry,
  PendingApproval,
} from "./agentRunRecorderPort.js";
import { agentToolInputDigest, isRecord } from "./agentToolInputDigest.js";

export function checkAgentApprovalResume(
  interaction: PendingApproval,
  ledgerEntry: AgentRunLedgerEntry,
) {
  const unavailable = { kind: "unavailable" } as const;
  const { name, executionId, toolCallId, canonicalArgs } = ledgerEntry;
  if (
    !AGENT_APPROVAL_PROTECTED_TOOLS.has(name) ||
    name !== interaction.toolName ||
    !executionId ||
    executionId !== interaction.executionId ||
    !toolCallId ||
    toolCallId !== interaction.toolCallId ||
    (ledgerEntry.capabilityState !== "not_issued" &&
      ledgerEntry.capabilityState !== "awaiting_approval") ||
    ledgerEntry.executionState !== "pending" ||
    !isRecord(canonicalArgs)
  ) {
    return unavailable;
  }

  try {
    const prototype = Object.getPrototypeOf(canonicalArgs);
    if (prototype !== Object.prototype && prototype !== null)
      return unavailable;
    const digest = agentToolInputDigest(name, canonicalArgs);
    if (
      digest === null ||
      digest !== ledgerEntry.argsDigest ||
      digest !== interaction.argsDigest
    ) {
      return unavailable;
    }
  } catch {
    return unavailable;
  }

  return {
    kind: "available",
    executionId,
    toolCallId,
    toolName: name,
    modelInput: canonicalArgs,
    chatMessageId: ledgerEntry.chatMessageId,
    interactionId: interaction.interactionId,
    interactionVersion: interaction.version,
    savedBasis: interaction.targetBasis,
  } as const;
}
