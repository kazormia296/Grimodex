import { invoke } from "@/lib/tauri";

export const NARRATIVE_STRUCTURE_HEALTH_LIST_COMMAND =
  "narrative_structure_health_list";
export const STRUCTURE_HEALTH_LIST_PAGE_SIZE = 200;

export type StructureHealthDisposition =
  | "snoozed"
  | "confirmed"
  | "dismissed"
  | null;

export interface StructureHealthFindingView {
  readonly findingId: string;
  readonly kind: string;
  readonly subjectKind: string;
  readonly subjectId: string | null;
  readonly otherRuleId: string | null;
  readonly state: string;
  readonly version: number;
  readonly disposition: StructureHealthDisposition;
  readonly snoozedUntilMs: number | null;
  readonly relatedEntryIds: readonly string[];
}

export interface StructureHealthListView {
  readonly lineage: string;
  readonly uncheckedEntryCount: number;
  readonly relatedComplete: boolean;
  readonly unrecordedCount: number;
  readonly findings: readonly StructureHealthFindingView[];
  readonly nextCursor: string | null;
}

const FINDING_ID_PATTERN = /^[0-9a-f]{64}$/u;
const FAILURE_MESSAGE = "Could not read structure health list.";

export async function readStructureHealthList(input: {
  projectId: string;
  after?: string | null;
}): Promise<StructureHealthListView> {
  const payload: { projectId: string; limit: number; after?: string } = {
    projectId: input.projectId,
    limit: STRUCTURE_HEALTH_LIST_PAGE_SIZE,
  };
  if (input.after !== undefined && input.after !== null) {
    payload.after = input.after;
  }

  try {
    // IPC の契約（requireStructureHealthListPayload）は引数を { payload } の形で受け取る。
    const raw = await invoke<unknown>(NARRATIVE_STRUCTURE_HEALTH_LIST_COMMAND, {
      payload,
    });
    return parseStructureHealthList(raw);
  } catch {
    throw new Error(FAILURE_MESSAGE);
  }
}

function parseStructureHealthList(raw: unknown): StructureHealthListView {
  if (!isRecord(raw) || !Array.isArray(raw.findings)) throw malformed();
  if (
    typeof raw.lineage !== "string" ||
    !isNonNegativeSafeInteger(raw.uncheckedEntryCount) ||
    typeof raw.relatedComplete !== "boolean" ||
    !isNonNegativeSafeInteger(raw.unrecordedCount) ||
    (raw.nextCursor !== null && typeof raw.nextCursor !== "string")
  ) {
    throw malformed();
  }

  return {
    lineage: raw.lineage,
    uncheckedEntryCount: raw.uncheckedEntryCount,
    relatedComplete: raw.relatedComplete,
    unrecordedCount: raw.unrecordedCount,
    findings: raw.findings.map(parseFinding),
    nextCursor: raw.nextCursor,
  };
}

function parseFinding(value: unknown): StructureHealthFindingView {
  if (!isRecord(value)) throw malformed();
  if (
    typeof value.findingId !== "string" ||
    !FINDING_ID_PATTERN.test(value.findingId) ||
    typeof value.kind !== "string" ||
    typeof value.subjectKind !== "string" ||
    (value.subjectId !== null && typeof value.subjectId !== "string") ||
    (value.otherRuleId !== null && typeof value.otherRuleId !== "string") ||
    typeof value.state !== "string" ||
    !isSafeInteger(value.version) ||
    !isDisposition(value.disposition) ||
    (value.snoozedUntilMs !== null && !isSafeInteger(value.snoozedUntilMs)) ||
    !Array.isArray(value.relatedEntryIds) ||
    !value.relatedEntryIds.every((id) => typeof id === "string")
  ) {
    throw malformed();
  }

  return {
    findingId: value.findingId,
    kind: value.kind,
    subjectKind: value.subjectKind,
    subjectId: value.subjectId,
    otherRuleId: value.otherRuleId,
    state: value.state,
    version: value.version,
    disposition: value.disposition,
    snoozedUntilMs: value.snoozedUntilMs,
    relatedEntryIds: value.relatedEntryIds as string[],
  };
}

function isDisposition(value: unknown): value is StructureHealthDisposition {
  return (
    value === null ||
    value === "snoozed" ||
    value === "confirmed" ||
    value === "dismissed"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 0;
}

function isSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

function malformed(): Error {
  return new Error(FAILURE_MESSAGE);
}
