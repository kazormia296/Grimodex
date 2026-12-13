import { useLayoutEffect, useMemo } from "react";
import { getCurrentProjectId as project } from "@/application/project/currentProjectAuthority";
import { getCurrentWorkspaceIdentity as workspace } from "@/runtime/workspaceIdentity";
import { blockGridBeatEditing } from "../inlineAi/inlineAiPeerGuard";
import { useInlineAiStore } from "../inlineAi/inlineAiStore";

const sceneTails = new Map<string, Promise<void>>();
const marks = new Map<{ key: string }, number>();
const listeners = new Map<() => void, string>();
const scope = (id: string) => JSON.stringify([workspace(), project(), id]);

export function isGridBeatPending(id: string) {
  const marked = [...marks.keys()].some((m) => m.key === scope(id));
  return marked || isGridBeatMutationRunning(id);
}
function notifyIdle(id: string) {
  if (isGridBeatPending(id)) return;
  for (const [retry, key] of listeners) if (key === scope(id)) retry();
}
export function subscribeGridBeatIdle(id: string, retry: () => void) {
  listeners.set(retry, scope(id));
  return () => listeners.delete(retry);
}

type Draft = { identity: string; generation: number; dirty: boolean };
export function useGridBeatDraft(id: string, draft: Draft) {
  const mark = useMemo(() => {
    const { identity } = draft;
    return { key: scope(id), identity, live: true, ime: false, cancelled: -1 };
  }, [id, draft]);
  const update = (ime = mark.ime) => {
    mark.ime = ime;
    if (ime || draft.dirty) marks.set(mark, draft.generation);
    else if (marks.delete(mark)) notifyIdle(id);
  };
  useLayoutEffect(() => {
    mark.live = true;
    return () => {
      mark.live = false;
      if (mark.ime && !draft.dirty && marks.delete(mark)) notifyIdle(id);
    };
  }, [draft, id, mark]);
  const blocked = () => blockGridBeatEditing(id) || scope(id) !== mark.key;
  const watch = () => {
    let taken = false;
    const check = () => (taken ||= blockGridBeatEditing(id, true));
    const off = useInlineAiStore.subscribe(check);
    const stale = () => !mark.live || blocked() || taken;
    return { off, stale };
  };
  const composition = {
    onCompositionStart: () => !blocked() && update(true),
    onCompositionEnd: () => update(false),
  };
  function cancel() {
    mark.cancelled = draft.generation;
    update(false);
  }
  function settled() {
    if (draft.dirty && marks.get(mark) !== mark.cancelled) return;
    if (marks.delete(mark)) notifyIdle(id);
  }
  return { mark, watch, blocked, update, composition, cancel, settled };
}

/**
 * Serializes Grid Beat aggregate mutations per scene.
 *
 * Every add/edit operation reads its rollback snapshot only after the previous
 * operation settled. A failed first write therefore cannot roll the in-memory
 * aggregate behind a later successful write.
 */
export function runGridBeatMutation<T>(
  sceneId: string,
  mutation: () => Promise<T>,
): Promise<T> {
  const previous = sceneTails.get(sceneId) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(mutation);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  sceneTails.set(sceneId, tail);
  void tail.finally(() => {
    if (sceneTails.get(sceneId) !== tail) return;
    sceneTails.delete(sceneId);
    notifyIdle(sceneId);
  });
  return run;
}

/** Grid がこの場面の置き場と DB を書いている間は true。 */
export function isGridBeatMutationRunning(sceneId: string): boolean {
  return sceneTails.has(sceneId);
}

export function _resetGridBeatMutationQueueForTests(): void {
  sceneTails.clear();
  marks.clear();
}
