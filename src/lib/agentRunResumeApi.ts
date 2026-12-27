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
  | (C extends typeof interruptedStatus ? UnavailableRun : never)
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
          ((response.status === "mastra_active" ||
            response.status === "unavailable") &&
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

type UnavailableRun = {
  status: "unavailable";
  runId: string;
  version: number;
  canDiscardUnreadable?: true;
  phase?: never;
};

export function canDiscardUnreadableRun(
  status: unknown,
): status is UnavailableRun & { canDiscardUnreadable: true } {
  return (
    typeof status === "object" &&
    status !== null &&
    "status" in status &&
    status.status === "unavailable" &&
    "canDiscardUnreadable" in status &&
    status.canDiscardUnreadable === true &&
    "runId" in status &&
    typeof status.runId === "string" &&
    "version" in status &&
    typeof status.version === "number" &&
    Number.isSafeInteger(status.version) &&
    status.version >= 0
  );
}

export async function invokeAgentRunInterruptedStatus(
  request: AgentRunResumeRequests[typeof interruptedStatus],
): Promise<ResumeResult<typeof interruptedStatus>> {
  const result = await invokeResumeCommand(interruptedStatus, request);
  // 読取失敗時の参照と、main が破棄を認めた参照を区別する。
  if (
    typeof result === "object" &&
    result.status === "found" &&
    result.canDiscardUnreadable
  )
    return {
      status: "unavailable",
      canDiscardUnreadable: true,
      runId: result.runId,
      version: result.version,
    };
  return result;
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
