import {
  AGENT_RUN_START_COMMAND_MAX_BYTES,
  AGENT_RUN_START_LIMIT_CEILINGS,
  AGENT_RUN_START_MAX_MENTIONED_IDS,
  AGENT_RUN_START_REQUEST_MAX_BYTES,
  AGENT_RUN_USER_MESSAGE_MAX_BYTES,
} from "./agentRunLimits.js";
import {
  resolveAgentRunStopWord,
  type AGENT_RUN_STOP_WORD_TABLE,
  type AgentRunStopWord,
} from "./agentRunStopReason.js";

export { AGENT_RUN_USER_MESSAGE_MAX_BYTES };

export const AGENT_RUN_NOTIFY_COMMAND = "agent_run_notify";
export const AGENT_RUN_ID_MAX_LENGTH = 512;
export const AGENT_RUN_WORKSPACE_PATH_MAX_LENGTH = 16_384;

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

export interface AgentRunStartW0 {
  userCreatedAt: string;
  assistantCreatedAt: string;
  turn: {
    activeSceneId: string | null;
    effectiveSceneId: string | null;
    mentionedSceneIds: string[];
    mentionedCodexIds: string[];
    commandInstruction: string | null;
  };
  limits: {
    tokenBudget: number;
    maxToolCalls: number;
    maxUserQuestions: number;
  };
}

export type AgentRunNotifyRequest = AgentRunNotifyScope &
  (
    | {
        event: "start";
        chatSessionId: string;
        userMessageId: string;
        userMessage?: string;
        w0?: AgentRunStartW0;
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
    | { event: "resume_ack" }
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
  resume_ack: [],
  closed: ["word"],
} satisfies Record<AgentRunNotifyRequest["event"], readonly string[]>;
const START_OPTIONAL_KEYS = [
  "provider",
  "model",
  "endpointId",
  "userMessage",
  "w0",
];
const W0_KEYS = ["userCreatedAt", "assistantCreatedAt", "turn", "limits"];
const TURN_KEYS = [
  "activeSceneId",
  "effectiveSceneId",
  "mentionedSceneIds",
  "mentionedCodexIds",
  "commandInstruction",
];
const LIMIT_KEYS = Object.keys(AGENT_RUN_START_LIMIT_CEILINGS);
const utf8 = new TextEncoder();
const loneSurrogate = /[\uD800-\uDFFF]/u;

export function isPlainRecord(value: unknown): value is object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function readRequiredFields(value: unknown, keys: readonly string[]) {
  if (!isPlainRecord(value) || Reflect.ownKeys(value).length !== keys.length)
    return undefined;
  const fields: Record<string, unknown> = { __proto__: null };
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) return undefined;
    fields[key] = descriptor.value;
  }
  return fields;
}

export function isBoundedId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= AGENT_RUN_ID_MAX_LENGTH &&
    value.trim() === value &&
    !loneSurrogate.test(value)
  );
}

export function readMentionedIds(value: unknown): string[] | undefined {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length > AGENT_RUN_START_MAX_MENTIONED_IDS ||
    Reflect.ownKeys(value).length !== value.length + 1
  ) {
    return undefined;
  }
  const ids: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) return undefined;
    const id: unknown = descriptor.value;
    if (!isBoundedId(id)) return undefined;
    ids.push(id);
  }
  return ids;
}

export function isCanonicalDate(value: unknown): value is string {
  if (typeof value !== "string" || (value.length !== 24 && value.length !== 27))
    return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

export function isBoundedText(
  value: unknown,
  maxBytes: number,
): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxBytes &&
    !loneSurrogate.test(value) &&
    utf8.encode(value).byteLength <= maxBytes
  );
}

function isBoundedLimit(value: unknown, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= max
  );
}

