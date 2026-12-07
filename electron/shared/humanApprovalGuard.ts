export const HUMAN_APPROVAL_KEY = "humanApproval";
export const MAIN_EVENT_UPDATE_APPROVAL_SIDECAR = Symbol(
  "grimodex.eventUpdateApproval.sidecar",
);

export interface AgentEventUpdateApproval {
  approvalId: string;
  operation: "event.update";
  projectId: string;
  eventId: string;
  approvedPaths: { eventId: string; path: string }[];
  eventVersion: number;
  eventFingerprint: string;
  toolCallId: string;
  approvedAt: number;
}

const invalidRequest = "IPC_INVALID_REQUEST: Unsupported request fields";

export function assertNoHumanApprovalKey(payload: unknown): void {
  if (
    payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    Object.hasOwn(payload, HUMAN_APPROVAL_KEY)
  )
    throw new Error(invalidRequest);
}

export function assertNoHumanApprovalInRequest(args: unknown): void {
  if (args === null || typeof args !== "object") return;
  if (Object.hasOwn(args, HUMAN_APPROVAL_KEY)) throw new Error(invalidRequest);
  const payload = Object.getOwnPropertyDescriptor(args, "payload");
  if (!payload) return;
  if (!Object.hasOwn(payload, "value")) throw new Error(invalidRequest);
  assertNoHumanApprovalKey(payload.value);
}

export function attachMainEventUpdateApproval<T extends object>(
  args: T,
  approval: AgentEventUpdateApproval,
): T {
  return Object.defineProperty(args, MAIN_EVENT_UPDATE_APPROVAL_SIDECAR, {
    value: approval,
  });
}

function hasExactDataKeys<K extends string>(
  value: unknown,
  keys: readonly K[],
): value is Record<K, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor !== undefined && Object.hasOwn(descriptor, "value");
    })
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isEventUpdateApproval(
  value: unknown,
  projectId: unknown,
): value is AgentEventUpdateApproval {
  if (
    !hasExactDataKeys(value, [
      "approvalId",
      "operation",
      "projectId",
      "eventId",
      "approvedPaths",
      "eventVersion",
      "eventFingerprint",
      "toolCallId",
      "approvedAt",
    ]) ||
    value.operation !== "event.update" ||
    !isNonEmptyString(value.projectId) ||
    value.projectId !== projectId ||
    !isNonEmptyString(value.approvalId) ||
    !isNonEmptyString(value.eventId) ||
    !isNonEmptyString(value.eventFingerprint) ||
    !isNonEmptyString(value.toolCallId) ||
    !isNonNegativeInteger(value.eventVersion) ||
    !isNonNegativeInteger(value.approvedAt) ||
    !Array.isArray(value.approvedPaths) ||
    value.approvedPaths.length === 0
  )
    return false;

  for (let index = 0; index < value.approvedPaths.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(
      value.approvedPaths,
      index,
    );
    if (!descriptor || !Object.hasOwn(descriptor, "value")) return false;
    const field: unknown = descriptor.value;
    if (
      !hasExactDataKeys(field, ["eventId", "path"]) ||
      !isNonEmptyString(field.eventId) ||
      !isNonEmptyString(field.path)
    )
      return false;
  }
  return true;
}

export function readMainEventUpdateApproval(
  args: object,
  projectId: unknown,
): AgentEventUpdateApproval | undefined {
  const sidecar = Object.getOwnPropertyDescriptor(
    args,
    MAIN_EVENT_UPDATE_APPROVAL_SIDECAR,
  );
  if (!sidecar) return undefined;
  if (!Object.hasOwn(sidecar, "value")) throw new Error(invalidRequest);
  const value: unknown = sidecar.value;
  if (!isEventUpdateApproval(value, projectId)) throw new Error(invalidRequest);
  return value;
}
