import {
  AGENT_RUN_CAPABILITY_STATES,
  AGENT_RUN_EXECUTION_STATES,
  type AgentRunInteractionStatus,
  type ApprovalResolution,
} from "../shared/agentRunTypes.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";

export type ApprovalLedgerInput = Pick<
  AgentRunLedgerEntry,
  "toolCallId" | "capabilityState" | "executionState"
> & {
  readonly kind: "write" | "ask_user" | "ui_state" | "read";
  readonly interactionState:
    | "none"
    | Exclude<AgentRunInteractionStatus, "resolved">
    | ApprovalResolution;
  readonly savedResult: "none" | "success" | "error";
  readonly isProposal: boolean;
};

export type ApprovalLedgerAction =
  | "execute"
  | "reuse_result"
  | "fixed_unexecuted"
  | "reissue_card"
  | "fixed_executed"
  | "fixed_failed"
  | "fixed_rejected"
  | "fixed_superseded"
  | "fixed_expired"
  | "stop_and_show";

function reconcileEntry({
  kind,
  interactionState,
  capabilityState,
  executionState,
  savedResult,
  isProposal,
}: ApprovalLedgerInput): ApprovalLedgerAction {
  if (
    !AGENT_RUN_CAPABILITY_STATES.includes(capabilityState) ||
    !AGENT_RUN_EXECUTION_STATES.includes(executionState) ||
    (savedResult !== "none" &&
      savedResult !== "success" &&
      savedResult !== "error") ||
    typeof isProposal !== "boolean"
  ) {
    return "stop_and_show";
  }

  const normalAction = savedResult === "none" ? "execute" : "reuse_result";
  if (kind !== "write") {
    return (kind === "ask_user" || kind === "ui_state" || kind === "read") &&
      interactionState === "none" &&
      executionState === "pending"
      ? normalAction
      : "stop_and_show";
  }

  switch (interactionState) {
    case "none":
      if (capabilityState === "consumed" && executionState === "committed") {
        if (savedResult === "success") return "reuse_result";
        return isProposal ? "stop_and_show" : "fixed_executed";
      }
      if (savedResult === "success") break;
      if (executionState === "pending") {
        if (capabilityState === "awaiting_approval") return "fixed_unexecuted";
        if (capabilityState === "not_issued" || capabilityState === "issued") {
          return savedResult === "error" ? "reuse_result" : "fixed_unexecuted";
        }
      }
      if (
        executionState === "failed" &&
        savedResult === "error" &&
        (capabilityState === "issued" || capabilityState === "consumed")
      ) {
        return "reuse_result";
      }
      break;
    case "pending":
      if (
        executionState === "pending" &&
        (capabilityState === "not_issued" ||
          capabilityState === "awaiting_approval")
      ) {
        return "reissue_card";
      }
      break;
    case "approved":
      if (executionState === "committed") return "fixed_executed";
      if (savedResult === "success") return "stop_and_show";
      if (executionState === "failed") return "fixed_failed";
      // DR-A3R-6: commit 証跡は claim の前に読めない。
      if (capabilityState === "consumed") return "stop_and_show";
      return "fixed_unexecuted";
    case "rejected":
    case "superseded":
      if (
        executionState === "pending" ||
        (executionState === "failed" &&
          savedResult !== "success" &&
          (capabilityState === "not_issued" ||
            capabilityState === "awaiting_approval"))
      ) {
        return `fixed_${interactionState}`;
      }
      break;
    case "expired":
      if (executionState === "pending") return "fixed_expired";
      break;
  }

  return "stop_and_show";
}

export function reconcileApprovalLedger(
  entries: readonly ApprovalLedgerInput[],
): { readonly toolCallId: string; readonly action: ApprovalLedgerAction }[] {
  const duplicateIds =
    new Set(entries.map(({ toolCallId }) => toolCallId)).size !==
    entries.length;
  return entries.map((entry) => ({
    toolCallId: entry.toolCallId,
    action: duplicateIds ? "stop_and_show" : reconcileEntry(entry),
  }));
}
