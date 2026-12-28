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
  runs: Pick<AgentApprovalRuns, "begin" | "closedState" | "isUnsettled">;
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
    // answer と get は、読めない時に丸めず例外を返す（丸め方は受け口が持つ）。
    answer({ senderId, projectId, interactionId, decision }) {
      const wait = waits.get(interactionId);
      // 持ち主でない窓には、その ID が回答待ちでも無くても同じ unknown を返す。
      if (!wait || wait.senderId !== senderId) return "unknown";
      return wait.resolve({ senderId, projectId, interactionId, decision });
    },
    get(input) {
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
      if (state !== undefined) return { kind: "closed", interactionId, state };
      // 回答を受けてから結果が決まるまでは「無い」と答えない（画面がカードを消す）。
      if (runs.isUnsettled(query)) {
        throw new Error("AGENT_APPROVAL_RESULT_PENDING");
      }
      return { kind: "unavailable" };
    },
  };
}

export function createAgentApprovalChangedHandler({
  runs,
  waits,
  send,
}: {
  runs: Pick<AgentApprovalRuns, "closedState">;
  waits: Pick<
    ReturnType<typeof createAgentApprovalWaits>,
    "get" | "drop" | "sweep"
  >;
  send: (webContentsId: number, channel: string, payload: unknown) => boolean;
}): (change: AgentApprovalRunsChange) => void {
  return (change) => {
    try {
      const entry = waits.get(change.interactionId);
      const conversationId =
        entry?.senderId === change.senderId &&
        entry.projectId === change.projectId
          ? entry.conversationId
          : undefined;
      const payload = parseAgentApprovalChangedEvent({
        ...(conversationId !== undefined && { conversationId }),
        projectId: change.projectId,
        interactionId: change.interactionId,
      });
      if (payload) send(change.senderId, AGENT_APPROVAL_CHANGED_EVENT, payload);
    } catch {
      // 窓が失われても待ちの掃除は続ける。
    }
    try {
      if (
        runs.closedState(change) !== undefined &&
        // 同じ ID を別の窓が開き直すので、通知を受けた窓の登録だけを外す。
        waits.get(change.interactionId)?.senderId === change.senderId
      ) {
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
