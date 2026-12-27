import { awaitPendingEditorWrites } from "@/lib/editorQuiescence";
import { getCodexEntry } from "./api";
import { copiedContextSettings } from "./copiedContextSettings";
import { captureEntryCopy } from "./entryCopySources";
import { isEntryContextModeUnsaved } from "./entryExclusion";
import {
  hasEntryStageWrites,
  listPhasesByEntry,
  waitEntryStageWrites,
} from "./phaseApi";

/** 読む前の保存待ちの上限。 */
export const DUPLICATE_SOURCE_WAIT_MS = 30_000;

/**
 * 写しの元の項目で、保存が確定していない編集がある時に投げる。項目は作らない。
 * `reason` は、知らせに添える既存の文の区分。
 */
export class DuplicateSourceUnsettledError extends Error {
  constructor(
    readonly entryId: string,
    readonly reason?: "editConflict" | "updateFailed",
  ) {
    super(`Codex entry '${entryId}' has a save that is not confirmed`);
  }
}

export async function buildDuplicateCodexEntry(projectId: string, id: string) {
  const copy = captureEntryCopy(id);
  const refuse = () => new DuplicateSourceUnsettledError(id, copy.reason());
  const writes = () =>
    awaitPendingEditorWrites().catch(() => {
      throw refuse();
    });
  const waiting = (async () => {
    await writes();
    await copy.flush(() => getCodexEntry(projectId, id));
    for (;;) {
      await writes();
      if (!hasEntryStageWrites(id)) break;
      await waitEntryStageWrites(id);
    }
    return waitEntryStageWrites(id);
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  void waiting.catch(() => {});
  let stageSettled: boolean;
  try {
    stageSettled = await Promise.race([
      waiting,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(refuse()), DUPLICATE_SOURCE_WAIT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  // 最後の段階の保存が失敗した項目と、AI への指定が保存されなかった項目は、写しを作らない。
  if (!stageSettled) throw new DuplicateSourceUnsettledError(id);
  if (isEntryContextModeUnsaved(id)) {
    throw new DuplicateSourceUnsettledError(id, "updateFailed");
  }
  const entry = await getCodexEntry(projectId, id);
  if (!entry || entry.projectId !== projectId) return;
  if (copy.differs(entry)) throw refuse();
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
