import { useLayoutEffect, useMemo } from "react";
import { noteDraftChange } from "@/lib/editorQuiescence";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

const sceneTails = new Map<string, Promise<void>>();
type Owner = { identity: string } | Promise<void>;
const marks = new Map<Owner, string>();
const scope = (id: string) =>
  JSON.stringify([getCurrentWorkspaceIdentity(), getCurrentProjectId(), id]);

export { scope as gridBeatScope };
export const isGridBeatPending = (id: string) =>
  [...marks.values()].includes(scope(id));

type Draft = { identity: string; generation: number; dirty: boolean };
export function useGridBeatDraft(id: string, draft: Draft, editing: boolean) {
  const field = useMemo(() => {
    const mark = {
      identity: draft.identity,
      generation: -1,
      cancelled: -1,
      composing: false,
    };
    function refresh(composing = mark.composing) {
      noteDraftChange();
      mark.composing = composing;
      if (!composing && mark.generation < 0) marks.delete(mark);
      else if (!marks.has(mark)) marks.set(mark, scope(id));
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
    if (!editing) return;
    noteDraftChange();
    return field.composition.onCompositionEnd;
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
  marks.set(tail, scope(sceneId));
  void tail.finally(() => {
    if (sceneTails.get(sceneId) === tail) sceneTails.delete(sceneId);
    marks.delete(tail);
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
