import type { DocumentKey } from "@/features/editor/document/documentKey";
import { listPhasesByEntry } from "./phaseApi";

/** Codex の項目の付箋は、base と phase ごとに key が分かれる。削除の前に呼ぶ。 */
export async function codexStickyKeys(entryId: string): Promise<DocumentKey[]> {
  const phases = await listPhasesByEntry(entryId);
  return [null, ...phases.map((phase) => phase.id)].map((phaseId) => ({
    kind: "codex",
    id: entryId,
    phaseId,
  }));
}