export function parseAgentRunTurn(
  value: unknown,
): AgentRunStartW0["turn"] | undefined {
  const turn = readRequiredFields(value, TURN_KEYS);
  if (!turn) return;
  const { activeSceneId, effectiveSceneId, commandInstruction } = turn;
  const mentionedSceneIds = readMentionedIds(turn.mentionedSceneIds);
  const mentionedCodexIds = readMentionedIds(turn.mentionedCodexIds);
  if (
    (activeSceneId !== null && !isBoundedId(activeSceneId)) ||
    (effectiveSceneId !== null && !isBoundedId(effectiveSceneId)) ||
    !mentionedSceneIds ||
    !mentionedCodexIds ||
    (commandInstruction !== null &&
      !isBoundedText(commandInstruction, AGENT_RUN_START_COMMAND_MAX_BYTES))
  )
    return;
  return {
    activeSceneId,
    effectiveSceneId,
    mentionedSceneIds,
    mentionedCodexIds,
    commandInstruction,
  };
}

export function parseAgentRunStartW0(
  value: unknown,
): AgentRunStartW0 | undefined {
  const fields = readRequiredFields(value, W0_KEYS);
  if (!fields) return;
  const { userCreatedAt, assistantCreatedAt } = fields;
  const turn = parseAgentRunTurn(fields.turn);
  const limits = readRequiredFields(fields.limits, LIMIT_KEYS);
  if (
    !isCanonicalDate(userCreatedAt) ||
    !isCanonicalDate(assistantCreatedAt) ||
    !turn ||
    !limits
  )
    return;
  const { tokenBudget, maxToolCalls, maxUserQuestions } = limits;
  if (
    !isBoundedLimit(tokenBudget, AGENT_RUN_START_LIMIT_CEILINGS.tokenBudget) ||
    !isBoundedLimit(
      maxToolCalls,
      AGENT_RUN_START_LIMIT_CEILINGS.maxToolCalls,
    ) ||
    !isBoundedLimit(
      maxUserQuestions,
      AGENT_RUN_START_LIMIT_CEILINGS.maxUserQuestions,
    )
  )
    return;
  return {
    userCreatedAt,
    assistantCreatedAt,
    turn,
    limits: { tokenBudget, maxToolCalls, maxUserQuestions },
  };
}

export function parseAgentRunNotifyRequest(
  value: unknown,
): { ok: true; value: AgentRunNotifyRequest } | { ok: false } {
  if (!isPlainRecord(value)) return { ok: false };
  const eventDescriptor = Object.getOwnPropertyDescriptor(value, "event");
  if (!eventDescriptor || !Object.hasOwn(eventDescriptor, "value")) {
    return { ok: false };
  }
  const event: unknown = eventDescriptor.value;
  if (
    event !== "start" &&
    event !== "finalizing" &&
    event !== "finalized" &&
    event !== "resume_ack" &&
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

  const request: Record<string, string | null | AgentRunStartW0> = {
    __proto__: null,
    event,
  };
  for (const key of [...required, ...optional]) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && !Object.hasOwn(descriptor, "value")) return { ok: false };
    const field: unknown = descriptor?.value;
    if (key === "w0") {
      if (!descriptor && key in value) return { ok: false };
      if (field === undefined) continue;
      const w0 = parseAgentRunStartW0(field);
      if (!w0) return { ok: false };
      request[key] = w0;
      continue;
    }
    if (key === "userMessage") {
      if (field === undefined) continue;
      if (
        field === "" ||
        !isBoundedText(field, AGENT_RUN_USER_MESSAGE_MAX_BYTES)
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
      key === "expectedWorkspacePath"
        ? AGENT_RUN_WORKSPACE_PATH_MAX_LENGTH
        : AGENT_RUN_ID_MAX_LENGTH;
    if (
      typeof field !== "string" ||
      field.length === 0 ||
      field.length > limit ||
      field.trim() !== field ||
      (event === "start" && loneSurrogate.test(field))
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
  if (
    event === "start" &&
    utf8.encode(JSON.stringify(request)).byteLength >
      AGENT_RUN_START_REQUEST_MAX_BYTES
  ) {
    return { ok: false };
  }
  return { ok: true, value: request as AgentRunNotifyRequest };
}
