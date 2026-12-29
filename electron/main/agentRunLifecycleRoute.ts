import {
  AGENT_RUN_CHECKPOINT_COMMAND,
  parseAgentRunCheckpointRequest,
  type AgentRunCheckpointResponse,
} from "../shared/agentRunCheckpointWire.js";
import {
  AGENT_RUN_NOTIFY_COMMAND,
  parseAgentRunNotifyRequest,
  type AgentRunNotifyRequest,
  type AgentRunNotifyResponse,
} from "../shared/agentRunLifecycleWire.js";
import { AGENT_RUN_RESUME_ACK_REPLY_MS } from "../shared/agentRunLimits.js";
import { resolveAgentRunStopWord } from "../shared/agentRunStopReason.js";
import type { WorkspaceRestoreLifecycleSnapshot } from "../shared/workspaceRestoreOutcome.js";
import type { createAgentApprovalResume } from "./agentApprovalResume.js";
import {
  approvalCloseReason,
  releaseApprovalWaits,
  type AgentRunApprovalWaits,
} from "./agentRunApprovalWaits.js";
import type { createAgentRunRecorder } from "./agentRunRecorder.js";
import type { OpenResumeApproval } from "./agentRunRecorderPort.js";
import type { MastraAgentTurnInvokeContext } from "./mastraAgentTurnGate.js";
import {
  forgetMastraRun,
  isMastraRunRegistered,
  isMastraRunSaving,
  mastraTerminalTarget,
  notifyReadOnlyMastraSave,
} from "./mastraRunRegistry.js";
import type { SenderLike } from "./agentRunRecording.js";
import type {
  MainIssuedCallerIdentity,
  ProfileEgressGate,
} from "./profileEgress.js";

const AGENT_RUN_NOTIFY_DEADLINE_MS = 5_000;
const RECORDED_EVENT_LIMIT = 256;

interface AgentRunNotificationLifecycle {
  readonly recorder: Pick<
    ReturnType<typeof createAgentRunRecorder>,
    | "start"
    | "beginFinalizing"
    | "finishFinalizing"
    | "finishWithoutMessages"
    | "interrupt"
  > &
    Partial<
      Pick<ReturnType<typeof createAgentRunRecorder>, "acknowledgeResume">
    >;
  resolveStartBinding(input: {
    senderId: number;
    request: Extract<AgentRunNotifyRequest, { event: "start" }>;
  }): Promise<
    { providerId: string; modelId: string; endpointHash: string } | undefined
  >;
  workspaceMatches(expectedWorkspacePath: string): boolean;
  readonly deadlineMs?: number;
  /** 承認の待ちを持つ側。渡されなければ何もしない。 */
  readonly approvalRuns?: Pick<AgentRunApprovalWaits, "close">;
  readonly approvalResume?: ReturnType<typeof createAgentApprovalResume>;
  watchSender?(sender: SenderLike): () => boolean;
}

export interface AgentRunLifecycle extends AgentRunNotificationLifecycle {
  readonly recorder: AgentRunNotificationLifecycle["recorder"] &
    Pick<
      ReturnType<typeof createAgentRunRecorder>,
      "beginSwitch" | "recoverWorkspace"
    > &
    Partial<
      Pick<
        ReturnType<typeof createAgentRunRecorder>,
        | "openInterruptedRun"
        | "hasPendingResume"
        | "prepareResumeSend"
        | "recordCheckpointCut"
      >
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

export type CallerGate = Pick<
  ProfileEgressGate,
  "isIssuedCallerIdentity" | "assertInvoke"
>;

export function allowsAgentRunProvider(
  gate: CallerGate | undefined,
  callerIdentity: MastraAgentTurnInvokeContext["callerIdentity"],
): boolean {
  try {
    gate?.assertInvoke("send_agent_message", { callerIdentity });
    return true;
  } catch {
    return false;
  }
}

type Status = AgentRunNotifyResponse["status"];

const notificationState = new WeakMap<
  AgentRunNotificationLifecycle,
  {
    pending: Map<string, Promise<void>>;
    recorded: Map<string, MastraAgentTurnInvokeContext["callerIdentity"]>;
    startsInFlight: Set<string>;
  }
>();

function notificationStateFor(lifecycle: AgentRunNotificationLifecycle) {
  let state = notificationState.get(lifecycle);
  if (!state) {
    state = {
      pending: new Map(),
      recorded: new Map(),
      startsInFlight: new Set(),
    };
    notificationState.set(lifecycle, state);
  }
  return state;
}

export function pendingOperations(lifecycle: AgentRunNotificationLifecycle) {
  return notificationStateFor(lifecycle).pending;
}

export function trackAgentRunOperation(
  pending: Map<string, Promise<void>>,
  key: string,
  work: Promise<unknown>,
) {
  const tail = work.then(
    () => undefined,
    () => undefined,
  );
  pending.set(key, tail);
  void tail.then(() => {
    if (pending.get(key) === tail) pending.delete(key);
  });
}

export function admitsCaller(
  command: string,
  context: MastraAgentTurnInvokeContext,
  gate: CallerGate | undefined,
): context is MastraAgentTurnInvokeContext & {
  callerIdentity: MainIssuedCallerIdentity;
} {
  const { sender, win, callerIdentity } = context;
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
    gate.assertInvoke(command, { callerIdentity });
    return true;
  } catch {
    return false;
  }
}

