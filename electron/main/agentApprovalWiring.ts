import {
  AGENT_APPROVAL_CHANGED_EVENT,
  parseAgentApprovalChangedEvent,
} from "../shared/agentApprovalChannel.js";
import type { AgentApprovalIpcWiring } from "./agentApprovalIpc.js";
import type {
  AgentApprovalRunsChange,
  createAgentApprovalRuns,
} from "./agentApprovalRuns.js";
import type { createAgentApprovalWaits } from "./agentApprovalWaits.js";

type AgentApprovalRuns = ReturnType<typeof createAgentApprovalRuns>;

export function createAgentApprovalIpcWiring({
  runs,
  waits,
  legacyApprovalEnabled = false,
}: {
  runs: Pick<AgentApprovalRuns, "begin" | "closedState">;
  waits: Pick<
    ReturnType<typeof createAgentApprovalWaits>,
    "get" | "findByCall"
  >;
  legacyApprovalEnabled?: boolean;
}): AgentApprovalIpcWiring & { readonly legacyApprovalEnabled: boolean } {
  return {
    legacyApprovalEnabled,
    begin({ senderId, executionId, toolCallId }) {
      return runs.begin({ senderId, executionId, toolCallId });
    },
    answer({ senderId, projectId, interactionId, decision }) {
      try {
        return (
          waits
            .get(interactionId)
            ?.resolve({ senderId, projectId, interactionId, decision }) ??
          "unknown"
        );
      } catch {
        return "unknown";
      }
    },
    get(input) {
      try {
        if (!("interactionId" in input)) {
          const { senderId, projectId, executionId, toolCallId } = input;
          const query = { senderId, projectId, executionId, toolCallId };
          // 呼び出しで引けるのは回答待ちだけ（閉じた状態は ID で引く）。
          return (
            waits.findByCall(query)?.getAwaiting(query) ?? {
              kind: "unavailable",
            }
          );
        }
        const { senderId, projectId, interactionId } = input;
        const query = { senderId, projectId, interactionId };
        const awaiting = waits.get(interactionId)?.getAwaiting(query);
        if (awaiting?.kind === "awaiting") return awaiting;
        const state = runs.closedState(query);
        return state === undefined
          ? { kind: "unavailable" }
          : { kind: "closed", interactionId, state };
      } catch {
        return { kind: "unavailable" };
      }
    },
  };
}

export function createAgentApprovalChangedHandler({
  runs,
  waits,
  send,
}: {
  runs: Pick<AgentApprovalRuns, "closedState">;
  waits: Pick<ReturnType<typeof createAgentApprovalWaits>, "drop" | "sweep">;
  send: (webContentsId: number, channel: string, payload: unknown) => boolean;
}): (change: AgentApprovalRunsChange) => void {
  return (change) => {
    try {
      const payload = parseAgentApprovalChangedEvent({
        projectId: change.projectId,
        interactionId: change.interactionId,
      });
      if (payload) send(change.senderId, AGENT_APPROVAL_CHANGED_EVENT, payload);
    } catch {
      // 窓が失われても待ちの掃除は続ける。
    }
    try {
      if (runs.closedState(change) !== undefined) {
        waits.drop(change.interactionId);
      }
    } catch {
      // 閉じた状態を処理できなくても期限切れは掃く。
    }
    try {
      waits.sweep();
    } catch {
      // 掃除の失敗を承認の決着に伝えない。
    }
  };
}
