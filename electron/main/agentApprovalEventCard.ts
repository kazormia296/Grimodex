import type {
  AgentApprovalFieldChange,
  AgentApprovalFieldName,
  AgentApprovalValue,
} from "../shared/agentApprovalWire.js";
import {
  AGENT_APPROVAL_CARD_MAX_CHARS,
  valueChars,
  type AgentApprovalCardResult,
  type AgentApprovalRefLabels,
} from "./agentApprovalCard.js";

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
} as const satisfies Partial<
  Record<AgentApprovalFieldName, AgentApprovalValue["kind"]>
>;

export interface AgentApprovalEventCardFacts {
  readonly eventId: string;
  readonly preview: unknown;
  readonly refLabels: AgentApprovalRefLabels;
}

export function readObject(value: unknown): object {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a preview object");
  const prototype: unknown = Object.getPrototypeOf(value);
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    Object.hasOwn(value, "__proto__")
  )
    throw new Error("Unsupported preview object");
  return value;
}

export function readOwn(value: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(value, key);
  if (property && Object.hasOwn(property, "value")) return property.value;
  if (property || key in value) throw new Error("Unsupported preview property");
  return undefined;
}

function validateEventIds(fields: unknown, eventId: string): void {
  if (fields === undefined) return;
  if (!Array.isArray(fields)) throw new Error("Expected preview field list");
  for (let index = 0; index < fields.length; index++) {
    const id = readOwn(readObject(readOwn(fields, index)), "eventId");
    if (id !== undefined && id !== eventId)
      throw new Error("Mismatched preview event ID");
  }
}

function fieldValue(
  kind: (typeof FIELD_KINDS)[keyof typeof FIELD_KINDS],
  value: unknown,
  refLabels: AgentApprovalRefLabels,
): AgentApprovalValue | null {
  if (value === null) return null;
  if (kind === "number") {
    if (typeof value === "number" && Number.isSafeInteger(value))
      return { kind, value };
  } else if (typeof value === "string") {
    if (kind === "text") return { kind, text: value };
    if (value === "") return null;
    return { kind, refs: [{ id: value, label: refLabels.get(value) ?? null }] };
  }
  throw new Error("Unsupported preview field value");
}

export function buildAgentApprovalEventUpdateCard(
  facts: AgentApprovalEventCardFacts,
): AgentApprovalCardResult {
  const unsupported = { kind: "refused", reason: "input_unsupported" } as const;
  try {
    const { eventId, refLabels } = facts;
    const preview = readObject(facts.preview);
    const classification = readOwn(preview, "classification");
    if (
      readOwn(preview, "status") !== "preview" ||
      (classification !== "allow" && classification !== "needs-approval")
    )
      return unsupported;

    const approvalFields = readOwn(preview, "approvalFields");
    validateEventIds(approvalFields, eventId);
    validateEventIds(readOwn(preview, "touchedFields"), eventId);
    const label = readOwn(preview, "eventTitle");
    if (label !== null && typeof label !== "string") return unsupported;

    const planned = readObject(readOwn(preview, "plannedState"));
    const plannedFields = readOwn(planned, "fields");
    if (!Array.isArray(plannedFields) || plannedFields.length === 0)
      return unsupported;

    const fields: AgentApprovalFieldChange[] = [];
    const seen = new Set<AgentApprovalFieldName>();
    let chars = label?.length ?? 0;
    for (let index = 0; index < plannedFields.length; index++) {
      const change = readObject(readOwn(plannedFields, index));
      const path = readOwn(change, "path");
      if (typeof path !== "string" || !path.startsWith("/")) return unsupported;
      const field = path.slice(1) as keyof typeof FIELD_KINDS;
      if (!Object.hasOwn(FIELD_KINDS, field) || seen.has(field))
        return unsupported;

      seen.add(field);
      const kind = FIELD_KINDS[field];
      const before = fieldValue(kind, readOwn(change, "before"), refLabels);
      const after = fieldValue(kind, readOwn(change, "after"), refLabels);
      chars += valueChars(before) + valueChars(after);
      fields.push({ field, before, after });
    }
    // 空の一覧は全欄が AI。欠落・判別不能な一覧では全欄を保護側に示す。
    let approvalPaths: Set<string> | undefined;
    if (Array.isArray(approvalFields)) {
      approvalPaths = new Set<string>();
      const displayedPaths = new Set(fields.map(({ field }) => `/${field}`));
      for (let index = 0; index < approvalFields.length; index++) {
        const field = readObject(readOwn(approvalFields, index));
        const path = readOwn(field, "path");
        if (
          (classification === "needs-approval" &&
            readOwn(field, "eventId") !== eventId) ||
          typeof path !== "string" ||
          !displayedPaths.has(path)
        ) {
          approvalPaths = undefined;
          break;
        }
        approvalPaths.add(path);
      }
    }
    if (classification === "needs-approval" && !approvalPaths?.size)
      return unsupported;
    if (chars > AGENT_APPROVAL_CARD_MAX_CHARS)
      return { kind: "refused", reason: "request_too_large" };
    return {
      kind: "card",
      card: {
        layout: "fields",
        toolName: "update_event",
        target: { id: eventId, label },
        fields: fields.map((change) => ({
          ...change,
          owner:
            approvalPaths && !approvalPaths.has(`/${change.field}`)
              ? "ai"
              : "protected",
        })),
      },
    };
  } catch {
    return unsupported;
  }
}
