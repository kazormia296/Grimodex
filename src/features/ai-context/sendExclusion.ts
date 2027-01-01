import { isNoteHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";
import {
  AiVisibilityUnconfirmedError,
  codexSettingsStamp,
  shouldBlockCodexSend,
  assertSummarySources,
} from "@/features/codex/context/codexExclusionCheck";
import {
  readChatCodexVisibility,
  visibleCodexForAi,
} from "@/features/codex/context/codexHiddenFromAi";
import type { CodexSummarySources } from "@/features/codex/context/codexSummaryLines";
import { listNodes } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { isNoteExclusionPending } from "@/features/tree/noteAiVisibility";

export interface OmittedSources {
  codex: Set<string>;
  notes: Set<string>;
}

/** 送る文と同じ時点の出所。本文や手入力の文字列を検索して消すことはしない。 */
export interface SendSources<T> {
  projectId: string;
  sceneId?: string | null;
  checkChatCodex?: (
    snapshot: Awaited<ReturnType<typeof readChatCodexVisibility>>,
  ) => ReadonlySet<string>;
  codexIds: readonly string[];
  noteIds?: readonly string[];
  summaries?: CodexSummarySources;
  current?: () => boolean;
  without: (omitted: OmittedSources) => T;
}

export async function checkSendExclusions<T>(
  sources: SendSources<T>,
  omitted: OmittedSources,
) {
  const { projectId, sceneId, summaries, current } = sources;
  const ids = sources.codexIds.filter((id) => !omitted.codex.has(id));
  const notes = sources.noteIds?.filter((id) => !omitted.notes.has(id)) ?? [];
  const stamp = ids.length ? codexSettingsStamp(ids) : undefined;
  const unchanged = () =>
    (!current || current()) &&
    (stamp === undefined ||
      !shouldBlockCodexSend(stamp, codexSettingsStamp(ids)));
  if (stamp === null || (current && !current()))
    throw new AiVisibilityUnconfirmedError();
  const [codex, rows] = await Promise.all([
    sources.checkChatCodex && ids.length
      ? readChatCodexVisibility(projectId, ids).then(sources.checkChatCodex)
      : visibleCodexForAi(ids, { projectId, sceneId, requireConfirmed: true }),
    notes.length ? listNodes(projectId).catch(() => []) : [],
  ]);
  if (!unchanged()) throw new AiVisibilityUnconfirmedError();
  if ("ids" in codex) {
    const allowed = new Set(codex.ids);
    for (const id of ids) if (!allowed.has(id)) omitted.codex.add(id);
    if (summaries) assertSummarySources(summaries, codex, omitted.codex);
  } else {
    for (const id of codex) omitted.codex.add(id);
  }
  const saved = new Map(rows.map((row) => [row.id, row]));
  const blockedOnScreen = () => {
    const hidden = new Set(
      useTreeStore
        .getState()
        .nodes.filter(isNoteHiddenFromAi)
        .map((row) => row.id),
    );
    return notes.filter((id) => hidden.has(id) || isNoteExclusionPending(id));
  };
  for (const id of notes) {
    const row = saved.get(id);
    if (
      row?.projectId !== projectId ||
      row.nodeType !== "note" ||
      row.archivedAt != null ||
      isNoteHiddenFromAi(row)
    )
      omitted.notes.add(id);
  }
  if (notes.length) for (const id of blockedOnScreen()) omitted.notes.add(id);
  return () =>
    unchanged() &&
    (!notes.length || blockedOnScreen().every((id) => omitted.notes.has(id)));
}
