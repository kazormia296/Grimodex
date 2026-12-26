import { useAgentRunInterruptionStore } from "@/application/chat/agentRunInterruptionStore";

export function isDiscardableUnreadableRun(
  status: unknown,
): status is { status: "unavailable"; runId: string; version: number } {
  return (
    typeof status === "object" &&
    status !== null &&
    "status" in status &&
    status.status === "unavailable" &&
    "runId" in status &&
    typeof status.runId === "string" &&
    "version" in status &&
    typeof status.version === "number" &&
    Number.isSafeInteger(status.version)
  );
}

export function useInterruptedRun() {
  const selection = useAgentRunInterruptionStore((state) => state.selection);
  const resuming = useAgentRunInterruptionStore((state) =>
    selection ? state.resuming.get(selection.key) : undefined,
  );
  const status = useAgentRunInterruptionStore((state) =>
    selection ? state.byConversation.get(selection.key) : undefined,
  );
  if (resuming) return { ...resuming, isResuming: true };
  if (!selection || typeof status !== "object") return null;
  if (isDiscardableUnreadableRun(status))
    return { selection, run: status, isResuming: false };
  if (!("phase" in status) || status.phase === "waiting_for_recovery")
    return null;
  return { selection, run: status, isResuming: false };
}
