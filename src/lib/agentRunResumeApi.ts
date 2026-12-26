import { AGENT_RUN_NOTIFY_ENABLED } from "@/application/chat/agentRunNotifyAvailability";
import {
  AGENT_RUN_RESUME_COMMANDS,
  type AgentRunResumeCommand,
  type AgentRunResumeRequests,
  isAgentRunResumeResponse,
  type AgentRunResumeResponses,
} from "@/../electron/shared/agentRunResumeWire";

const { interruptedStatus, interruptedContent, closeAfterPreserve, resume } =
  AGENT_RUN_RESUME_COMMANDS;

type ResumeResult<C extends AgentRunResumeCommand> =
  | Exclude<AgentRunResumeResponses[C]["status"], "found" | "claimed">
  | Extract<
      AgentRunResumeResponses[C],
      { status: "found" | "claimed" } | { reason: unknown }
    >
  | "not_recording"
  | "error";

async function invokeResumeCommand<C extends AgentRunResumeCommand>(
  command: C,
  request: AgentRunResumeRequests[C],
): Promise<ResumeResult<C>> {
  if (AGENT_RUN_NOTIFY_ENABLED) {
    try {
      const { invoke } = await import("./tauri");
      const response = await invoke<unknown>(command, request);
      if (isAgentRunResumeResponse(command, response)) {
        return (
          response.status === "found" ||
          response.status === "claimed" ||
          "reason" in response ||
          ((response.status === "unavailable" ||
            response.status === "mastra_active") &&
            "runId" in response)
            ? response
            : response.status
        ) as ResumeResult<C>;
      }
    } catch {
      // 呼び手には通信の例外を状態として返す。
    }
    return "error";
  }
  return "not_recording";
}

export function invokeAgentRunInterruptedStatus(
  request: AgentRunResumeRequests[typeof interruptedStatus],
) {
  return invokeResumeCommand(interruptedStatus, request);
}

export function invokeAgentRunInterruptedContent(
  request: AgentRunResumeRequests[typeof interruptedContent],
) {
  return invokeResumeCommand(interruptedContent, request);
}

export function invokeAgentRunCloseAfterPreserve(
  request: AgentRunResumeRequests[typeof closeAfterPreserve],
) {
  return invokeResumeCommand(closeAfterPreserve, request);
}

export function invokeAgentRunResume(
  request: AgentRunResumeRequests[typeof resume],
) {
  return invokeResumeCommand(resume, request);
}
