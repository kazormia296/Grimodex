import type { AgentEventUpdateApproval } from "../shared/humanApprovalGuard.js";

interface AgentEventUpdateHumanApprovalFacts {
  readonly projectId: string;
  readonly eventId: string;
  readonly approvalId: string;
  readonly toolCallId: string;
  readonly approvedAt: number;
  readonly preview: unknown;
  readonly shownFields: readonly string[];
}

type AgentEventUpdateHumanApprovalResult =
  | { kind: "not-required" }
  | { kind: "approval"; approval: AgentEventUpdateApproval }
  | { kind: "refused" };

function readObject(value: unknown): object {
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

function readOwn(value: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(value, key);
  if (property && Object.hasOwn(property, "value")) return property.value;
  if (property || key in value) throw new Error("Unsupported preview property");
  return undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readPaths(fields: unknown, eventId: string): Set<string> {
  if (!Array.isArray(fields)) throw new Error("Expected preview field list");
  const paths = new Set<string>();
  for (let index = 0; index < fields.length; index++) {
    const field = readObject(readOwn(fields, index));
    const path = readOwn(field, "path");
    if (
      readOwn(field, "eventId") !== eventId ||
      typeof path !== "string" ||
      !path.startsWith("/") ||
      path.length < 2 ||
      paths.has(path)
    )
      throw new Error("Unsupported preview field");
    paths.add(path);
  }
  return paths;
}

export function buildAgentEventUpdateHumanApproval(
  input: AgentEventUpdateHumanApprovalFacts,
): AgentEventUpdateHumanApprovalResult {
  const refused = { kind: "refused" } as const;
  try {
    const facts = readObject(input);
    const preview = readObject(readOwn(facts, "preview"));
    if (readOwn(preview, "status") !== "preview") return refused;
    const classification = readOwn(preview, "classification");
    if (classification !== "allow" && classification !== "needs-approval")
      return refused;

    const projectId = readOwn(facts, "projectId");
    const eventId = readOwn(facts, "eventId");
    const approvalId = readOwn(facts, "approvalId");
    const toolCallId = readOwn(facts, "toolCallId");
    const approvedAt = readOwn(facts, "approvedAt");
    const eventVersion = readOwn(preview, "eventVersion");
    const eventFingerprint = readOwn(preview, "eventFingerprint");
    if (
      !isNonEmptyString(projectId) ||
      !isNonEmptyString(eventId) ||
      !isNonEmptyString(approvalId) ||
      !isNonEmptyString(toolCallId) ||
      !isNonNegativeInteger(approvedAt) ||
      !isNonNegativeInteger(eventVersion) ||
      !isNonEmptyString(eventFingerprint)
    )
      return refused;

    const required = readPaths(readOwn(preview, "approvalFields"), eventId);
    const touched = readPaths(readOwn(preview, "touchedFields"), eventId);
    const shownFields = readOwn(facts, "shownFields");
    if (!Array.isArray(shownFields)) return refused;
    const shown = new Set<string>();
    for (let index = 0; index < shownFields.length; index++) {
      const field = readOwn(shownFields, index);
      if (!isNonEmptyString(field) || field.includes("/")) return refused;
      const path = `/${field}`;
      if (shown.has(path)) return refused;
      shown.add(path);
    }
    if (classification === "allow")
      return required.size === 0 ? { kind: "not-required" } : refused;
    if (required.size === 0) return refused;

    const approvedPaths: AgentEventUpdateApproval["approvedPaths"] = [];
    for (const path of required) {
      if (!shown.has(path) || !touched.has(path)) return refused;
      approvedPaths.push({ eventId, path });
    }
    return {
      kind: "approval",
      approval: {
        approvalId,
        operation: "event.update",
        projectId,
        eventId,
        approvedPaths,
        eventVersion,
        eventFingerprint,
        toolCallId,
        approvedAt,
      },
    };
  } catch {
    return refused;
  }
}
