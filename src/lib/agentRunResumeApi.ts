import { AGENT_RUN_NOTIFY_ENABLED } from "@/application/chat/agentRunNotifyAvailability";
import {
  AGENT_RUN_RESUME_COMMANDS,
  type AgentRunResumeCommand,
  type AgentRunResumeRequests,
  type AgentRunResumeShellResponse,
} from "@/../electron/shared/agentRunResumeWire";

const { interruptedStatus, interruptedContent, closeAfterPreserve, resume } =
  AGENT_RUN_RESUME_COMMANDS;

async function invokeResumeShell<C extends AgentRunResumeCommand>(
  command: C,
  request: AgentRunResumeRequests[C],
): Promise<AgentRunResumeShellResponse["status"] | "error"> {
  if (AGENT_RUN_NOTIFY_ENABLED) {
    try {
      const { invoke } = await import("./tauri");
      const response = await invoke<unknown>(command, request);
      if (
        response !== null &&
        typeof response === "object" &&
        !Array.isArray(response) &&
        "status" in response
      ) {
        const { status } = response;
        if (
          status === "not_recording" ||
          status === "invalid" ||
          status === "refused"
        ) {
          return status;
        }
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
  return invokeResumeShell(interruptedStatus, request);
}

export function invokeAgentRunInterruptedContent(
  request: AgentRunResumeRequests[typeof interruptedContent],
) {
  return invokeResumeShell(interruptedContent, request);
}

export function invokeAgentRunCloseAfterPreserve(
  request: AgentRunResumeRequests[typeof closeAfterPreserve],
) {
  return invokeResumeShell(closeAfterPreserve, request);
}

export function invokeAgentRunResume(
  request: AgentRunResumeRequests[typeof resume],
) {
  return invokeResumeShell(resume, request);
}
