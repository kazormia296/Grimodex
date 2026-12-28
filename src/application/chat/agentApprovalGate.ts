import {
  AGENT_APPROVAL_LIMIT_TEXT,
  AGENT_APPROVAL_PROTECTED_TOOL_NAMES,
} from "@/../electron/shared/agentApprovalChannel";
import type {
  AgentApprovalBeginRequest,
  AgentApprovalBeginResult,
  AgentApprovalChangedEvent,
  AgentApprovalGetRequest,
  AgentApprovalGetResult,
} from "@/../electron/shared/agentApprovalWire";
import type {
  AgentToolAuthorization,
  ToolResult,
} from "@/features/chat/agent/agentTypes";
import "@/features/chat/components/agentApproval/agentApprovalTranslations";
import {
  beginAgentApproval,
  getAgentApproval,
  onAgentApprovalChanged,
} from "@/lib/agentApprovalApi";
import i18next from "@/lib/i18n";
import {
  clearPendingAgentApproval,
  setPendingAgentApproval,
} from "./agentApprovalRegistry";

export interface ApprovalGateTurn {
  readonly projectId: string;
  getConversationId(): string | null;
  getExecutionId(): string | null;
  getSignal(): AbortSignal;
  abortTurn(why: "approval_timeout"): void;
  assertTurnAuthority(): void;
}

export interface ApprovalGateDeps {
  begin(
    request: AgentApprovalBeginRequest,
    signal: AbortSignal,
  ): Promise<AgentApprovalBeginResult>;
  get(request: AgentApprovalGetRequest): Promise<AgentApprovalGetResult>;
  onChanged(handler: (event: AgentApprovalChangedEvent) => void): () => void;
}

export type ApprovalGateOutcome =
  | { kind: "pass" }
  | { kind: "granted"; authorization: AgentToolAuthorization }
  | { kind: "result"; result: ToolResult };

const defaultDeps: ApprovalGateDeps = {
  begin: beginAgentApproval,
  get: getAgentApproval,
  onChanged: onAgentApprovalChanged,
};

type GateMessage =
  | "eventFieldLocked"
  | "eventNoChange"
  | "tooLarge"
  | "notOpened"
  | "notChecked"
  | "notExecuted"
  | "rejected";

export async function runApprovalGate(
  {
    name,
    toolCallId,
    turn,
  }: {
    name: string;
    toolCallId: string;
    turn: ApprovalGateTurn;
  },
  deps: ApprovalGateDeps = defaultDeps,
): Promise<ApprovalGateOutcome> {
  if (!AGENT_APPROVAL_PROTECTED_TOOL_NAMES.some((tool) => tool === name)) {
    return { kind: "pass" };
  }

  const result = (summary: string, error = summary): ApprovalGateOutcome => ({
    kind: "result",
    result: { toolCallId, name, content: null, tokensUsed: 0, error, summary },
  });
  const failure = (message: GateMessage) =>
    result(i18next.t(`chat.agentApproval.gate.${message}`));
  const aborted = () => result("", "approval aborted");

  const { projectId } = turn;
  const executionId = turn.getExecutionId();
  const conversationId = turn.getConversationId();
  if (!executionId || !conversationId) return failure("notExecuted");
  const signal = turn.getSignal();
  if (signal.aborted) return aborted();

  const call = { executionId, toolCallId };
  let ended = false;
  let interactionId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  const shouldObserve = () =>
    !ended && !signal.aborted && interactionId === undefined;

  const observe = async (request: AgentApprovalGetRequest): Promise<void> => {
    if (!shouldObserve()) return;
    let state: AgentApprovalGetResult;
    try {
      state = await deps.get(request);
    } catch {
      return;
    }
    // 決着や中断に遅れた応答で登録簿を開き直さない。
    if (
      shouldObserve() &&
      state.kind === "awaiting" &&
      state.toolCallId === toolCallId &&
      state.executionId === executionId
    ) {
      interactionId = state.interactionId;
      clearTimeout(timer);
      setPendingAgentApproval({ conversationId, projectId, interactionId });
    }
  };

  const schedulePoll = (delay: number) => {
    if (!shouldObserve()) return;
    timer = setTimeout(async () => {
      await observe({ projectId, ...call });
      schedulePoll(3_000);
    }, delay);
  };

  let decision: AgentApprovalBeginResult;
  try {
    unsubscribe = deps.onChanged((event) => {
      if (event.projectId === projectId) void observe(event);
    });
    const pendingDecision = deps.begin(call, signal);
    schedulePoll(1_000);
    decision = await pendingDecision;
  } catch {
    return failure("notChecked");
  } finally {
    ended = true;
    clearTimeout(timer);
    unsubscribe?.();
    if (interactionId !== undefined) {
      clearPendingAgentApproval(conversationId, interactionId);
    }
  }

  switch (decision.kind) {
    case "approved": {
      turn.assertTurnAuthority();
      if (turn.getSignal().aborted) return aborted();
      const {
        capability,
        executionId,
        chatMessageId,
        mainOwnedProvenanceId,
        expectedEntityId,
      } = decision.grant;
      return {
        kind: "granted",
        authorization: {
          capability,
          executionId,
          chatMessageId,
          mainOwnedProvenanceId,
          toolCallId,
          ...(expectedEntityId === undefined ? {} : { expectedEntityId }),
        },
      };
    }
    case "rejected":
      // 作者が拒んだと伝え、AI が同じ内容をすぐ出し直さないようにする（問 125）。
      return failure("rejected");
    case "superseded":
      return failure("notExecuted");
    case "timeout":
      turn.abortTurn("approval_timeout");
      return aborted();
    case "aborted":
      return aborted();
    case "refused":
      if (decision.reason === "too_many_approvals")
        return result(AGENT_APPROVAL_LIMIT_TEXT);
      if (decision.reason === "event_field_locked")
        return failure("eventFieldLocked");
      if (decision.reason === "event_no_change")
        return failure("eventNoChange");
      if (
        decision.reason === "policy" ||
        decision.reason === "input_unsupported"
      ) {
        return { kind: "pass" };
      }
      return failure(
        decision.reason === "request_too_large" ? "tooLarge" : "notOpened",
      );
  }
}
