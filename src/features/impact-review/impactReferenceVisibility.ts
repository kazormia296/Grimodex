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
  const fields = [baseline, current].flatMap((snapshot) =>
    snapshot
      ? [
          ...snapshot.details.map((detail) => ({ phaseId: null, detail })),
          ...(snapshot.phases ?? []).flatMap(({ phaseId, details }) =>
            details.map((detail) => ({ phaseId, detail })),
          ),
        ]
      : [],
  );
  const referenceIds = [
    ...new Set(
      fields
        .filter(({ detail }) => detail.fieldType === "codex_reference")
        .map(({ detail }) => detail.value),
    ),
  ];
  const visibleReferences = await resolveVisibleImpactReferences(
    projectId,
    referenceIds,
  );
  const fieldKey = (phaseId: string | null, name: string) =>
    JSON.stringify([phaseId, name]);
  const blocked = new Set<string>();
  for (const { phaseId, detail } of fields) {
    // An old baseline without field types cannot prove a value was plain text.
    const safe =
      detail.fieldType === "codex_reference"
        ? visibleReferences.has(detail.value)
        : detail.fieldType === "text" || detail.fieldType === "dropdown";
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