function canWatchSender(
  sender: MastraAgentTurnInvokeContext["sender"],
): sender is SenderLike {
  return (
    "on" in sender &&
    typeof sender.on === "function" &&
    "removeListener" in sender &&
    typeof sender.removeListener === "function"
  );
}

export async function recordAgentRunCheckpoint(
  args: unknown,
  getLifecycle: () => AgentRunLifecycle | undefined,
  getContext: () => MastraAgentTurnInvokeContext,
  gate: CallerGate | undefined,
): Promise<AgentRunCheckpointResponse> {
  try {
    const lifecycle = getLifecycle();
    if (!lifecycle) return { status: "not_recording" };
    const context = getContext();
    if (!admitsCaller(AGENT_RUN_CHECKPOINT_COMMAND, context, gate))
      return { status: "refused" };

    let request;
    try {
      request = parseAgentRunCheckpointRequest(args);
    } catch {
      return { status: "invalid" };
    }
    if (!request) return { status: "invalid" };
    const { expectedWorkspacePath, operationId, projectId, cut } = request;
    if (!lifecycle.workspaceMatches(expectedWorkspacePath))
      return { status: "unrecorded" };

    const status = await lifecycle.recorder.recordCheckpointCut?.(
      { senderId: context.sender.id, operationId, projectId },
      cut,
    );
    return { status: status ?? "unrecorded" };
  } catch {
    return { status: "unrecorded" };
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
    if (!admitsCaller(AGENT_RUN_NOTIFY_COMMAND, context, gate))
      return { status: "refused" };
    const parsed = parseAgentRunNotifyRequest(args);
    if (!parsed.ok) return { status: "invalid" };

    const request = parsed.value;
    if (
      request.event === "start" &&
      (request.w0 === undefined || request.userMessage === undefined)
    ) {
      return { status: "unrecorded" };
    }
    const { expectedWorkspacePath, operationId, projectId } = request;
    if (!lifecycle.workspaceMatches(expectedWorkspacePath)) {
      return { status: "unrecorded" };
    }
    const senderId = context.sender.id;
    const key = { senderId, operationId };
    const projectKey = { ...key, projectId };
    // 承認の待ちは、直列の列へ積む前に解く。列の先行が詰まって期限切れになっても残さない。
    if (request.event === "finalizing" || request.event === "closed") {
      const stop = resolveAgentRunStopWord(request.word, { recorded: true });
      if (stop && (request.event === "closed" || stop.kind === "terminal")) {
        releaseApprovalWaits(() =>
          lifecycle.approvalRuns?.close(projectKey, approvalCloseReason(stop)),
        );
      }
    }
    const { recorder } = lifecycle;
    const { pending, recorded, startsInFlight } =
      notificationStateFor(lifecycle);
    const operationKey = JSON.stringify([senderId, operationId]);
    const previous = pending.get(operationKey);
    const deadlineMs =
      lifecycle.deadlineMs ??
      (request.event === "resume_ack"
        ? AGENT_RUN_RESUME_ACK_REPLY_MS
        : AGENT_RUN_NOTIFY_DEADLINE_MS);
    const deadlineAt = performance.now() + deadlineMs;
    const { approvalResume } = lifecycle;
    const { sender } = context;
    const senderIsCurrent =
      request.event === "resume_ack" && approvalResume && canWatchSender(sender)
        ? lifecycle.watchSender?.(sender)
        : undefined;
    const openApproval: OpenResumeApproval | undefined =
      request.event === "resume_ack" && approvalResume
        ? (claim) =>
            senderIsCurrent
              ? approvalResume({
                  ...claim,
                  sender,
                  callerIdentity: context.callerIdentity,
                  senderIsCurrent,
                  projectId,
                  operationId,
                })
              : Promise.resolve({ kind: "unavailable" })
        : undefined;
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
          if (!admitsCaller(AGENT_RUN_NOTIFY_COMMAND, context, gate))
            return "refused";
          // 直列化の順番がここへ回った時点で同じ操作の開始が残っていれば、先行は期限切れで、
          // この後に遅延 close（checkpoint を消す）が走り得る。その結果を再通知と共有しない。
          if (startsInFlight.has(operationKey)) return "unrecorded";
          startsInFlight.add(operationKey);
          try {
            const { providerId, modelId, endpointHash } = binding;
            const result = await recorder.start({
              ...projectKey,
              route: "legacy",
              chatSessionId: request.chatSessionId,
              userMessageId: request.userMessageId,
              userMessage: request.userMessage,
              w0: request.w0,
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
          } finally {
            startsInFlight.delete(operationKey);
          }
        }
        case "resume_ack":
          return (await recorder.acknowledgeResume?.(
            // 通知の列で待った時間も返事の期限に含める。
            openApproval
              ? { ...projectKey, routeDeadlineAt: deadlineAt }
              : projectKey,
            allowsAgentRunProvider(gate, context.callerIdentity),
            openApproval,
          ))
            ? "recorded"
            : "unrecorded";
        case "finalizing": {
          const stop = resolveAgentRunStopWord(request.word, {
            recorded: true,
          });
          if (stop?.kind !== "terminal") return "invalid";
          const state = await recorder.beginFinalizing(
            projectKey,
            mastraTerminalTarget(key, stop.reason),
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
              ? await recorder.finishWithoutMessages(
                  projectKey,
                  mastraTerminalTarget(key, stop.reason),
                )
              : await recorder.interrupt(projectKey, stop.reason);
          return state ? "recorded" : "unrecorded";
        }
      }
    };
    const process = async (): Promise<Status> => {
      if (
        expired &&
        !(
          isMastraRunRegistered(key) &&
          (request.event === "finalized" || request.event === "closed")
        )
      )
        return "unrecorded";
      if (previous) {
        if (
          (performance.now() >= deadlineAt &&
            !(
              isMastraRunRegistered(key) &&
              (request.event === "finalized" || request.event === "closed")
            )) ||
          !lifecycle.workspaceMatches(expectedWorkspacePath)
        ) {
          return "unrecorded";
        }
        if (!admitsCaller(AGENT_RUN_NOTIFY_COMMAND, context, gate))
          return "refused";
      }
      const readOnly = notifyReadOnlyMastraSave(
        key,
        context.callerIdentity,
        request,
      );
      if (readOnly === "unrecorded") return readOnly;
      if (request.event === "start" || request.event === "resume_ack")
        return run();

      // Replays may only acknowledge the original workspace, project and caller.
      const eventKey = JSON.stringify([
        senderId,
        operationId,
        expectedWorkspacePath,
        projectId,
        request.event,
        ...(request.event === "finalizing" &&
        (isMastraRunRegistered(key) || isMastraRunSaving(key))
          ? [request.assistantMessageId]
          : []),
      ]);
      if (recorded.get(eventKey) === context.callerIdentity) return "recorded";
      const status = readOnly ?? (await run());
      if (status === "recorded") {
        if (
          (request.event === "finalized" || request.event === "closed") &&
          isMastraRunRegistered(key)
        )
          forgetMastraRun(key);
        recorded.set(eventKey, context.callerIdentity);
        if (recorded.size > RECORDED_EVENT_LIMIT) {
          const oldest = recorded.keys().next().value;
          if (oldest !== undefined) recorded.delete(oldest);
        }
      }
      return status;
    };
    // End notifications may complete after the deadline. Recovery closes any remaining unfinished Runs.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<Status>((resolve) => {
      timeout = setTimeout(() => {
        expired = true;
        resolve("unrecorded");
      }, deadlineMs);
    });
    try {
      const ready = previous ?? Promise.resolve();
      const result = Promise.race([deadline, ready.then(process)]);
      // A queued deadline can settle before its predecessor. Preserve the order for later arrivals.
      trackAgentRunOperation(
        pending,
        operationKey,
        ready.then(() => result),
      );
      return { status: await result };
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    console.warn("AGENT_RUN_NOTIFY_ERROR");
    return { status: "unrecorded" };
  }
}
