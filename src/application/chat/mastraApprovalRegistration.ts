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
  type Receipt = {
    conversationId: string;
    timer?: ReturnType<typeof setTimeout>;
  };
  const latest = new Map<string, Receipt>();
  const stop = onAgentApprovalChanged(
    ({ projectId, interactionId, conversationId }) => {
      const previous = latest.get(interactionId);
      const chat = conversationId ?? previous?.conversationId;
      if (!chat) return;
      clearTimeout(previous?.timer);
      const receipt: Receipt = { conversationId: chat };
      latest.set(interactionId, receipt);
      const read = async () => {
        const result = await getAgentApproval({
          projectId,
          interactionId,
        }).catch(() => null);
        if (latest.get(interactionId) !== receipt) return;
        if (!result) {
          // 通信失敗は決着ではない。従来の関門と同じ間隔で読み直す。
          receipt.timer = setTimeout(read, 3_000);
        } else if (
          result.kind === "awaiting" &&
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
      };
      void read();
    },
  );
  unsubscribe = () => {
    stop();
    for (const [id, receipt] of latest) {
      clearTimeout(receipt.timer);
      forgetAgentApproval(id);
      clearPendingAgentApproval(receipt.conversationId, id);
    }
    latest.clear();
    unsubscribe = undefined;
  };
  return unsubscribe;
}
