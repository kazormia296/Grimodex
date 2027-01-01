import { toast } from "sonner";
import i18next from "@/lib/i18n";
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
import {
  isExcludedNoteNode,
  isNoteExclusionPending,
  type NoteSelection,
} from "@/features/tree/noteAiVisibility";

export interface OmittedSources {
  codex: Set<string>;
  manualOnly: Set<string>;
  notes: Set<string>;
}

/** 送る文と同じ時点の出所。本文や手入力の文字列を検索して消すことはしない。 */
export interface SendSources<T> {
  projectId: string;
  sceneId?: string | null;
  checkChatCodex?: (
    snapshot: Awaited<ReturnType<typeof readChatCodexVisibility>>,
    manualOnly: Set<string>,
  ) => ReadonlySet<string>;
  codexIds: readonly string[];
  hasBodyMentions?: boolean;
  explicitCodexIds?: ReadonlySet<string>;
  notes?: NoteSelection & { ids: readonly string[] };
  summaries?: CodexSummarySources;
  current?: () => boolean;
  without: (omitted: OmittedSources) => T;
  announce: (omitted: OmittedSources) => void;
}

export function announceSendExclusions(
  { codex, manualOnly, notes }: OmittedSources,
  focusId?: string,
) {
  toast.warning(
    focusId && (codex.has(focusId) || manualOnly.has(focusId))
      ? i18next.t("chat.context.layer.FOCUS")
      : i18next.t("chat.context.decisionSummary", {
          count: codex.size + manualOnly.size + notes.size,
        }),
    { description: i18next.t("chat.context.decisionExcluded") },
  );
}

export async function checkSendExclusions<T>(
  sources: SendSources<T>,
  omitted: OmittedSources,
) {
  const { projectId, sceneId, summaries, current } = sources;
  const ids = sources.codexIds.filter((id) => !omitted.codex.has(id));
  const notes = sources.notes?.ids.filter((id) => !omitted.notes.has(id)) ?? [];
  const stamp = ids.length ? codexSettingsStamp(ids) : undefined;
  const unchanged = () =>
    (!current || current()) &&
    (stamp === undefined ||
      !shouldBlockCodexSend(
        stamp,
        codexSettingsStamp(ids),
        sources.explicitCodexIds,
      ));
  if (stamp === null || (current && !current()))
    throw new AiVisibilityUnconfirmedError();
  const { checkChatCodex } = sources;
  const [codex, rows] = await Promise.all([
    checkChatCodex && ids.length
      ? readChatCodexVisibility(projectId, ids).then((snapshot) =>
          checkChatCodex(snapshot, omitted.manualOnly),
        )
      : visibleCodexForAi(ids, { projectId, sceneId, requireConfirmed: true }),
    notes.length ? listNodes(projectId).catch(() => []) : [],
  ]);
  if (!unchanged()) throw new AiVisibilityUnconfirmedError();
  if ("ids" in codex) {
    const allowed = new Set(codex.ids);
    for (const id of ids) if (!allowed.has(id)) omitted.codex.add(id);
    if (summaries) assertSummarySources(summaries, codex, omitted.codex);
  } else {
    for (const id of codex) {
      omitted.manualOnly.delete(id);
      omitted.codex.add(id);
    }
  }
  if (!sources.notes || !notes.length) return unchanged;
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
      isExcludedNoteNode(row, sources.notes)
    )
      omitted.notes.add(id);
  }
  for (const id of blockedOnScreen()) omitted.notes.add(id);
  return () =>
    unchanged() && blockedOnScreen().every((id) => omitted.notes.has(id));
}
