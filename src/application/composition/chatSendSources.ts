import { NOTE_CONTENT_MAX_CHARS } from "@/features/chat/contextBuilder";
import {
  bodyIds,
  bodyWithout,
  trimmedBody,
} from "@/features/chat/context/chatBodySources";
import {
  renderedSceneBodies,
  renderedThreads,
  rebuiltSceneBodies,
} from "@/features/chat/context/sceneContent";
import type {
  BuildSystemPromptInput,
  CodexContext,
  buildSystemPrompt,
} from "@/features/chat/contextBuilder";
import {
  childLines,
  detailReference,
  pendingBeatSources,
  relationOrigin,
  type ChatSendSources,
} from "@/features/chat/chatSendContext";
import type { TurnContextRequest } from "@/features/chat/context/prepareTurn";
import type { ChatContextPlan } from "@/features/chat/context/types";
import { announceSendExclusions } from "@/features/ai-context/sendExclusion";
import {
  chatCodexChecks,
  CodexContextReadError,
} from "@/features/chat/context/sources/codexContextIndex";
import type { TreeNodeData } from "@/features/tree/treeStore";

type Entry = CodexContext & {
  [childLines]?: ReadonlyMap<string, string>;
  [relationOrigin]?: string;
};
const reference = (detail: { value: string; [detailReference]?: string }) =>
  detail[detailReference];

