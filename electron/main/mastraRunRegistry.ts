import type { createAgentRunRecorder } from "./agentRunRecorder.js";
import type { AgentRunState } from "./agentRunRecorderPort.js";
import type { MainAgentAmbiguousCause } from "./mastra/agentAuditSink.js";

export const MASTRA_WRITE_REFUSED =
  "書換えができない（この回は記録できないため）";
export const MASTRA_WRITE_REFUSED_SUMMARY =
  "この返事の記録を作れないため、作品への書き込みを行いませんでした。";
export const MASTRA_REGISTERED_TURN_FAILED =
  "MASTRA_AGENT_TURN_FAILED: the turn failed after registration";

interface RunKey {
  senderId: number;
  operationId: string;
}

type Closing = Promise<AgentRunState | undefined>;
const closedStatuses = new Set<AgentRunState["status"]>([
  "interrupted",
  "completed",
  "failed",
  "cancelled",
  "discarded",
]);
// The legacy route checks the operation, independently of the turn's attachment.
const registered = new Map<string, Closing | null>();
const operationKey = ({ senderId, operationId }: RunKey) =>
  JSON.stringify([senderId, operationId]);

export function registerMastraRun(key: RunKey): void {
  const id = operationKey(key);
  if (!registered.has(id)) registered.set(id, null);
}

export function isMastraRunRegistered(key: RunKey): boolean {
  return registered.has(operationKey(key));
}

export function closeRegistered(
  key: RunKey,
  interrupt: () => Closing,
): Closing {
  const id = operationKey(key);
  const current = registered.get(id);
  if (current === undefined) return Promise.resolve(undefined);
  if (current) return current;
  const closing = Promise.resolve()
    .then(interrupt)
    .then(
      (state) => {
        if (state && closedStatuses.has(state.status)) registered.delete(id);
        else registered.set(id, null);
        return state;
      },
      (error: unknown) => {
        if (
          error instanceof Error &&
          error.message.includes("AGENT_RUN_TERMINAL")
        )
          registered.delete(id);
        else registered.set(id, null);
        throw error;
      },
    );
  registered.set(id, closing);
  return closing;
}

/** The caller may already have received the abort while start was pending. */
export async function interruptAfterMastraStart(
  key: RunKey & { projectId: string },
  cause: MainAgentAmbiguousCause,
  quitting: boolean,
  recorder: Pick<ReturnType<typeof createAgentRunRecorder>, "interrupt">,
  log: (level: "warn", message: string) => void,
): Promise<void> {
  const reasons = {
    "workspace-switch": "workspace_switched",
    "sender-gone": quitting ? "app_shutdown" : "renderer_lost",
    restricted: "profile_switched",
    quit: "app_shutdown",
  } as const;
  try {
    if (cause === "unknown") throw new Error("MASTRA_RUN_UNKNOWN_ABORT");
    await closeRegistered(key, () => recorder.interrupt(key, reasons[cause]));
  } catch (error) {
    log("warn", "MASTRA_RUN_INTERRUPT_FAILED");
    throw error;
  }
}
