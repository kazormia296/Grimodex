import {
  AGENT_APPROVAL_ANSWER_COMMAND,
  AGENT_APPROVAL_BEGIN_COMMAND,
  AGENT_APPROVAL_CHANGED_EVENT,
  AGENT_APPROVAL_GET_COMMAND,
  parseAgentApprovalAnswerResult,
  parseAgentApprovalBeginResult,
  parseAgentApprovalChangedEvent,
  parseAgentApprovalGetResult,
} from "@/../electron/shared/agentApprovalChannel";
import type {
  AgentApprovalAnswerRequest,
  AgentApprovalAnswerResult,
  AgentApprovalBeginRequest,
  AgentApprovalBeginResult,
  AgentApprovalChangedEvent,
  AgentApprovalGetRequest,
  AgentApprovalGetResult,
} from "@/../electron/shared/agentApprovalWire";
import { AGENT_APPROVAL_ENABLED } from "@/application/chat/agentApprovalAvailability";

type Bridge = NonNullable<Window["grimodex"]>;

// 起動時の依存を増やさないよう、preload の bridge を直接読む。
function bridge(): Bridge | undefined {
  if (typeof window !== "undefined") {
    return window.grimodex;
  }
  return undefined;
}

const notified = new Map<string, string>();

function canRead(request: AgentApprovalGetRequest): boolean {
  return (
    AGENT_APPROVAL_ENABLED ||
    ("interactionId" in request &&
      notified.has(request.interactionId) &&
      notified.get(request.interactionId) === request.projectId)
  );
}

export function forgetAgentApproval(interactionId: string): void {
  notified.delete(interactionId);
}

async function invokeApproval<Result>(
  electron: Bridge,
  command: string,
  request: Readonly<
    | AgentApprovalBeginRequest
    | AgentApprovalAnswerRequest
    | AgentApprovalGetRequest
  >,
  parse: (value: unknown) => Result | null,
): Promise<Result | null> {
  try {
    const envelope = await electron.invoke(command, request);
    return envelope.ok ? parse(envelope.value) : null;
  } catch {
    return null;
  }
}

export async function beginAgentApproval(
  request: AgentApprovalBeginRequest,
  signal: AbortSignal,
): Promise<AgentApprovalBeginResult> {
  const unavailable = { kind: "refused", reason: "unavailable" } as const;
  const electron = bridge();
  if (!AGENT_APPROVAL_ENABLED || !electron) return unavailable;
  if (signal.aborted) return { kind: "aborted" };

  return new Promise((resolve, reject) => {
    const detach = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      detach();
      resolve({ kind: "aborted" });
    };
    signal.addEventListener("abort", onAbort);

    // 承認の決着まで、renderer の IPC キューの枠を占有しない。
    void invokeApproval(
      electron,
      AGENT_APPROVAL_BEGIN_COMMAND,
      request,
      (value) => (signal.aborted ? null : parseAgentApprovalBeginResult(value)),
    ).then((result) => {
      if (signal.aborted) return;
      detach();
      // 呼び出しの失敗は、main の通常の返答（refused）と分ける。
      if (result) resolve(result);
      else reject(new Error("agent approval begin failed"));
    });
  });
}

export async function answerAgentApproval(
  request: AgentApprovalAnswerRequest,
): Promise<AgentApprovalAnswerResult> {
  const electron = bridge();
  if (!electron || !canRead(request)) return "unknown";
  const result = await invokeApproval(
    electron,
    AGENT_APPROVAL_ANSWER_COMMAND,
    request,
    parseAgentApprovalAnswerResult,
  );
  // 呼び出しの失敗は main の返答と分ける。届いたかは分からないので、呼び手が
  // 読み直して確かめる。
  if (result === null) throw new Error("agent approval answer failed");
  return result;
}

export async function getAgentApproval(
  request: AgentApprovalGetRequest,
): Promise<AgentApprovalGetResult> {
  const electron = bridge();
  if (!electron || !canRead(request)) return { kind: "unavailable" };
  const result = await invokeApproval(
    electron,
    AGENT_APPROVAL_GET_COMMAND,
    "interactionId" in request && "conversationId" in request
      ? { projectId: request.projectId, interactionId: request.interactionId }
      : request,
    parseAgentApprovalGetResult,
  );
  // `unavailable` は main の通常の返答。呼び出しの失敗はそれと分ける。
  if (result === null) throw new Error("agent approval read failed");
  return result;
}

export function onAgentApprovalChanged(
  handler: (event: AgentApprovalChangedEvent) => void,
): () => void {
  const electron = bridge();
  if (!electron?.listen) return () => undefined;
  return electron.listen(AGENT_APPROVAL_CHANGED_EVENT, (payload) => {
    const event = parseAgentApprovalChangedEvent(payload);
    if (!event) return;
    if (event.conversationId)
      notified.set(event.interactionId, event.projectId);
    if (canRead(event)) handler(event);
  });
}
