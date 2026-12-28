import type {
  AgentApprovalAnswerRequest,
  AgentApprovalAnswerResult,
  AgentApprovalBeginRequest,
  AgentApprovalBeginResult,
  AgentApprovalCard,
  AgentApprovalChangedEvent,
  AgentApprovalClosedState,
  AgentApprovalGetByInteraction,
  AgentApprovalGetRequest,
  AgentApprovalGetResult,
  AgentApprovalGrant,
} from "./agentApprovalWire.js";
import {
  AGENT_RUN_ID_MAX_LENGTH,
  isBoundedId,
  isPlainRecord,
  readRequiredFields,
} from "./agentRunLifecycleWire.js";
import { APPROVAL_RESOLUTIONS } from "./agentRunTypes.js";

export const AGENT_APPROVAL_BEGIN_COMMAND = "agent_approval_begin";
export const AGENT_APPROVAL_ANSWER_COMMAND = "agent_approval_answer";
export const AGENT_APPROVAL_GET_COMMAND = "agent_approval_get";
export const AGENT_APPROVAL_CHANGED_EVENT = "agent-approval:changed";
/** 回の通信の ID と同じ長さと検査（空・前後の空白・孤立した surrogate を拒む）。 */
export const AGENT_APPROVAL_ID_MAX_LENGTH = AGENT_RUN_ID_MAX_LENGTH;

const INTERACTION_KEYS = ["projectId", "interactionId"] as const;
const CALL_KEYS = ["projectId", "executionId", "toolCallId"] as const;
const GRANT_KEYS = [
  "capability",
  "executionId",
  "chatMessageId",
  "mainOwnedProvenanceId",
] as const;
export const AGENT_APPROVAL_LIMIT_TEXT = "承認を求められる数の上限を超えた。";
const REFUSAL_REASONS = [
  "not_protected",
  "duplicate",
  "policy",
  "input_unsupported",
  "event_field_locked",
  "event_no_change",
  "target_unreadable",
  "target_changed",
  "model_version_mismatch",
  "version_missing",
  "request_too_large",
  "too_many_approvals",
  "port_failed",
  "unavailable",
] as const satisfies readonly Extract<
  AgentApprovalBeginResult,
  { kind: "refused" }
>["reason"][];
const CLOSED_STATES = [
  "approved",
  "rejected",
  "superseded",
  "cancelled",
  "suspended",
] as const satisfies readonly AgentApprovalClosedState[];

export const CARD_LAYOUTS = {
  create_codex_entry: "fields",
  update_codex_entry: "fields",
  create_foreshadow: "fields",
  update_foreshadow: "fields",
  create_snippet: "fields",
  create_event: "fields",
  update_event: "fields",
  delete_event: "delete",
  stamp_scene_event: "scene_link",
  unstamp_scene_event: "scene_link",
  add_event_relation: "event_relation",
  remove_event_relation: "event_relation",
  set_event_participants: "participants",
  apply_ai_tree_plan: "tree",
} as const satisfies {
  [Card in AgentApprovalCard as Card["toolName"]]: Card["layout"];
};

export const AGENT_APPROVAL_PROTECTED_TOOL_NAMES = [
  "create_codex_entry",
  "update_codex_entry",
  "create_foreshadow",
  "update_foreshadow",
  "create_snippet",
  "create_event",
  "update_event",
  "delete_event",
  "stamp_scene_event",
  "unstamp_scene_event",
  "set_event_participants",
  "add_event_relation",
  "remove_event_relation",
  "apply_ai_tree_plan",
] as const satisfies readonly (keyof typeof CARD_LAYOUTS)[];

// 一覧がカードの layout の表の全キーを含むことを型で固定する（欠ければ tsc が落ちる）。
type MissingProtectedToolName = Exclude<
  keyof typeof CARD_LAYOUTS,
  (typeof AGENT_APPROVAL_PROTECTED_TOOL_NAMES)[number]
>;
const protectedToolNamesAreComplete: [MissingProtectedToolName] extends [never]
  ? true
  : never = true;
void protectedToolNamesAreComplete;

const isId = isBoundedId;

function isOneOf<T extends string>(
  value: unknown,
  choices: readonly T[],
): value is T {
  return choices.some((choice) => choice === value);
}

function ownValue(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && Object.hasOwn(descriptor, "value")
    ? descriptor.value
    : undefined;
}

export function parseAgentApprovalBeginRequest(
  value: unknown,
): AgentApprovalBeginRequest | null {
  const fields = readRequiredFields(value, ["executionId", "toolCallId"]);
  if (!fields) return null;
  const { executionId, toolCallId } = fields;
  return isId(executionId) && isId(toolCallId)
    ? { executionId, toolCallId }
    : null;
}

export function parseAgentApprovalAnswerRequest(
  value: unknown,
): AgentApprovalAnswerRequest | null {
  const fields = readRequiredFields(value, [...INTERACTION_KEYS, "decision"]);
  if (!fields) return null;
  const { projectId, interactionId, decision } = fields;
  return isId(projectId) &&
    isId(interactionId) &&
    isOneOf(decision, APPROVAL_RESOLUTIONS)
    ? { projectId, interactionId, decision }
    : null;
}

