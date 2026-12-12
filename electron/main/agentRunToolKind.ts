import { agentRunToolRecord } from "../shared/agentRunToolExposure.js";
import type { ApprovalLedgerInput } from "./agentRunReconcileApproval.js";

export function agentRunToolKind(
  name: string,
): ApprovalLedgerInput["kind"] | undefined {
  return agentRunToolRecord(name)?.kind;
}
