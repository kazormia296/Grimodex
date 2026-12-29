import type {
  AgentApprovalFieldChange,
  AgentApprovalFieldName,
  AgentApprovalRef,
  AgentApprovalValue,
} from "../shared/agentApprovalWire.js";
import {
  AGENT_APPROVAL_CARD_MAX_CHARS,
  valueChars,
  type AgentApprovalCardResult,
  type AgentApprovalRefLabels,
} from "./agentApprovalCard.js";
import { readObject, readOwn } from "./agentApprovalEventCard.js";
import { AGENT_APPROVAL_PARTICIPANTS_MAX } from "./agentApprovalEventParticipantsCard.js";

const FIELD_KINDS = {
  title: "text",
  note: "text",
  kind: "text",
  precision: "text",
  dateOrigin: "text",
  startGranularity: "text",
  endGranularity: "text",
  startTime: "number",
  endTime: "number",
  startMinute: "number",
  endMinute: "number",
  primaryCodexId: "refs",
  locationCodexId: "refs",
  revealSceneId: "refs",
  participantCodexIds: "refList",
  sceneIds: "refList",
} as const satisfies Partial<
  Record<AgentApprovalFieldName, AgentApprovalValue["kind"] | "refList">
>;

export interface AgentApprovalEventCreateCardFacts {
  readonly preview: unknown;
  readonly refLabels: AgentApprovalRefLabels;
}

function fieldValue(
  kind: (typeof FIELD_KINDS)[keyof typeof FIELD_KINDS],
  value: unknown,
  refLabels: AgentApprovalRefLabels,
): AgentApprovalValue | null {
  if (value === null) return null;
  if (kind === "text" && typeof value === "string")
    return { kind, text: value };
  if (
    kind === "number" &&
    typeof value === "number" &&
    Number.isSafeInteger(value)
  )
    return { kind, value };
  if (kind === "refs" && typeof value === "string") {
    if (value === "") return null;
    return { kind, refs: [{ id: value, label: refLabels.get(value) ?? null }] };
  }
  if (kind === "refList" && Array.isArray(value)) {
    const refs: AgentApprovalRef[] = [];
    const seenIds = new Set<string>();
    for (let index = 0; index < value.length; index++) {
      const id = readOwn(value, index);
      // Native は重複を除いて返す。重複は契約違反として断る。
      if (typeof id !== "string" || id === "" || seenIds.has(id))
        throw new Error("Expected a distinct non-empty reference ID");
      seenIds.add(id);
      refs.push({ id, label: refLabels.get(id) ?? null });
    }
    return refs.length === 0 ? null : { kind: "refs", refs };
  }
  throw new Error("Unsupported preview field value");
}

export function buildAgentApprovalEventCreateCard(
  facts: AgentApprovalEventCreateCardFacts,
): AgentApprovalCardResult {
  const unsupported = { kind: "refused", reason: "input_unsupported" } as const;
  try {
    const preview = readObject(facts.preview);
    if (readOwn(preview, "status") !== "preview") return unsupported;

    const planned = readObject(readOwn(preview, "plannedState"));
    const plannedFields = readOwn(planned, "fields");
    if (!Array.isArray(plannedFields)) return unsupported;

    const fields: AgentApprovalFieldChange[] = [];
    const seen = new Set<AgentApprovalFieldName>();
    let chars = 0;
    let tooManyParticipants = false;
    for (let index = 0; index < plannedFields.length; index++) {
      const change = readObject(readOwn(plannedFields, index));
      const path = readOwn(change, "path");
      if (
        typeof path !== "string" ||
        !path.startsWith("/") ||
        "before" in change
      )
        return unsupported;
      const field = path.slice(1) as keyof typeof FIELD_KINDS;
      if (!Object.hasOwn(FIELD_KINDS, field) || seen.has(field))
        return unsupported;

      seen.add(field);
      const after = fieldValue(
        FIELD_KINDS[field],
        readOwn(change, "after"),
        facts.refLabels,
      );
      if (after === null) continue;
      if (
        field === "participantCodexIds" &&
        after.kind === "refs" &&
        after.refs.length > AGENT_APPROVAL_PARTICIPANTS_MAX
      )
        tooManyParticipants = true;
      chars += valueChars(after);
      fields.push({ field, before: null, after });
    }
    // Native は dateOrigin 以外の欄を必ず返す。欠けたカードは開始日などを黙って落とす。
    const missingRequired = Object.keys(FIELD_KINDS).some(
      (field) =>
        field !== "dateOrigin" && !seen.has(field as AgentApprovalFieldName),
    );
    if (missingRequired || fields.length === 0) return unsupported;
    if (tooManyParticipants || chars > AGENT_APPROVAL_CARD_MAX_CHARS)
      return { kind: "refused", reason: "request_too_large" };
    return {
      kind: "card",
      card: {
        layout: "fields",
        toolName: "create_event",
        target: null,
        fields,
      },
    };
  } catch {
    return unsupported;
  }
}
