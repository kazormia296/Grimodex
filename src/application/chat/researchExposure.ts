import type { CheckpointExposureItem } from "@/../electron/shared/agentRunCheckpointWire";
import {
  MAX_APPLIED_PHASES,
  MAX_EXPOSURE_ITEMS,
} from "@/../electron/shared/agentRunLimits";
import {
  AGENT_RUN_TOOL_EXPOSURE,
  type AgentRunToolExposure,
} from "@/../electron/shared/agentRunToolExposure";

function isVersion(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** 子のまとめに残った参照を区別できないため、読んだ全件を照合対象にする。 */
export function createResearchExposureUnion(
  table: Readonly<
    Record<string, AgentRunToolExposure>
  > = AGENT_RUN_TOOL_EXPOSURE,
) {
  const items = new Map<string, CheckpointExposureItem>();
  let incomplete = false;

  function kindOf(name: string) {
    return Object.hasOwn(table, name) ? table[name] : undefined;
  }

  function merge(item: CheckpointExposureItem) {
    const { entryId, entryVersion, released, appliedPhases } = item;
    const previous = items.get(entryId);
    if (
      !isVersion(entryVersion) ||
      !Array.isArray(appliedPhases) ||
      (previous &&
        (previous.entryVersion !== entryVersion ||
          previous.released !== released))
    )
      return false;

    const phases = new Map(
      previous?.appliedPhases.map((phase) => [phase.phaseId, phase]),
    );
    for (const { phaseId, phaseVersion } of appliedPhases) {
      const prior = phases.get(phaseId);
      if (
        !isVersion(phaseVersion) ||
        (prior && prior.phaseVersion !== phaseVersion)
      )
        return false;
      phases.set(phaseId, { phaseId, phaseVersion });
      if (phases.size > MAX_APPLIED_PHASES) return false;
    }
    items.set(entryId, {
      entryId,
      entryVersion,
      released,
      appliedPhases: [...phases.values()],
    });
    return items.size <= MAX_EXPOSURE_ITEMS;
  }

  return {
    needsExposure: (name: string) => kindOf(name) === "codex",
    add(
      name: string,
      result: { exposure?: readonly CheckpointExposureItem[]; error?: string },
    ) {
      if (incomplete) return;
      const kind = kindOf(name);
      if (kind === "none") return;
      incomplete =
        kind !== "codex" ||
        !!result.error ||
        !Array.isArray(result.exposure) ||
        !result.exposure.every(merge);
    },
    finish() {
      return incomplete ? {} : { exposure: [...items.values()] };
    },
  };
}
