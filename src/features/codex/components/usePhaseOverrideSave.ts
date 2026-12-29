import type { CodexDetailDefinition } from "../detailApi";
import { getPhase, listDetailOverridesByPhase } from "../phaseApi";
import { PhaseVersionConflictError } from "../phaseOcc";
import { usePhaseStore } from "../phaseStore";
import { useDetailRowSave } from "./useDetailValueSave";

export function usePhaseOverrideSave(
  entryId: string,
  phaseId: string,
  definition: CodexDetailDefinition,
  initialValue: string | null | undefined,
  initialVersion: number,
) {
  const definitionId = definition.id;
  const refreshStore = () =>
    usePhaseStore
      .getState()
      .loadPhasesForEntry(entryId)
      .catch(() => {});
  const readDb = async () => {
    const phase = await getPhase(phaseId);
    if (phase?.entryId !== entryId)
      throw new PhaseVersionConflictError(phaseId);
    const row = (await listDetailOverridesByPhase(phaseId)).find(
      (override) => override.definitionId === definitionId,
    );
    return { value: row?.value ?? null, missing: !row, version: phase.version };
  };

  return useDetailRowSave({
    entryId,
    definition,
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
    isPhaseRemoved: () => {
      const phases = usePhaseStore.getState().phasesByEntry[entryId];
      return phases?.every((phase) => phase.id !== phaseId) ?? false;
    },
    // 比較で一覧を差し替えると、削除された段階の下書きまで外れてしまう。
    readForComparison: readDb,
    read: async () => {
      await refreshStore();
      return readDb();
    },
    write: async (value, version, baseValue, opts) => {
      if (version === null) throw new PhaseVersionConflictError(phaseId);
      try {
        await usePhaseStore
          .getState()
          .upsertDetailOverride(phaseId, definitionId, value, {
            baseVersion: version,
            throwOnConflict: true,
            expectedValue: baseValue,
            ...opts,
          });
      } catch (error) {
        if (!(error instanceof PhaseVersionConflictError)) throw error;
        const latest = await readDb().catch(() => null);
        if (!latest || latest.value !== value || latest.version <= version)
          throw error;
        await refreshStore();
        return latest;
      }
      // patchPhaseAggregate は基準版 + 1 を保証し、store の同期は
      // upsertDetailOverride 自身が行う。
      return { value, version: version + 1 };
    },
    isConflict: (error) => error instanceof PhaseVersionConflictError,
    normalize: (value) => value,
  });
}
