import { AGENT_RUN_NOTIFY_ENABLED } from "@/application/chat/agentRunNotifyAvailability";
import {
  AGENT_RUN_NOTIFY_COMMAND,
  type AgentRunNotifyRequest,
  type AgentRunNotifyResponse,
} from "@/../electron/shared/agentRunLifecycleWire";

type Status = AgentRunNotifyResponse["status"];

const STATUSES: ReadonlySet<unknown> = new Set<Status>([
  "recorded",
  "not_recording",
  "unrecorded",
  "interrupted",
  "invalid",
  "refused",
]);

export function isAgentRunNotifyStatus(value: unknown): value is Status {
  return STATUSES.has(value);
}

export async function notifyAgentRun(
  request: AgentRunNotifyRequest,
): Promise<Status | "error"> {
  if (AGENT_RUN_NOTIFY_ENABLED) {
    try {
      const { invoke } = await import("./tauri");
      const response = await invoke<unknown>(AGENT_RUN_NOTIFY_COMMAND, request);
      if (
        response !== null &&
        typeof response === "object" &&
        !Array.isArray(response) &&
        "status" in response
      ) {
        const { status } = response;
        if (isAgentRunNotifyStatus(status)) return status;
      }
    } catch {
      // Keep transport failures out of the caller's generation and save paths.
    }
    return "error";
  }
  return "not_recording";
}
