/** ゴミ箱の段階の控え。項目の削除時は削除の応答から作る。 */
import { debugLog, errorDetail } from "@/lib/debugLog";
import {
  listDetailOverridesByPhaseIds,
  listPhasesByEntry,
} from "@/features/codex/phaseApi";
import type { TrashCodexPhasePayload } from "./types";

export type CodexPhaseSnapshot = TrashCodexPhasePayload[] | "unreadable";

export async function readCodexPhasesForTrash(
  entryId: string,
): Promise<CodexPhaseSnapshot> {
  try {
    const phases = await listPhasesByEntry(entryId);
    if (phases.length === 0) return [];
    const overrides = await listDetailOverridesByPhaseIds(
      phases.map((phase) => phase.id),
    );
    const valuesByPhase = new Map<
      string,
      TrashCodexPhasePayload["detailOverrides"]
    >();
    for (const override of overrides) {
      const values = valuesByPhase.get(override.phaseId) ?? [];
      values.push({
        definitionId: override.definitionId,
        value: override.value ?? null,
      });
      valuesByPhase.set(override.phaseId, values);
    }
    // 行は全列をそのまま写す（列が足されても黙って落とさない）。
    return phases.map((phase) => ({
      ...phase,
      detailOverrides: valuesByPhase.get(phase.id) ?? [],
    }));
  } catch (e) {
    debugLog.warn("TrashBin", "codex phase read failed", errorDetail(e));
    return "unreadable";
  }
}
