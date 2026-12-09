import { getPhase, listDetailOverridesByPhase } from "../phaseApi";
import { PhaseVersionConflictError } from "../phaseOcc";
import { usePhaseStore } from "../phaseStore";
import { useDetailRowSave } from "./useDetailValueSave";

export function usePhaseOverrideSave(
  entryId: string,
  phaseId: string,
  definitionId: string,
  initialValue: string | null | undefined,
  initialVersion: number,
) {
  return useDetailRowSave({
    id: `detail-override:${phaseId}:${definitionId}`,
    detachedKey: `codex:${entryId}:override:${phaseId}:${definitionId}`,
    opType: "phase.aggregate",
    initial: {
      value: initialValue ?? null,
      missing: initialValue === undefined,
      version: initialVersion,
    },
    followInitial: true,
    retryOnKeep: false,
    read: async () => {
      await usePhaseStore.getState().loadPhasesForEntry(entryId);
      const phase = await getPhase(phaseId);
      if (phase?.entryId !== entryId)
        throw new PhaseVersionConflictError(phaseId);
      const row = (await listDetailOverridesByPhase(phaseId)).find(
        (override) => override.definitionId === definitionId,
      );
      // store の再読込は失敗や別の読込に置き換わっても成功を返す。
      const { phasesByEntry, detailOverrides } = usePhaseStore.getState();
      const loadedPhase = phasesByEntry[entryId]?.find((p) => p.id === phaseId);
      const loadedRow = detailOverrides[phaseId]?.find(
        (r) => r.definitionId === definitionId,
      );
      if (
        loadedPhase?.version !== phase.version ||
        loadedRow?.value !== row?.value
      )
        throw new PhaseVersionConflictError(phaseId);
      return {
        value: row?.value ?? null,
        missing: !row,
        version: phase.version,
      };
    },
    write: async (value, version) => {
      if (version === null) throw new PhaseVersionConflictError(phaseId);
      await usePhaseStore
        .getState()
        .upsertDetailOverride(phaseId, definitionId, value, {
          baseVersion: version,
          throwOnConflict: true,
        });
      const { phasesByEntry, detailOverrides } = usePhaseStore.getState();
      const phase = phasesByEntry[entryId]?.find((p) => p.id === phaseId);
      const row = detailOverrides[phaseId]?.find(
        (r) => r.definitionId === definitionId,
      );
      if (!phase || row?.value !== value)
        throw new PhaseVersionConflictError(phaseId);
      return { value: row.value, version: phase.version };
    },
    isConflict: (error) => error instanceof PhaseVersionConflictError,
    normalize: (value) => value,
  });
}
