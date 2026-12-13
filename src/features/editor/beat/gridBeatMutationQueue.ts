import { useLayoutEffect, useMemo } from "react";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

const sceneTails = new Map<string, Promise<void>>();
const marks = new Set<{ key: string }>();
const listeners = new Map<() => void, string>();
const scope = (id: string) =>
  JSON.stringify([getCurrentWorkspaceIdentity(), getCurrentProjectId(), id]);

export function isGridBeatPending(id: string) {
  const key = scope(id);
  return isGridBeatMutationRunning(id) || [...marks].some((m) => m.key === key);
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
export function useGridBeatDraft(id: string, draft: Draft, editing: boolean) {
  const field = useMemo(() => {
    const mark = {
      key: scope(id),
      identity: draft.identity,
      generation: -1,
      cancelled: -1,
      composing: false,
    };
    function refresh(composing = mark.composing) {
      mark.composing = composing;
      if (composing || mark.generation >= 0) marks.add(mark);
      else if (marks.delete(mark)) notifyIdle(id);
    }
    function update() {
      mark.generation = draft.dirty ? draft.generation : -1;
      refresh();
    }
    function cancel() {
      mark.cancelled = draft.generation;
      mark.composing = false;
      update();
    }
    function settled() {
      if (draft.dirty && mark.generation !== mark.cancelled) return;
      mark.generation = -1;
      refresh();
    }
    const composition = {
      onCompositionStart: () => refresh(true),
      onCompositionEnd: () => refresh(false),
    };
    return { mark, composition, update, cancel, settled };
  }, [id, draft]);
  useLayoutEffect(() => {
    if (editing) return field.composition.onCompositionEnd;
  }, [editing, field]);
  return field;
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