/** 同じ入力から組み直す。送信待ちに編集された本文や予算外の項目は取り込まない。 */
export function chatSendSources(
  request: TurnContextRequest,
  nodes: readonly TreeNodeData[],
  mentionedNoteIds: ReadonlySet<string>,
  savedTitles: ReadonlyMap<string, string>,
  current: () => boolean,
  input: BuildSystemPromptInput,
  render: typeof buildSystemPrompt,
  plan?: ChatContextPlan,
): ChatSendSources | undefined {
  const { projectId } = request;
  const tabId = request.activeTab?.nodeId;
  const sceneId = "sceneId" in request ? request.sceneId : null;
  const selected = new Set(plan?.items.map(({ key }) => key));
  const selectedCodex = (id: string) => !plan || selected.has(`codex:${id}`);
  const selectedNote = (id: string) => !plan || selected.has(`note:${id}`);
  const beats = pendingBeatSources.get(input.scene);
  const codexIds = new Set(beats?.ids);
  const noteIds = new Set(
    input.noteEntries?.map(({ id }) => id).filter(selectedNote),
  );
  function include(entry: Entry) {
    codexIds.add(entry.id);
    const origin = entry[relationOrigin];
    if (origin) codexIds.add(origin);
    for (const id of entry[childLines]?.keys() ?? []) codexIds.add(id);
    for (const detail of entry.customDetails ?? []) {
      const id = reference(detail);
      if (id) codexIds.add(id);
    }
  }
  const scene = nodes.find(({ id }) => id === sceneId);
  if (scene?.nodeType === "note" && input.scene.id && savedTitles.has(scene.id))
    noteIds.add(scene.id);
  const pov = input.scene.povName && scene?.povCharacterId;
  if (pov) codexIds.add(pov);
  if (tabId && input.activeTabContent?.type === "codex") codexIds.add(tabId);
  for (const link of input.scene.semanticLinks ?? [])
    codexIds.add(link.entryId);
  const focus = input.focusSubject;
  if (focus?.kind === "codex") include(focus.entry);
  for (const { fromId, toId } of input.intraContextRelations ?? []) {
    if (selectedCodex(fromId) || selectedCodex(toId)) {
      codexIds.add(fromId);
      codexIds.add(toId);
    }
  }
  for (const entry of [
    ...(input.codexEntries ?? []),
    ...(input.relationCodexEntries ?? []),
    ...(input.pinnedCodexEntries ?? []),
  ])
    if (selectedCodex(entry.id)) include(entry);
  for (const pin of input.pinnedCodexEntries ?? []) {
    for (const child of pin.children ?? [])
      if (selectedCodex(child.id)) include(child);
  }
  const titles = new Set(
    input.sceneForeshadow?.payoffs.map(
      ({ setupSceneTitle }) => setupSceneTitle,
    ),
  );
  for (const [id, title] of savedTitles) if (titles.has(title)) noteIds.add(id);
  for (const thread of input.plotThreadScenes ?? []) {
    for (const marker of thread.markers)
      if (marker.nodeId && savedTitles.has(marker.nodeId))
        noteIds.add(marker.nodeId);
  }
  const bodies = renderedSceneBodies.get(input.scene);
  const selectedNotes = input.noteEntries
    ?.filter(({ id }) => selectedNote(id))
    .map((note) => ({ note, body: trimmedBody(note, NOTE_CONTENT_MAX_CHARS) }));
  const thread =
    focus?.kind === "thread" ? renderedThreads.get(focus) : undefined;
  const names = new Set([
    ...(bodies
      ? [...bodyIds(bodies.current), ...bodyIds(bodies.mentioned)]
      : []),
    ...(selectedNotes?.flatMap(({ body }) => bodyIds(body)) ?? []),
    ...(thread ? bodyIds(thread) : []),
  ]);
  const allIds = new Set([...codexIds, ...names]);
  if (!allIds.size && !noteIds.size) return;
  const codexCheck = chatCodexChecks.get(request);
  if (allIds.size && !codexCheck) throw new CodexContextReadError();
  // 本文にしか出ていない名前は、明示した項目と同様、手動のみへの変更で止めない。
  const explicitCodexIds = new Set(codexCheck?.explicitCodexIds);
  for (const id of names) if (!codexIds.has(id)) explicitCodexIds.add(id);
  return {
    projectId,
    explicitCodexIds,
    hasBodyMentions: names.size > 0,
    checkChatCodex:
      codexCheck &&
      ((snapshot, manualOnly) => {
        const result = codexCheck.checkChatCodex(snapshot);
        for (const id of result.manualOnly)
          if (codexIds.has(id)) manualOnly.add(id);
        return result.excluded;
      }),
    current,
    codexIds: [...allIds],
    notes: {
      ids: [...noteIds],
      effectiveSceneId: sceneId,
      inputPinnedEntryIds: request.inputPinnedEntryIds,
      mentionedSceneIds: [...mentionedNoteIds],
      mentionedCodexIds: request.mentionedCodexIds,
    },
    announce: (omitted) =>
      announceSendExclusions(
        omitted,
        focus?.kind === "codex" ? focus.entry.id : undefined,
      ),
    without({ codex: hidden, manualOnly, notes }) {
      const codex = new Set([...hidden, ...manualOnly]);
      const keep = ({ id }: CodexContext) =>
        selectedCodex(id) && !codex.has(id);
      const filterEntry = (entry: Entry) => {
        const lines = entry[childLines];
        return {
          ...entry,
          childrenContext: lines
            ? [...lines]
                .filter(([id]) => !codex.has(id))
                .map(([, line]) => line)
                .join("\n")
            : entry.childrenContext,
          customDetails: entry.customDetails?.filter((detail) => {
            const id = reference(detail);
            return !id || !codex.has(id);
          }),
        };
      };
      const hiddenTitles = new Set([...notes].map((id) => savedTitles.get(id)));
      const hideScene = sceneId !== null && notes.has(sceneId);
      const foreshadow = input.sceneForeshadow;
      const scene = hideScene
        ? { id: "", title: "", content: "" }
        : {
            ...input.scene,
            content: bodies ? "" : input.scene.content,
            semanticLinks: input.scene.semanticLinks?.filter(
              ({ entryId }) => !codex.has(entryId),
            ),
            povName: pov && codex.has(pov) ? undefined : input.scene.povName,
          };
      if (bodies) {
        const current = hideScene ? "" : bodyWithout(bodies.current, hidden);
        rebuiltSceneBodies.set(
          scene,
          current + bodyWithout(bodies.mentioned, hidden),
        );
      }
      return render({
        ...input,
        scene,
        mentionedScenes: bodies ? undefined : input.mentionedScenes,
        sceneLabels: hideScene ? undefined : input.sceneLabels,
        pendingBeatsSection: hideScene
          ? undefined
          : (beats?.without(codex) ?? input.pendingBeatsSection),
        activeTabContent:
          tabId && codex.has(tabId) ? undefined : input.activeTabContent,
        focusSubject:
          focus?.kind === "thread" && thread
            ? { ...focus, body: bodyWithout(thread, hidden) }
            : focus?.kind !== "codex"
              ? focus
              : codex.has(focus.entry.id)
                ? undefined
                : { ...focus, entry: filterEntry(focus.entry) },
        codexEntries: input.codexEntries?.filter(keep).map(filterEntry),
        relationCodexEntries: input.relationCodexEntries
          ?.filter((entry: Entry) => {
            const origin =
              entry[relationOrigin] ??
              (focus?.kind === "codex" ? focus.entry.id : undefined);
            return keep(entry) && (!origin || !codex.has(origin));
          })
          .map(filterEntry),
        pinnedCodexEntries: input.pinnedCodexEntries
          ?.filter(keep)
          .map((pin) => ({
            ...pin,
            ...filterEntry(pin),
            children: pin.children?.filter(keep).map(filterEntry),
          })),
        intraContextRelations: input.intraContextRelations?.filter(
          ({ fromId, toId }) => !codex.has(fromId) && !codex.has(toId),
        ),
        noteEntries: selectedNotes
          ?.filter(({ note }) => !notes.has(note.id))
          .map(({ note, body }) => ({
            ...note,
            content: bodyWithout(body, hidden),
          })),
        plotThreadScenes: hideScene
          ? undefined
          : input.plotThreadScenes?.map((thread) => ({
              ...thread,
              markers: thread.markers.filter(
                ({ nodeId }) => !nodeId || !notes.has(nodeId),
              ),
            })),
        sceneForeshadow:
          hideScene || !foreshadow
            ? undefined
            : {
                ...foreshadow,
                payoffs: foreshadow.payoffs.map((row) =>
                  row.setupSceneTitle && hiddenTitles.has(row.setupSceneTitle)
                    ? { ...row, setupSceneTitle: null }
                    : row,
                ),
              },
      });
    },
  };
}
