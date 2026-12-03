import {
  resolveAgentRunStopWord,
  type AGENT_RUN_STOP_WORD_TABLE,
  type AgentRunStopWord,
} from "./agentRunStopReason.js";

export { AGENT_RUN_USER_MESSAGE_MAX_BYTES } from "./agentRunLimits.js";

export const AGENT_RUN_NOTIFY_COMMAND = "agent_run_notify";
export const AGENT_RUN_ID_MAX_LENGTH = 512;
// 暫定値。上限は 5-1b で確定する。
export const AGENT_RUN_USER_MESSAGE_MAX_BYTES = 256 * 1024;

type AgentRunFinalizingWord = {
  [Word in AgentRunStopWord]: (typeof AGENT_RUN_STOP_WORD_TABLE)[Word]["savesRows"] extends true
    ? Word
    : never;
}[AgentRunStopWord];

type AgentRunNotifyScope = {
  operationId: string;
  projectId: string;
  expectedWorkspacePath: string;
};

export type AgentRunNotifyRequest = AgentRunNotifyScope &
  (
    | {
        event: "start";
        chatSessionId: string;
        userMessageId: string;
        userMessage?: string;
        assistantMessageId: string;
        provider?: string | null;
        model?: string | null;
        endpointId?: string | null;
      }
    | {
        event: "finalizing";
        assistantMessageId: string;
        word: AgentRunFinalizingWord;
      }
    | { event: "finalized" }
    | { event: "closed"; word: AgentRunStopWord }
  );

export type AgentRunNotifyResponse = {
  status:
    | "recorded"
    | "not_recording"
    | "unrecorded"
    | "interrupted"
    | "invalid"
    | "refused";
};

const COMMON_KEYS = ["operationId", "projectId", "expectedWorkspacePath"];
const EVENT_KEYS = {
  start: ["chatSessionId", "userMessageId", "assistantMessageId"],
  finalizing: ["assistantMessageId", "word"],
  finalized: [],
  closed: ["word"],
} satisfies Record<AgentRunNotifyRequest["event"], readonly string[]>;
const START_OPTIONAL_KEYS = ["provider", "model", "endpointId", "userMessage"];

export function parseAgentRunNotifyRequest(
  value: unknown,
): { ok: true; value: AgentRunNotifyRequest } | { ok: false } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false };
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return { ok: false };
  }
  const eventDescriptor = Object.getOwnPropertyDescriptor(value, "event");
  if (!eventDescriptor || !Object.hasOwn(eventDescriptor, "value")) {
    return { ok: false };
  }
  const event: unknown = eventDescriptor.value;
  if (
    event !== "start" &&
    event !== "finalizing" &&
    event !== "finalized" &&
    event !== "closed"
  ) {
    return { ok: false };
  }

  const required = [...COMMON_KEYS, ...EVENT_KEYS[event]];
  const optional = event === "start" ? START_OPTIONAL_KEYS : [];
  if (
    Reflect.ownKeys(value).some(
      (key) =>
        typeof key !== "string" ||
        (key !== "event" && !required.includes(key) && !optional.includes(key)),
    )
  ) {
    return { ok: false };
  }

  const request: Record<string, string | null> = { __proto__: null, event };
  for (const key of [...required, ...optional]) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && !Object.hasOwn(descriptor, "value")) return { ok: false };
    const field: unknown = descriptor?.value;
    if (key === "userMessage") {
      if (field === undefined) continue;
      if (
        typeof field !== "string" ||
        field.length === 0 ||
        field.length > AGENT_RUN_USER_MESSAGE_MAX_BYTES ||
        new TextEncoder().encode(field).byteLength >
          AGENT_RUN_USER_MESSAGE_MAX_BYTES
      ) {
        return { ok: false };
      }
      request[key] = field;
      continue;
    }
    if ((field === undefined || field === null) && optional.includes(key)) {
      if (field === null) request[key] = field;
      continue;
    }
    const limit =
      key === "expectedWorkspacePath" ? 16_384 : AGENT_RUN_ID_MAX_LENGTH;
    if (
      typeof field !== "string" ||
      field.length === 0 ||
      field.length > limit ||
      field.trim() !== field
    ) {
      return { ok: false };
    }
    if (key === "word") {
      const mapping = resolveAgentRunStopWord(field, { recorded: true });
      if (!mapping || (event === "finalizing" && !mapping.savesRows)) {
        return { ok: false };
      }
    }
    request[key] = field;
  }
  return { ok: true, value: request as AgentRunNotifyRequest };
}
