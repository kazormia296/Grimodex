import { useAgentRunInterruptionStore } from "@/application/chat/agentRunInterruptionStore";

export function useInterruptedRun(includeRecovery = false) {
  const selection = useAgentRunInterruptionStore((state) => state.selection);
  const resuming = useAgentRunInterruptionStore((state) =>
    selection ? state.resuming.get(selection.key) : undefined,
  );
  const status = useAgentRunInterruptionStore((state) =>
    selection ? state.byConversation.get(selection.key) : undefined,
  );
  if (resuming) return { ...resuming, isResuming: true };
  if (!selection || typeof status !== "object") return null;
  if (status.status === "unavailable" && "runId" in status)
    return { selection, run: status, isResuming: false };
  if (
    !("phase" in status) ||
    (!includeRecovery && status.phase === "waiting_for_recovery")
  )
    return null;
  return { selection, run: status, isResuming: false };
}
