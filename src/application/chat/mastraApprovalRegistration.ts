import {
  forgetAgentApproval,
  getAgentApproval,
  onAgentApprovalChanged,
} from "@/lib/agentApprovalApi";
import {
  clearPendingAgentApproval,
  setPendingAgentApproval,
} from "./agentApprovalRegistry";

// パネルを閉じても回は続く。通知は窓ごとに一度だけ購読する。
let unsubscribe: (() => void) | undefined;
export function listenForMastraApprovals() {
  if (unsubscribe) return unsubscribe;
  const latest = new Map<string, { conversationId: string }>();
  const stop = onAgentApprovalChanged(
    async ({ projectId, interactionId, conversationId }) => {
      const chat = conversationId ?? latest.get(interactionId)?.conversationId;
      if (!chat) return;
      const receipt = { conversationId: chat };
      latest.set(interactionId, receipt);
      const result = await getAgentApproval({ projectId, interactionId }).catch(
        () => null,
      );
      if (latest.get(interactionId) !== receipt) return;
      if (
        result?.kind === "awaiting" &&
        result.interactionId === interactionId
      ) {
        setPendingAgentApproval({
          projectId,
          interactionId,
          conversationId: chat,
        });
      } else {
        latest.delete(interactionId);
        forgetAgentApproval(interactionId);
        clearPendingAgentApproval(chat, interactionId);
      }
    },
  );
  unsubscribe = () => {
    stop();
    for (const [id, receipt] of latest) {
      forgetAgentApproval(id);
      clearPendingAgentApproval(receipt.conversationId, id);
    }
    latest.clear();
    unsubscribe = undefined;
  };
  return unsubscribe;
}
