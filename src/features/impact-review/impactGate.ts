import { canIncludeResolvedCodexContext } from "@/features/codex/context/codexVisibilityPolicy";
import { sameDiffText } from "./diff";
import type { CodexSnapshot } from "./diff";

/** 基準の欄を定義の番号で照らし、欄名を今の欄名にする。番号の無い欄は今の値と同じ時だけ残す。 */
function alignDetails(
  details: CodexSnapshot["details"],
  now: CodexSnapshot["details"],
  includedDetails: ReadonlyMap<string, string>,
): CodexSnapshot["details"] {
  const values = new Map(now.map((d) => [d.name, d.value]));
  return details.flatMap((d) => {
    if (d.definitionId === undefined) {
      return sameDiffText(d.value, values.get(d.name) ?? "") ? [d] : [];
    }
    const name = includedDetails.get(d.definitionId);
    return name === undefined ? [] : [{ ...d, name }];
  });
}

export function lacksDefinitionIds(baseline: CodexSnapshot | null): boolean {
  return [
    ...(baseline?.details ?? []),
    ...(baseline?.phases ?? []).flatMap((phase) => phase.details),
  ].some((detail) => detail.definitionId === undefined);
}

export type ImpactGateReason = "restricted-phase" | "context-mode";

export function currentHasRestrictedPhases(
  snapshot: Pick<CodexSnapshot, "restrictedPhaseIds">,
  hasRestrictedPhases?: boolean,
): boolean {
  return hasRestrictedPhases || (snapshot.restrictedPhaseIds ?? []).length > 0;
}

export function phaseIds(snapshot: CodexSnapshot): Set<string> {
  return new Set(
    snapshot.allPhaseIds ??
      snapshot.phases?.map((phase) => phase.phaseId) ??
      [],
  );
}

export function effectiveRestrictedPhaseIds(
  baseline: CodexSnapshot | null,
  snapshot: CodexSnapshot,
): Set<string> {
  const currentPhaseIds = phaseIds(snapshot);
  const visibleDeletedPhaseIds = new Set(
    baseline?.visibleDeletedPhaseIds ?? [],
  );
  const effective = new Set(snapshot.restrictedPhaseIds ?? []);

  for (const phaseId of baseline?.restrictedPhaseIds ?? []) {
    if (!currentPhaseIds.has(phaseId)) effective.add(phaseId);
  }
  for (const phase of baseline?.phases ?? []) {
    if (
      !currentPhaseIds.has(phase.phaseId) &&
      !visibleDeletedPhaseIds.has(phase.phaseId)
    ) {
      effective.add(phase.phaseId);
    }
  }
  return effective;
}

export function redactRestrictedPhases(
  snapshot: CodexSnapshot,
  restrictedPhaseIds: ReadonlySet<string>,
): CodexSnapshot;
export function redactRestrictedPhases(
  snapshot: CodexSnapshot | null,
  restrictedPhaseIds: ReadonlySet<string>,
): CodexSnapshot | null;
export function redactRestrictedPhases(
  snapshot: CodexSnapshot | null,
  restrictedPhaseIds: ReadonlySet<string>,
): CodexSnapshot | null {
  if (!snapshot || restrictedPhaseIds.size === 0) return snapshot;
  return {
    ...snapshot,
    phases: (snapshot.phases ?? []).filter(
      (phase) => !restrictedPhaseIds.has(phase.phaseId),
    ),
  };
}

export function impactDiffSnapshots(
  baseline: CodexSnapshot | null,
  snapshot: CodexSnapshot,
  restrictedPhaseIds: ReadonlySet<string>,
  includedDetails: ReadonlyMap<string, string>,
) {
  const select = (source: CodexSnapshot): CodexSnapshot => {
    const visible = redactRestrictedPhases(source, restrictedPhaseIds)!;
    const included = (detail: CodexSnapshot["details"][number]) =>
      detail.definitionId !== undefined &&
      includedDetails.has(detail.definitionId);
    return {
      ...visible,
      details: visible.details.filter(included),
      phases: visible.phases?.map((phase) => ({
        ...phase,
        details: phase.details.filter(included),
      })),
    };
  };
  const safeSnapshot = select(snapshot);
  const safeBaseline = baseline
    ? (() => {
        const selected = redactRestrictedPhases(baseline, restrictedPhaseIds)!;
        return {
          ...selected,
          details: alignDetails(
            selected.details,
            safeSnapshot.details,
            includedDetails,
          ),
          phases: selected.phases?.map((phase) => ({
            ...phase,
            details: alignDetails(
              phase.details,
              safeSnapshot.phases?.find(
                (item) => item.phaseId === phase.phaseId,
              )?.details ?? [],
              includedDetails,
            ),
          })),
        };
      })()
    : null;
  return { safeBaseline, safeSnapshot };
}

export function evaluateImpactGate(input: {
  contextMode: string | undefined;
  currentHasRestrictedPhases: boolean;
}): { currentHasRestrictedPhases: boolean; reason: ImpactGateReason | null } {
  if (input.currentHasRestrictedPhases) {
    return {
      currentHasRestrictedPhases: input.currentHasRestrictedPhases,
      reason: "restricted-phase",
    };
  }
  if (
    !canIncludeResolvedCodexContext(
      input.contextMode as string,
      "current-mention",
    )
  ) {
    return {
      currentHasRestrictedPhases: input.currentHasRestrictedPhases,
      reason: "context-mode",
    };
  }
  return {
    currentHasRestrictedPhases: input.currentHasRestrictedPhases,
    reason: null,
  };
}
