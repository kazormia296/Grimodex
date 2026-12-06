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
  if (AGENT_APPROVAL_ENABLED && typeof window !== "undefined") {
    return window.grimodex;
  }
  return undefined;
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
  if (!electron) return unavailable;
  if (signal.aborted) return { kind: "aborted" };

  return new Promise((resolve) => {
    const finish = (result: AgentApprovalBeginResult) => {
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => finish({ kind: "aborted" });
    signal.addEventListener("abort", onAbort);

    // 承認の決着まで、renderer の IPC キューの枠を占有しない。
    void invokeApproval(
      electron,
      AGENT_APPROVAL_BEGIN_COMMAND,
      request,
      (value) => (signal.aborted ? null : parseAgentApprovalBeginResult(value)),
    ).then((result) => {
      if (!signal.aborted) finish(result ?? unavailable);
    });
  });
}

export async function answerAgentApproval(
  request: AgentApprovalAnswerRequest,
): Promise<AgentApprovalAnswerResult> {
  const electron = bridge();
  if (!electron) return "unknown";
  const result = await invokeApproval(
    electron,
    AGENT_APPROVAL_ANSWER_COMMAND,
    request,
    parseAgentApprovalAnswerResult,
  );
  return result ?? "unknown";
}

export async function getAgentApproval(
  request: AgentApprovalGetRequest,
): Promise<AgentApprovalGetResult> {
  const electron = bridge();
  if (!electron) return { kind: "unavailable" };
  const result = await invokeApproval(
    electron,
    AGENT_APPROVAL_GET_COMMAND,
    request,
    parseAgentApprovalGetResult,
  );
  return result ?? { kind: "unavailable" };
}

export function onAgentApprovalChanged(
  handler: (event: AgentApprovalChangedEvent) => void,
): () => void {
  const electron = bridge();
  if (!electron) return () => undefined;
  return electron.listen(AGENT_APPROVAL_CHANGED_EVENT, (payload) => {
    const event = parseAgentApprovalChangedEvent(payload);
    if (event !== null) handler(event);
  });
}
