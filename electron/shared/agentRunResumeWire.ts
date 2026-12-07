import {
  AGENT_RUN_ID_MAX_LENGTH,
  isBoundedId,
  isBoundedText,
  isCanonicalDate,
  readMentionedIds,
  parseAgentRunTurn,
  type AgentRunStartW0,
} from "./agentRunLifecycleWire.js";
import { AGENT_RUN_USER_MESSAGE_MAX_BYTES } from "./agentRunLimits.js";
import {
  AGENT_RUN_INTERRUPT_REASONS,
  AGENT_RUN_NOT_RESUMABLE_REASONS,
  AGENT_RUN_RESUME_BLOCK_REASONS,
  type AgentRunResumeBlockReason,
} from "./agentRunTypes.js";

export const AGENT_RUN_RESUME_COMMANDS = {
  interruptedStatus: "agent_run_interrupted_status",
  interruptedContent: "agent_run_interrupted_content",
  closeAfterPreserve: "agent_run_close_after_preserve",
  resume: "agent_run_resume",
} as const;

const { interruptedStatus, interruptedContent, closeAfterPreserve, resume } =
  AGENT_RUN_RESUME_COMMANDS;

type InterruptedScope = {
  projectId: string;
  chatSessionId: string;
  expectedWorkspacePath: string;
};
type InterruptedTarget = InterruptedScope & {
  runId: string;
  expectedVersion: number;
};
type InterruptedOperation = InterruptedTarget & { operationId: string };

export type AgentRunResumeRequests = {
  [interruptedStatus]: InterruptedScope;
  [interruptedContent]: InterruptedTarget;
  [closeAfterPreserve]: InterruptedOperation & { historyCutMessageId?: string };
  [resume]: InterruptedOperation & {
    requestId: string;
    provider?: string | null;
    model?: string | null;
    endpointId?: string | null;
  };
};

export type AgentRunResumeCommand = keyof AgentRunResumeRequests;
export type AgentRunResumeWriteCommand =
  | typeof closeAfterPreserve
  | typeof resume;

export type AgentRunResumeShellResponse = {
  status: "not_recording" | "invalid" | "refused";
};

export const INTERRUPTED_RUN_STATUSES = [
  "interrupted",
  "finalizing",
  "running",
  "waiting_user",
  "waiting_approval",
] as const;
export const INTERRUPTED_PHASES = [
  "resumable",
  "interrupted_during_save",
  "saved_pending_discard",
  "blocked",
  "not_resumable",
  "waiting_for_recovery",
  "waiting_for_save_replay",
] as const;
export const INTERRUPTED_PENDING_KINDS = ["user_question", "approval"] as const;
const REASON_CODES = {
  interrupt: AGENT_RUN_INTERRUPT_REASONS,
  not_resumable: AGENT_RUN_NOT_RESUMABLE_REASONS,
  blocked: AGENT_RUN_RESUME_BLOCK_REASONS,
  fixed: [
    "checkpoint_missing",
    "checkpoint_invalid",
    "waiting_for_recovery",
  ] as const,
};
export type InterruptedReason = {
  [K in keyof typeof REASON_CODES]: {
    kind: K;
    code: (typeof REASON_CODES)[K][number];
  };
}[keyof typeof REASON_CODES];

export type AgentRunInterruptedStatus = {
  status: "found";
  runId: string;
  version: number;
  runStatus: (typeof INTERRUPTED_RUN_STATUSES)[number];
  phase: (typeof INTERRUPTED_PHASES)[number];
  waitingFor: (typeof INTERRUPTED_PENDING_KINDS)[number] | null;
  resumable: boolean;
  resumeKind: "before_response" | "batch_resume" | null;
  contentAvailable: boolean;
  savedPendingDiscard: boolean;
  userMessageComplete: boolean;
  reason: InterruptedReason | null;
};

