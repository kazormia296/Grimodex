import { lazy, Suspense, useEffect, type ComponentType } from "react";
import {
  getAgentRunDiscardConfirmStore,
  type AgentRunDiscardConfirmRequest,
} from "@/application/chat/agentRunDiscardConfirm";

function DeclineOnLoadFailure({ answer }: AgentRunDiscardConfirmRequest) {
  useEffect(() => answer(false), [answer]);
  return null;
}

const ConfirmDialog = /* @__PURE__ */ lazy<
  ComponentType<AgentRunDiscardConfirmRequest>
>(() =>
  import("./AgentRunDiscardConfirmDialog").catch(() => ({
    default: DeclineOnLoadFailure,
  })),
);

export function AgentRunDiscardConfirmHost() {
  const useConfirmStore = getAgentRunDiscardConfirmStore();
  const request = useConfirmStore((state) => state.request);
  return request ? (
    <Suspense fallback={null}>
      <ConfirmDialog {...request} />
    </Suspense>
  ) : null;
}
