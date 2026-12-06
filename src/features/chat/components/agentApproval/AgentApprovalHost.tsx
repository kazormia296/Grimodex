import { useSyncExternalStore } from "react";
import {
  getPendingAgentApproval,
  subscribePendingAgentApproval,
} from "@/application/chat/agentApprovalRegistry";
import {
  answerAgentApproval,
  getAgentApproval,
  onAgentApprovalChanged,
} from "@/lib/agentApprovalApi";
import AgentApprovalCard from "./AgentApprovalCard";
import type { AgentApprovalCardApi } from "./useAgentApprovalCard";

// カードに渡す口。呼び手は同じ object を渡し続ける（変えるとカードが読み直す）。
const AGENT_APPROVAL_CARD_API: AgentApprovalCardApi = {
  get: getAgentApproval,
  answer: answerAgentApproval,
  onChanged: onAgentApprovalChanged,
};

export interface AgentApprovalHostProps {
  conversationId: string;
  projectId: string;
}

/**
 * 承認待ちのカードを会話の枠の下に出す。待ちの持ち主は承認の関門で、ここは
 * 登録簿を読むだけ。パネルを閉じても関門は動き、開き直せば出し直せる。
 * 別の会話・別の作品の待ちは出さず、関門が待ちを終えて登録簿が空になれば外れる。
 */
export default function AgentApprovalHost({
  conversationId,
  projectId,
}: AgentApprovalHostProps) {
  const pending = useSyncExternalStore(subscribePendingAgentApproval, () =>
    getPendingAgentApproval(conversationId),
  );
  if (!pending || pending.projectId !== projectId) return null;
  return (
    <AgentApprovalCard
      projectId={pending.projectId}
      interactionId={pending.interactionId}
      api={AGENT_APPROVAL_CARD_API}
    />
  );
}
