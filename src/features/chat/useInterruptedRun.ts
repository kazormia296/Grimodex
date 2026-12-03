import { useAgentRunInterruptionStore } from "@/application/chat/agentRunInterruptionStore";

export function useInterruptedRun() {
  const selection = useAgentRunInterruptionStore((state) => state.selection);
  const status = useAgentRunInterruptionStore((state) =>
    selection ? state.byConversation.get(selection.key) : undefined,
  );
  if (
    !selection ||
    typeof status !== "object" ||
    status.phase === "waiting_for_recovery"
  )
    return null;
  return { selection, run: status };
}
