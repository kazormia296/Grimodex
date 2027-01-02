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

function readForDisplay<T>(read: () => T, strict = false): T | undefined {
  try {
    return read();
  } catch (error) {
    if (strict) throw error;
    return undefined;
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

    const label = readOwn(preview, "eventTitle");
    if (label !== null && typeof label !== "string") return unsupported;

    const planned = readObject(readOwn(preview, "plannedState"));
    const plannedFields = readOwn(planned, "fields");
    if (!Array.isArray(plannedFields) || plannedFields.length === 0)
      return unsupported;

    const fields: AgentApprovalFieldChange[] = [];
    const displayedPaths = new Set<string>();
    let chars = label?.length ?? 0;
    for (let index = 0; index < plannedFields.length; index++) {
      const change = readObject(readOwn(plannedFields, index));
      const path = readOwn(change, "path");
      if (typeof path !== "string" || !path.startsWith("/")) return unsupported;
      const field = path.slice(1) as keyof typeof FIELD_KINDS;
      if (!Object.hasOwn(FIELD_KINDS, field) || displayedPaths.has(path))
        return unsupported;

      displayedPaths.add(path);
      const kind = FIELD_KINDS[field];
      const before = fieldValue(kind, readOwn(change, "before"), refLabels);
      const after = fieldValue(kind, readOwn(change, "after"), refLabels);
      chars += valueChars(before) + valueChars(after);
      fields.push({ field, before, after });
    }
    // 日付の補修など、変更予定にあっても触る欄にないものは保護側に示す。
    const needsApproval = classification === "needs-approval";
    const pathsFor = (key: "approvalFields" | "touchedFields") => {
      const list = readForDisplay(() => readOwn(preview, key), needsApproval);
      if (list === undefined) return;
      if (!Array.isArray(list)) {
        if (needsApproval) throw new Error("Expected preview field list");
        return;
      }
      const paths = new Set<string>();
      let readable = true;
      for (let index = 0; index < list.length; index++) {
        const entry = readForDisplay(() => {
          const field = readObject(readOwn(list, index));
          return { field, id: readOwn(field, "eventId") };
        }, needsApproval);
        if (entry?.id !== undefined && entry.id !== eventId)
          throw new Error("Mismatched preview event ID");
        const path =
          entry && readForDisplay(() => readOwn(entry.field, "path"));
        if (
          (needsApproval &&
            key === "approvalFields" &&
            entry?.id !== eventId) ||
          typeof path !== "string" ||
          !displayedPaths.has(path)
        ) {
          // 一覧が読めなくても、後続のイベント ID の不一致は拒否する。
          readable = false;
        } else {
          paths.add(path);
        }
      }
      return readable ? paths : undefined;
    };
    const approvalPaths = pathsFor("approvalFields");
    const touchedPaths = pathsFor("touchedFields");
    if (needsApproval && !approvalPaths?.size) return unsupported;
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
            approvalPaths &&
            !approvalPaths.has(`/${change.field}`) &&
            touchedPaths?.has(`/${change.field}`)
              ? "ai"
              : "protected",
        })),
      },
    };
  } catch {
    return unsupported;
  }
}
