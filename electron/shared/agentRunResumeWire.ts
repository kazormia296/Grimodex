import { AGENT_RUN_ID_MAX_LENGTH } from "./agentRunLifecycleWire.js";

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
  [closeAfterPreserve]: InterruptedOperation;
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

// 後続の PR でコマンド別の状態と応答の欄を足す。
export type AgentRunResumeShellResponse = {
  status: "not_recording" | "invalid" | "refused";
};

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
  const optional = command === resume ? OVERRIDE_KEYS : [];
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
    if ((field === undefined || field === null) && optional.includes(key)) {
      if (field === null) request[key] = field;
      continue;
    }
    if (key === "expectedVersion") {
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