export type InterruptedSaveScope = "none" | "user_only" | "user_and_assistant";
export type InterruptedMessageRef = { id: string; createdAt: string };
export type InterruptedUserMessage = InterruptedMessageRef & {
  content: string;
  mentionedSceneIds: string[];
};
export type AgentRunInterruptedContent = {
  status: "found";
} & (
  | { scope: Extract<InterruptedSaveScope, "none">; userMessage: null }
  | {
      scope: Extract<InterruptedSaveScope, "user_only">;
      userMessage: InterruptedUserMessage;
    }
) &
  (
    | {
        next: "discard";
        // 破棄する Run の assistant 行が部分保存の時だけ入る。`resuming` を外す対象の行（DR-A3R-12）。
        assistantMessage: InterruptedMessageRef | null;
      }
    | {
        next: "finish_replay";
        assistantMessage: null;
        stoppedAssistant: InterruptedMessageRef;
      }
  );

type InterruptedReadFailure = {
  status: AgentRunResumeShellResponse["status"] | "conflict" | "unavailable";
};
export type InterruptedRecoveryConflict = {
  status: "conflict";
  reason: { kind: "fixed"; code: "waiting_for_recovery" };
};
type CloseAfterPreserveResponse =
  | {
      status:
        | InterruptedReadFailure["status"]
        | "discarded"
        | "finished"
        | "needs_preserve";
    }
  | { status: "conflict"; reason: "waiting_for_recovery" };

export type AgentRunResumeResponses = {
  [interruptedStatus]:
    | InterruptedReadFailure
    | { status: "none" }
    | AgentRunInterruptedStatus;
  [interruptedContent]:
    | InterruptedReadFailure
    | InterruptedRecoveryConflict
    | AgentRunInterruptedContent;
  [closeAfterPreserve]: CloseAfterPreserveResponse;
  [resume]:
    | InterruptedReadFailure
    | { status: "not_resumable" }
    | { status: "blocked"; reason: AgentRunResumeBlockReason }
    | {
        status: "claimed";
        runId: string;
        version: number;
        bundle: {
          userMessage: InterruptedUserMessage;
          assistantMessage: InterruptedMessageRef;
          turn: AgentRunStartW0["turn"];
        };
      };
};

export function isAgentRunReadRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isAgentRunReadVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isAgentRunReadWord<T extends string>(
  words: readonly T[],
  value: unknown,
): value is T {
  return (
    typeof value === "string" && (words as readonly string[]).includes(value)
  );
}

export function projectInterruptedMessageRef(
  value: unknown,
): InterruptedMessageRef | undefined {
  if (
    !isAgentRunReadRecord(value) ||
    !isBoundedId(value.id) ||
    !isCanonicalDate(value.createdAt)
  )
    return;
  return { id: value.id, createdAt: value.createdAt };
}

