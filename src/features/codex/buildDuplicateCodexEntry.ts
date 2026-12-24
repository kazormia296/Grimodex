import { awaitPendingEditorWrites } from "@/lib/editorQuiescence";
import { getCodexEntry } from "./api";
import { copiedContextSettings } from "./copiedContextSettings";
import { isEntryContextModeUnsaved } from "./entryExclusion";
import {
  hasEntryStageWrites,
  listPhasesByEntry,
  waitEntryStageWrites,
} from "./phaseApi";

/** 写しの元の項目で、保存が確定していない編集がある時に投げる。項目は作らない。 */
export class DuplicateSourceUnsettledError extends Error {
  constructor(readonly entryId: string) {
    super(
      `Codex entry '${entryId}' has a stage or AI visibility save that is not confirmed`,
    );
  }
}

export async function buildDuplicateCodexEntry(projectId: string, id: string) {
  // 編集中の指定の保存とこの項目の段階の書込みを、両方が同時に残っていない状態まで待つ。
  for (;;) {
    await awaitPendingEditorWrites();
    if (!hasEntryStageWrites(id)) break;
    await waitEntryStageWrites(id);
  }
  const stageSettled = await waitEntryStageWrites(id);
  // 最後の段階の保存が失敗した項目や、AI への指定が保存されなかった項目は、DB の値が画面の値と違うため、写しを作らずに投げる。
  if (!stageSettled || isEntryContextModeUnsaved(id)) {
    throw new DuplicateSourceUnsettledError(id);
  }
  const entry = await getCodexEntry(projectId, id);
  if (!entry || entry.projectId !== projectId) return;
  const phases = await listPhasesByEntry(id);
  return {
    type: entry.type,
    name: `${entry.name} (copy)`,
    summary: entry.summary ?? undefined,
    aliases: entry.aliases ?? undefined,
    excludedAliases: entry.excludedAliases ?? undefined,
    ...copiedContextSettings(entry, phases),
  };
}
