import { MAIN_READ_CALLER_TIMEOUT_MS } from "../shared/ipcCallerTimeouts.js";
import { runNativeRead, type MainReadHooks } from "./mastraRead/nativeCall.js";

type DeleteTarget = { projectId: string; eventId: string };

export interface AgentApprovalEventDeleteCheckBackend {
  readonly agentEventDeleteCheckMain?: (payload: DeleteTarget) => unknown;
}

export type AgentEventDeleteGate = (
  input: DeleteTarget,
) => Promise<"deletable" | "refused">;

export function createAgentEventDeleteGate({
  backend,
  hooks,
}: {
  backend: AgentApprovalEventDeleteCheckBackend;
  hooks?: MainReadHooks;
}): AgentEventDeleteGate {
  return async ({ projectId, eventId }) => {
    const check = backend.agentEventDeleteCheckMain;
    if (typeof check !== "function") return "refused";
    const live: { failure?: { error: unknown } } = {};
    const guarded: MainReadHooks = {
      assertLive() {
        try {
          hooks?.assertLive?.();
        } catch (error) {
          live.failure = { error };
          throw error;
        }
      },
      trackInFlight: hooks?.trackInFlight,
    };
    try {
      const value = await runNativeRead(
        () => Promise.resolve(check.call(backend, { projectId, eventId })),
        {
          command: "agent_event_delete_check_main",
          timeoutMs: MAIN_READ_CALLER_TIMEOUT_MS.db_execute,
          hooks: guarded,
        },
      );
      return value === "deletable" ? "deletable" : "refused";
    } catch {
      if (live.failure) throw live.failure.error;
      return "refused";
    }
  };
}