export function projectInterruptedUserMessage(
  value: unknown,
): InterruptedUserMessage | undefined {
  if (!isAgentRunReadRecord(value)) return;
  const ref = projectInterruptedMessageRef(value);
  const mentionedSceneIds = readMentionedIds(value.mentionedSceneIds);
  if (
    !ref ||
    !mentionedSceneIds ||
    !isBoundedText(value.content, AGENT_RUN_USER_MESSAGE_MAX_BYTES)
  )
    return;
  return {
    id: ref.id,
    createdAt: ref.createdAt,
    content: value.content,
    mentionedSceneIds,
  };
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const actual = Reflect.ownKeys(value);
  return (
    actual.length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function isInterruptedReason(value: unknown): value is InterruptedReason {
  return (
    isAgentRunReadRecord(value) &&
    exactKeys(value, ["kind", "code"]) &&
    typeof value.kind === "string" &&
    Object.hasOwn(REASON_CODES, value.kind) &&
    isAgentRunReadWord(
      REASON_CODES[value.kind as keyof typeof REASON_CODES],
      value.code,
    )
  );
}

function isStatusResult(value: Record<string, unknown>): boolean {
  const recovery = value.phase === "waiting_for_recovery";
  const replay = value.phase === "waiting_for_save_replay";
  const resumable = value.phase === "resumable";
  return (
    exactKeys(value, [
      "status",
      "runId",
      "version",
      "runStatus",
      "phase",
      "waitingFor",
      "resumable",
      "resumeKind",
      "contentAvailable",
      "savedPendingDiscard",
      "userMessageComplete",
      "reason",
    ]) &&
    isBoundedId(value.runId) &&
    isAgentRunReadVersion(value.version) &&
    isAgentRunReadWord(INTERRUPTED_RUN_STATUSES, value.runStatus) &&
    isAgentRunReadWord(INTERRUPTED_PHASES, value.phase) &&
    (value.runStatus === "interrupted"
      ? !recovery && !replay
      : recovery || (value.runStatus === "finalizing" && replay)) &&
    (value.waitingFor === null ||
      isAgentRunReadWord(INTERRUPTED_PENDING_KINDS, value.waitingFor)) &&
    value.resumable === resumable &&
    (resumable
      ? value.contentAvailable === true &&
        ((value.resumeKind === "before_response" &&
          value.waitingFor === null) ||
          (value.resumeKind === "batch_resume" &&
            (value.waitingFor === null || value.waitingFor === "approval")))
      : value.resumeKind === null) &&
    value.savedPendingDiscard === (value.phase === "saved_pending_discard") &&
    typeof value.contentAvailable === "boolean" &&
    typeof value.userMessageComplete === "boolean" &&
    (value.reason === null || isInterruptedReason(value.reason))
  );
}

function isContentResult(value: Record<string, unknown>): boolean {
  const keys = ["status", "scope", "next", "userMessage", "assistantMessage"];
  if (value.next === "finish_replay") {
    keys.push("stoppedAssistant");
    if (
      !isAgentRunReadRecord(value.stoppedAssistant) ||
      !exactKeys(value.stoppedAssistant, ["id", "createdAt"]) ||
      !projectInterruptedMessageRef(value.stoppedAssistant)
    )
      return false;
  } else if (value.next !== "discard") return false;

  return (
    exactKeys(value, keys) &&
    (value.assistantMessage === null ||
      (value.next === "discard" &&
        isAgentRunReadRecord(value.assistantMessage) &&
        exactKeys(value.assistantMessage, ["id", "createdAt"]) &&
        projectInterruptedMessageRef(value.assistantMessage) !== undefined)) &&
    (value.scope === "none"
      ? value.userMessage === null
      : value.scope === "user_only" &&
        isAgentRunReadRecord(value.userMessage) &&
        exactKeys(value.userMessage, [
          "id",
          "content",
          "createdAt",
          "mentionedSceneIds",
        ]) &&
        projectInterruptedUserMessage(value.userMessage) !== undefined)
  );
}

function isResumeResult(value: Record<string, unknown>): boolean {
  if (
    isAgentRunReadWord(
      ["conflict", "unavailable", "not_resumable"],
      value.status,
    )
  )
    return exactKeys(value, ["status"]);
  if (value.status === "blocked")
    return (
      exactKeys(value, ["status", "reason"]) &&
      isAgentRunReadWord(AGENT_RUN_RESUME_BLOCK_REASONS, value.reason)
    );

  const { bundle } = value;
  if (
    value.status !== "claimed" ||
    !exactKeys(value, ["status", "runId", "version", "bundle"]) ||
    !isBoundedId(value.runId) ||
    !isAgentRunReadVersion(value.version) ||
    !isAgentRunReadRecord(bundle) ||
    !exactKeys(bundle, ["userMessage", "assistantMessage", "turn"])
  )
    return false;
  const { userMessage, assistantMessage, turn } = bundle;
  return (
    isAgentRunReadRecord(userMessage) &&
    exactKeys(userMessage, [
      "id",
      "content",
      "createdAt",
      "mentionedSceneIds",
    ]) &&
    projectInterruptedUserMessage(userMessage) !== undefined &&
    isAgentRunReadRecord(assistantMessage) &&
    exactKeys(assistantMessage, ["id", "createdAt"]) &&
    projectInterruptedMessageRef(assistantMessage) !== undefined &&
    parseAgentRunTurn(turn) !== undefined
  );
}

export function isAgentRunResumeResponse<C extends AgentRunResumeCommand>(
  command: C,
  value: unknown,
): value is AgentRunResumeResponses[C] {
  if (!isAgentRunReadRecord(value)) return false;
  if (isAgentRunReadWord(["invalid", "refused", "not_recording"], value.status))
    return exactKeys(value, ["status"]);
  if (command === resume) return isResumeResult(value);
  if (command === closeAfterPreserve)
    return (
      (isAgentRunReadWord(
        ["discarded", "finished", "needs_preserve", "conflict", "unavailable"],
        value.status,
      ) &&
        exactKeys(value, ["status"])) ||
      (value.status === "conflict" &&
        value.reason === "waiting_for_recovery" &&
        exactKeys(value, ["status", "reason"]))
    );
  if (command !== interruptedStatus && command !== interruptedContent)
    return false;
  if (value.status === "found")
    return command === interruptedStatus
      ? isStatusResult(value)
      : isContentResult(value);
  if (
    value.status === "conflict" &&
    command === interruptedContent &&
    exactKeys(value, ["status", "reason"])
  )
    return (
      isInterruptedReason(value.reason) &&
      value.reason.kind === "fixed" &&
      value.reason.code === "waiting_for_recovery"
    );
  return (
    (value.status === "conflict" ||
      value.status === "unavailable" ||
      (command === interruptedStatus && value.status === "none")) &&
    exactKeys(value, ["status"])
  );
}

const SCOPE_KEYS = ["projectId", "chatSessionId", "expectedWorkspacePath"];
const TARGET_KEYS = [...SCOPE_KEYS, "runId", "expectedVersion"];
const OPERATION_KEYS = [...TARGET_KEYS, "operationId"];
const REQUIRED_KEYS = {
  [interruptedStatus]: SCOPE_KEYS,
  [interruptedContent]: TARGET_KEYS,
  [closeAfterPreserve]: OPERATION_KEYS,
  [resume]: [...OPERATION_KEYS, "requestId"],
} satisfies Record<AgentRunResumeCommand, readonly string[]>;
const OVERRIDE_KEYS = ["provider", "model", "endpointId"];

export function parseAgentRunResumeRequest<C extends AgentRunResumeCommand>(
  command: C,
  value: unknown,
): AgentRunResumeRequests[C] | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return;

  const required = REQUIRED_KEYS[command];
  const optional =
    command === resume
      ? OVERRIDE_KEYS
      : command === closeAfterPreserve
        ? ["historyCutMessageId"]
        : [];
  const keys = [...required, ...optional];
  if (
    Reflect.ownKeys(value).some(
      (key) => typeof key !== "string" || !keys.includes(key),
    )
  )
    return;

  const request: Record<string, string | number | null> = { __proto__: null };
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && !Object.hasOwn(descriptor, "value")) return;
    const field: unknown = descriptor?.value;
    if (key === "historyCutMessageId") {
      if (!descriptor) continue;
      if (!isBoundedId(field)) return;
    } else if (
      (field === undefined || field === null) &&
      optional.includes(key)
    ) {
      if (field === null) request[key] = field;
      continue;
    } else if (key === "expectedVersion") {
      if (
        typeof field !== "number" ||
        !Number.isSafeInteger(field) ||
        field < 0
      )
        return;
    } else if (
      typeof field !== "string" ||
      field.length === 0 ||
      // `agent_run_notify` と同じ。作業場所の path だけ長い。
      field.length >
        (key === "expectedWorkspacePath" ? 16_384 : AGENT_RUN_ID_MAX_LENGTH) ||
      field.trim() !== field
    ) {
      return;
    }
    request[key] = field;
  }
  return request as AgentRunResumeRequests[C];
}
