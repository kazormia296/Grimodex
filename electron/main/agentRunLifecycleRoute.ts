import {
  AGENT_RUN_NOTIFY_COMMAND,
  parseAgentRunNotifyRequest,
  type AgentRunNotifyRequest,
  type AgentRunNotifyResponse,
} from "../shared/agentRunLifecycleWire.js";
import { resolveAgentRunStopWord } from "../shared/agentRunStopReason.js";
import type { WorkspaceRestoreLifecycleSnapshot } from "../shared/workspaceRestoreOutcome.js";
import type { createAgentRunRecorder } from "./agentRunRecorder.js";
import type { MastraAgentTurnInvokeContext } from "./mastraAgentTurnGate.js";
import type { ProfileEgressGate } from "./profileEgress.js";

const AGENT_RUN_NOTIFY_DEADLINE_MS = 5_000;

interface AgentRunNotificationLifecycle {
  readonly recorder: Pick<
    ReturnType<typeof createAgentRunRecorder>,
    | "start"
    | "beginFinalizing"
    | "finishFinalizing"
    | "finishWithoutMessages"
    | "interrupt"
  >;
  resolveStartBinding(input: {
    senderId: number;
    request: Extract<AgentRunNotifyRequest, { event: "start" }>;
  }): Promise<
    { providerId: string; modelId: string; endpointHash: string } | undefined
  >;
  workspaceMatches(expectedWorkspacePath: string): boolean;
  readonly deadlineMs?: number;
}

export interface AgentRunLifecycle extends AgentRunNotificationLifecycle {
  readonly recorder: AgentRunNotificationLifecycle["recorder"] &
    Pick<
      ReturnType<typeof createAgentRunRecorder>,
      "beginSwitch" | "recoverWorkspace"
    >;
  readonly switching?: {
    currentBindingToken(): string | null;
    readLifecycleSnapshot(): Promise<
      WorkspaceRestoreLifecycleSnapshot | undefined
    >;
    leaseDeadlineMs?: number;
    recovery?: { minActivityAgeSecs: number; deadlineMs: number };
  };
}

type CallerGate = Pick<
  ProfileEgressGate,
  "isIssuedCallerIdentity" | "assertInvoke"
>;
type Status = AgentRunNotifyResponse["status"];

function admitsCaller(
  { sender, win, callerIdentity }: MastraAgentTurnInvokeContext,
  gate: CallerGate | undefined,
): boolean {
  if (
    sender.isDestroyed() ||
    !win ||
    win.isDestroyed() ||
    win.webContents !== sender ||
    typeof callerIdentity !== "object" ||
    callerIdentity === null ||
    Array.isArray(callerIdentity) ||
    !("senderId" in callerIdentity) ||
    callerIdentity.senderId !== sender.id ||
    gate?.isIssuedCallerIdentity?.(callerIdentity) !== true
  ) {
    return false;
  }
  try {
    gate.assertInvoke(AGENT_RUN_NOTIFY_COMMAND, { callerIdentity });
    return true;
  } catch {
    return false;
  }
}

export async function notifyAgentRun(
  args: unknown,
  lifecycle: AgentRunNotificationLifecycle | undefined,
  getContext: () => MastraAgentTurnInvokeContext,
  gate: CallerGate | undefined,
): Promise<AgentRunNotifyResponse> {
  if (!lifecycle) return { status: "not_recording" };
  try {
    const context = getContext();
    if (!admitsCaller(context, gate)) return { status: "refused" };
    const parsed = parseAgentRunNotifyRequest(args);
    if (!parsed.ok) return { status: "invalid" };

    const request = parsed.value;
    const { expectedWorkspacePath, operationId, projectId } = request;
    if (!lifecycle.workspaceMatches(expectedWorkspacePath)) {
      return { status: "unrecorded" };
    }
    const senderId = context.sender.id;
    const key = { senderId, operationId };
    const projectKey = { ...key, projectId };
    const { recorder } = lifecycle;
    let expired = false;
    const run = async (): Promise<Status> => {
      switch (request.event) {
        case "start": {
          const binding = await lifecycle.resolveStartBinding({
            senderId,
            request,
          });
          if (
            expired ||
            !binding ||
            !lifecycle.workspaceMatches(expectedWorkspacePath)
          ) {
            return "unrecorded";
          }
          if (!admitsCaller(context, gate)) return "refused";
          const { providerId, modelId, endpointHash } = binding;
          const result = await recorder.start({
            ...projectKey,
            route: "legacy",
            chatSessionId: request.chatSessionId,
            userMessageId: request.userMessageId,
            assistantMessageId: request.assistantMessageId,
            providerId,
            modelId,
            endpointHash,
          });
          if (expired && result.kind === "recorded") {
            try {
              await recorder.finishWithoutMessages(key, "record_failed");
            } catch {
              console.warn("AGENT_RUN_NOTIFY_LATE_START_CLOSE_FAILED");
            }
          }
          return result.kind;
        }
        case "finalizing": {
          const stop = resolveAgentRunStopWord(request.word, {
            recorded: true,
          });
          if (stop?.kind !== "terminal") return "invalid";
          const state = await recorder.beginFinalizing(
            projectKey,
            stop.reason,
            request.assistantMessageId,
          );
          if (state?.status === "interrupted") return "interrupted";
          return state ? "recorded" : "unrecorded";
        }
        case "finalized":
          return (await recorder.finishFinalizing(projectKey))
            ? "recorded"
            : "unrecorded";
        case "closed": {
          const stop = resolveAgentRunStopWord(request.word, {
            recorded: true,
          });
          if (!stop) return "invalid";
          const state =
            stop.kind === "terminal"
              ? await recorder.finishWithoutMessages(projectKey, stop.reason)
              : await recorder.interrupt(projectKey, stop.reason);
          return state ? "recorded" : "unrecorded";
        }
      }
    };
    // End notifications may complete after the deadline. Recovery closes any remaining unfinished Runs.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<Status>((resolve) => {
      timeout = setTimeout(() => {
        expired = true;
        resolve("unrecorded");
      }, lifecycle.deadlineMs ?? AGENT_RUN_NOTIFY_DEADLINE_MS);
    });
    try {
      return { status: await Promise.race([deadline, run()]) };
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    console.warn("AGENT_RUN_NOTIFY_ERROR");
    return { status: "unrecorded" };
  }
}
