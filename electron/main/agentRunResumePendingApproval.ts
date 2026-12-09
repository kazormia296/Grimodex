import { isAgentRunReadRecord as isRecord } from "../shared/agentRunResumeWire.js";
import type { AnalysisReadBasisEntryV1 } from "../shared/agentRunTypes.js";
import { checkAgentApprovalResume } from "./agentApprovalResumeCheck.js";
import { unavailable, type Reader } from "./agentRunInterrupted.js";
import type {
  PendingApproval,
  ResumeApproval,
} from "./agentRunRecorderPort.js";
import type { BatchResumeCandidate } from "./agentRunResumeBatchCandidate.js";

function isBasisEntry(value: unknown): value is AnalysisReadBasisEntryV1 {
  return (
    isRecord(value) &&
    typeof value.sourceKind === "string" &&
    typeof value.sourceId === "string" &&
    (typeof value.version === "string"
      ? value.contentHash === undefined
      : value.version === undefined && typeof value.contentHash === "string")
  );
}

export async function readResumeApproval(
  reader: Reader,
  runId: string,
  candidate: BatchResumeCandidate,
): Promise<ResumeApproval> {
  // claim は Run の列の中にいるので、同じ列に積む承認 port は使わない。
  const raw = await reader.native("agentRunGetPendingApproval", { runId });
  if (!isRecord(raw)) return unavailable();
  const {
    interactionId,
    interactionVersion,
    executionId,
    toolCallId,
    toolName,
    argsDigest,
    targetBasis,
  } = raw;
  if (
    typeof interactionId !== "string" ||
    interactionId !== candidate.pending[0] ||
    typeof interactionVersion !== "number" ||
    interactionVersion !== candidate.pending[1] ||
    typeof executionId !== "string" ||
    executionId !== candidate.batch.turns.at(-1)?.executionId ||
    typeof toolCallId !== "string" ||
    toolCallId !== candidate.reissueCardToolCallId ||
    typeof toolName !== "string" ||
    typeof argsDigest !== "string" ||
    (targetBasis !== null &&
      (!Array.isArray(targetBasis) || !targetBasis.every(isBasisEntry)))
  )
    return unavailable();

  const ledgerEntry = candidate.ledger.find(
    (row) => row.executionId === executionId && row.toolCallId === toolCallId,
  );
  const interaction: PendingApproval = {
    interactionId,
    version: interactionVersion,
    executionId,
    toolCallId,
    toolName,
    argsDigest,
    targetBasis,
  };
  if (
    !ledgerEntry ||
    checkAgentApprovalResume(interaction, ledgerEntry).kind !== "available"
  )
    return unavailable();
  return { interaction, ledgerEntry };
}
