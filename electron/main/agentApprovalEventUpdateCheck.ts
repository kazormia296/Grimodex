import type { AgentApprovalCard } from "../shared/agentApprovalWire.js";
import { buildAgentEventUpdateHumanApproval } from "./agentEventUpdateHumanApproval.js";

export function agentApprovalCardFieldNames(
  card: AgentApprovalCard,
): readonly string[] | null {
  return card.layout === "fields"
    ? card.fields.map(({ field }) => field)
    : null;
}

function own(object: unknown, key: string): unknown {
  if (!object || typeof object !== "object" || Array.isArray(object))
    return undefined;
  return Object.getOwnPropertyDescriptor(object, key)?.value;
}

function fieldMap(fields: unknown, key: "eventId" | "after") {
  if (!Array.isArray(fields)) return null;
  const values = new Map<string, unknown>();
  for (const field of fields) {
    const path = own(field, "path");
    const value = own(field, key);
    if (
      typeof path !== "string" ||
      !path.startsWith("/") ||
      path.length < 2 ||
      values.has(path) ||
      (key === "eventId"
        ? typeof value !== "string" || !value
        : value !== null &&
          typeof value !== "string" &&
          !Number.isSafeInteger(value))
    )
      return null;
    values.set(path, value);
  }
  return values;
}

function sameFields(
  shown: unknown,
  current: unknown,
  key: "eventId" | "after",
) {
  const before = fieldMap(shown, key);
  const now = fieldMap(current, key);
  if (!before || !now || before.size !== now.size) return false;
  for (const [path, value] of before) {
    if (now.get(path) !== value) return false;
  }
  return true;
}

export function checkAgentEventUpdateApproval(input: {
  shownPreview: unknown;
  currentPreview: unknown;
  shownFields: readonly string[] | null;
  projectId: string;
  eventId: unknown;
  approvalId: string;
  toolCallId: string;
  approvedAt: number;
}): ReturnType<typeof buildAgentEventUpdateHumanApproval> {
  const refused = { kind: "refused" } as const;
  try {
    const {
      shownPreview: shown,
      currentPreview: current,
      shownFields,
      eventId,
    } = input;
    if (
      typeof eventId !== "string" ||
      !eventId ||
      shownFields === null ||
      own(shown, "status") !== "preview" ||
      own(current, "status") !== "preview" ||
      own(shown, "classification") !== own(current, "classification") ||
      own(shown, "eventVersion") !== own(current, "eventVersion") ||
      own(shown, "eventFingerprint") !== own(current, "eventFingerprint") ||
      !sameFields(
        own(shown, "approvalFields"),
        own(current, "approvalFields"),
        "eventId",
      ) ||
      !sameFields(
        own(shown, "touchedFields"),
        own(current, "touchedFields"),
        "eventId",
      ) ||
      // 仮の開始日など、版と指紋に含まれない保存値も照合する。
      !sameFields(
        own(own(shown, "plannedState"), "fields"),
        own(own(current, "plannedState"), "fields"),
        "after",
      )
    )
      return refused;
    return buildAgentEventUpdateHumanApproval({
      projectId: input.projectId,
      eventId,
      approvalId: input.approvalId,
      toolCallId: input.toolCallId,
      approvedAt: input.approvedAt,
      preview: current,
      shownFields,
    });
  } catch {
    return refused;
  }
}