function parseInteractionScope(
  value: unknown,
): AgentApprovalGetByInteraction | null {
  const fields = readRequiredFields(value, INTERACTION_KEYS);
  if (!fields) return null;
  const { projectId, interactionId } = fields;
  return isId(projectId) && isId(interactionId)
    ? { projectId, interactionId }
    : null;
}

export function parseAgentApprovalGetRequest(
  value: unknown,
): AgentApprovalGetRequest | null {
  const interaction = parseInteractionScope(value);
  if (interaction) return interaction;
  const fields = readRequiredFields(value, CALL_KEYS);
  if (!fields) return null;
  const { projectId, executionId, toolCallId } = fields;
  return isId(projectId) && isId(executionId) && isId(toolCallId)
    ? { projectId, executionId, toolCallId }
    : null;
}

function parseGrant(value: unknown): AgentApprovalGrant | null {
  const withEntity = readRequiredFields(value, [
    ...GRANT_KEYS,
    "expectedEntityId",
  ]);
  const fields = withEntity ?? readRequiredFields(value, GRANT_KEYS);
  if (!fields) return null;
  const {
    capability,
    executionId,
    chatMessageId,
    mainOwnedProvenanceId,
    expectedEntityId,
  } = fields;
  if (
    typeof capability !== "string" ||
    typeof executionId !== "string" ||
    typeof chatMessageId !== "string" ||
    typeof mainOwnedProvenanceId !== "string"
  ) {
    return null;
  }
  const grant = {
    capability,
    executionId,
    chatMessageId,
    mainOwnedProvenanceId,
  };
  if (!withEntity) return grant;
  return typeof expectedEntityId === "string"
    ? { ...grant, expectedEntityId }
    : null;
}

export function parseAgentApprovalBeginResult(
  value: unknown,
): AgentApprovalBeginResult | null {
  if (!isPlainRecord(value)) return null;
  const kind = ownValue(value, "kind");
  switch (kind) {
    case "approved": {
      const fields = readRequiredFields(value, [
        "kind",
        "interactionId",
        "grant",
      ]);
      if (!fields || !isId(fields.interactionId)) return null;
      const grant = parseGrant(fields.grant);
      return grant
        ? { kind, interactionId: fields.interactionId, grant }
        : null;
    }
    case "rejected":
    case "superseded":
    case "timeout":
    case "aborted":
      return readRequiredFields(value, ["kind"]) ? { kind } : null;
    case "refused": {
      const reason = readRequiredFields(value, ["kind", "reason"])?.reason;
      return isOneOf(reason, REFUSAL_REASONS) ? { kind, reason } : null;
    }
    default:
      return null;
  }
}

export function parseAgentApprovalAnswerResult(
  value: unknown,
): AgentApprovalAnswerResult | null {
  return isOneOf(value, ["accepted", "unknown", "mismatch"]) ? value : null;
}

// Main owns the card data. The pair determines which card the renderer can show.
function hasKnownCardPair(value: unknown): value is AgentApprovalCard {
  if (!isPlainRecord(value)) return false;
  const toolName = ownValue(value, "toolName");
  return (
    typeof toolName === "string" &&
    Object.hasOwn(CARD_LAYOUTS, toolName) &&
    CARD_LAYOUTS[toolName as keyof typeof CARD_LAYOUTS] ===
      ownValue(value, "layout")
  );
}

export function parseAgentApprovalGetResult(
  value: unknown,
): AgentApprovalGetResult | null {
  if (!isPlainRecord(value)) return null;
  const kind = ownValue(value, "kind");
  switch (kind) {
    case "awaiting": {
      const fields = readRequiredFields(value, [
        "kind",
        "interactionId",
        "executionId",
        "chatMessageId",
        "toolCallId",
        "expiresAt",
        "card",
      ]);
      if (!fields) return null;
      const {
        interactionId,
        executionId,
        chatMessageId,
        toolCallId,
        expiresAt,
        card,
      } = fields;
      return isId(interactionId) &&
        isId(executionId) &&
        isId(chatMessageId) &&
        isId(toolCallId) &&
        typeof expiresAt === "string" &&
        hasKnownCardPair(card)
        ? {
            kind,
            interactionId,
            executionId,
            chatMessageId,
            toolCallId,
            expiresAt,
            card,
          }
        : null;
    }
    case "closed": {
      const fields = readRequiredFields(value, [
        "kind",
        "interactionId",
        "state",
      ]);
      if (!fields) return null;
      const { interactionId, state } = fields;
      return isId(interactionId) && isOneOf(state, CLOSED_STATES)
        ? { kind, interactionId, state }
        : null;
    }
    case "unavailable":
      return readRequiredFields(value, ["kind"]) ? { kind } : null;
    default:
      return null;
  }
}

export function parseAgentApprovalChangedEvent(
  value: unknown,
): AgentApprovalChangedEvent | null {
  const fields = readRequiredFields(value, [
    ...INTERACTION_KEYS,
    "conversationId",
  ]);
  if (!fields) return parseInteractionScope(value);
  const { projectId, interactionId, conversationId } = fields;
  return isId(projectId) && isId(interactionId) && isId(conversationId)
    ? { projectId, interactionId, conversationId }
    : null;
}
