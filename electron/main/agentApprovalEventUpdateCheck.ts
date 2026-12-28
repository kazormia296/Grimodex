import type { AgentApprovalCard } from "../shared/agentApprovalWire.js";
import { readObject } from "./agentApprovalEventCard.js";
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
    const { shownFields, eventId } = input;
    const shown = readObject(input.shownPreview);
    const current = readObject(input.currentPreview);
    const classification = own(shown, "classification");
    const eventVersion = own(shown, "eventVersion");
    const eventFingerprint = own(shown, "eventFingerprint");
    const approvalFields = own(current, "approvalFields");
    const touchedFields = own(current, "touchedFields");
    if (
      typeof eventId !== "string" ||
      !eventId ||
      shownFields === null ||
      own(shown, "status") !== "preview" ||
      own(current, "status") !== "preview" ||
      classification !== own(current, "classification") ||
      eventVersion !== own(current, "eventVersion") ||
      eventFingerprint !== own(current, "eventFingerprint") ||
      !sameFields(own(shown, "approvalFields"), approvalFields, "eventId") ||
      !sameFields(own(shown, "touchedFields"), touchedFields, "eventId") ||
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
      // 版と指紋はカードに固定し、照合済みの欄は従来どおり再読込の順にする。
      preview: {
        status: "preview",
        classification,
        eventVersion,
        eventFingerprint,
        approvalFields,
        touchedFields,
      },
      shownFields,
    });
  } catch {
    return refused;
  }
}
