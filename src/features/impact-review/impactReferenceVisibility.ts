import { visibleCodexForAi } from "@/features/codex/context/codexHiddenFromAi";
import type { CodexSnapshot, CodexSnapshotDetail } from "./diff";

export async function resolveVisibleImpactReferences(
  projectId: string,
  referenceIds: readonly string[],
): Promise<Set<string>> {
  if (referenceIds.length === 0) return new Set();
  const { ids, suppressed } = await visibleCodexForAi(referenceIds, {
    projectId,
  });
  return new Set(ids.filter((id) => !suppressed.has(id)));
}

export async function filterImpactReferenceDetails(
  projectId: string,
  baseline: CodexSnapshot | null,
  current: CodexSnapshot,
) {
  const fieldKey = (phaseId: string | null, name: string) =>
    JSON.stringify([phaseId, name]);
  const snapshotFields = (snapshot: CodexSnapshot) => [
    ...snapshot.details.map((detail) => ({ phaseId: null, detail })),
    ...(snapshot.phases ?? []).flatMap(({ phaseId, details }) =>
      details.map((detail) => ({ phaseId, detail })),
    ),
  ];
  // A baseline saved before field types were recorded has none. The definition of a field keeps its type, so the
  // current snapshot's type for the same field (same Phase scope and name) tells what the old value was. A field
  // the current snapshot no longer has cannot be proven to be plain text, so it stays blocked (fail closed).
  const currentTypes = new Map<string, string | undefined>(
    snapshotFields(current).map(({ phaseId, detail }) => [
      fieldKey(phaseId, detail.name),
      detail.fieldType,
    ]),
  );
  const fields = [
    ...(baseline
      ? snapshotFields(baseline).map(({ phaseId, detail }) => ({
          phaseId,
          detail,
          fieldType:
            detail.fieldType ??
            currentTypes.get(fieldKey(phaseId, detail.name)),
        }))
      : []),
    ...snapshotFields(current).map(({ phaseId, detail }) => ({
      phaseId,
      detail,
      fieldType: detail.fieldType,
    })),
  ];
  const referenceIds = [
    ...new Set(
      fields
        .filter(({ fieldType }) => fieldType === "codex_reference")
        .map(({ detail }) => detail.value),
    ),
  ];
  const visibleReferences = await resolveVisibleImpactReferences(
    projectId,
    referenceIds,
  );
  const blocked = new Set<string>();
  for (const { phaseId, detail, fieldType } of fields) {
    // A value without a provable type could be a reference id, so it is not sent.
    const safe =
      fieldType === "codex_reference"
        ? visibleReferences.has(detail.value)
        : fieldType === "text" || fieldType === "dropdown";
    if (!safe) blocked.add(fieldKey(phaseId, detail.name));
  }

  const filterDetails = (
    details: CodexSnapshotDetail[],
    phaseId: string | null,
  ) => details.filter(({ name }) => !blocked.has(fieldKey(phaseId, name)));
  const filterSnapshot = (snapshot: CodexSnapshot): CodexSnapshot => ({
    ...snapshot,
    details: filterDetails(snapshot.details, null),
    phases: snapshot.phases?.map((phase) => ({
      ...phase,
      details: filterDetails(phase.details, phase.phaseId),
    })),
  });
  return {
    baseline: baseline ? filterSnapshot(baseline) : null,
    current: filterSnapshot(current),
    referenceIds,
    visibleReferences,
  };
}
