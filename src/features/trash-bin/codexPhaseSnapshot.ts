/**
 * ゴミ箱の記録に入れる Codex のフェーズを、削除の「前」に読む（DR-M2R-19 の先行段階）。
 *
 * フェーズ（hidden を含む）は Codex 項目の削除で一緒に消える。記録は削除の後で作るので、
 * 画面が削除の前に読んで持っておく。読めなかった時は "unreadable" を返し、呼び出し側は
 * 記録に `phasesUnreadable` を付ける（復元は項目全体を hidden にして戻す）。
 * 失敗を握りつぶして「フェーズなし」にしてはいけない（hidden のフェーズが消えたことになる）。
 */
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
