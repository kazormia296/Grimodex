import {
  isAgentRunReadRecord,
  isAgentRunReadVersion,
  isAgentRunReadWord,
} from "../shared/agentRunResumeWire.js";
import {
  AGENT_RUN_INTERACTION_STATUSES,
  APPROVAL_RESOLUTIONS,
} from "../shared/agentRunTypes.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import type { ApprovalLedgerInput } from "./agentRunReconcileApproval.js";

type InteractionState = ApprovalLedgerInput["interactionState"];

const INVALID = "AGENT_RUN_INTERACTIONS_INVALID";

export async function readAgentRunInteractionStates(
  backend: Pick<NapiBackendLike, "agentRunReadInteractions">,
  {
    projectId,
    chatSessionId,
    runId,
  }: {
    projectId: string;
    chatSessionId: string;
    runId: string;
  },
): Promise<(toolCallId: string) => InteractionState> {
  const raw = await backend.agentRunReadInteractions?.({
    projectId,
    chatSessionId,
    runId,
  });
  const rows: unknown = typeof raw === "string" ? JSON.parse(raw) : null;
  if (!Array.isArray(rows)) throw new Error(INVALID);

  const states = new Map<string, InteractionState>();
  for (const row of rows) {
    if (!isAgentRunReadRecord(row) || Object.keys(row).length !== 6) {
      throw new Error(INVALID);
    }
    const { interactionId, toolCallId, kind, status, resolution, version } =
      row;
    if (
      typeof interactionId !== "string" ||
      !interactionId ||
      typeof toolCallId !== "string" ||
      !toolCallId ||
      typeof kind !== "string" ||
      !kind ||
      !isAgentRunReadWord(AGENT_RUN_INTERACTION_STATUSES, status) ||
      !isAgentRunReadVersion(version)
    ) {
      throw new Error(INVALID);
    }

    let state: InteractionState = "cancelled";
    if (kind === "approval" && status === "resolved") {
      if (!isAgentRunReadWord(APPROVAL_RESOLUTIONS, resolution)) {
        throw new Error(INVALID);
      }
      state = resolution;
    } else {
      if (resolution !== null) throw new Error(INVALID);
      if (kind === "approval" && status !== "resolved") state = status;
    }
    states.set(toolCallId, states.has(toolCallId) ? "cancelled" : state);
  }

  return (toolCallId) => states.get(toolCallId) ?? "none";
}
