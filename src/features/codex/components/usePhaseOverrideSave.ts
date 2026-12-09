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
      const savedVersion = usePhaseStore
        .getState()
        .phasesByEntry[entryId]?.find((phase) => phase.id === phaseId)?.version;
      if (savedVersion !== undefined && savedVersion > version)
        return { value, version: savedVersion };
      const phase = await getPhase(phaseId);
      if (phase?.entryId !== entryId)
        throw new PhaseVersionConflictError(phaseId);
      return { value, version: phase.version };
    },
    isConflict: (error) => error instanceof PhaseVersionConflictError,
    normalize: (value) => value,
  });
}
