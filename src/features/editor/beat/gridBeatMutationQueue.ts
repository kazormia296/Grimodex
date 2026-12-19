import { useLayoutEffect, useMemo } from "react";
import { create } from "zustand";
import { _resetMountedDraftsForTests } from "@/application/lifecycle/useQuiescentDraftParticipant";
import { noteDraftChange } from "@/lib/editorQuiescence";
import {
  _resetBeatInputStateForTests,
  addBeatInputMark,
  beatInputKey,
  beatInputScope,
  beatInputState,
  removeBeatInputMark,
} from "./beatInputState";

const sceneTails = new Map<string, Promise<void>>();
const scope = (id: string) => beatInputKey(beatInputScope(), id);

export { scope as gridBeatScope };
export const isGridBeatPending = (id: string) =>
  beatInputState(beatInputScope(), id).active;

type Draft = { identity: string; generation: number; dirty: boolean };

// 在席中の表示だけを持つ。離脱しても稿・印・回収用の登録は外さない。
export const useGridBeatConflicts = create<ReadonlyMap<Draft, number>>(
  () => new Map(),
);

function showConflict(draft: Draft, show: boolean) {
  const current = useGridBeatConflicts.getState();
  if (show ? current.get(draft) === draft.generation : !current.has(draft))
    return;
  const next = new Map(current);
  if (show) next.set(draft, draft.generation);
  else next.delete(draft);
  useGridBeatConflicts.setState(next, true);
}

export function useGridBeatDraft(id: string, draft: Draft, editing: boolean) {
  const field = useMemo(() => {
    const mark = {
      identity: draft.identity,
      generation: -1,
      cancelled: -1,
      composing: false,
      open: false,
    };
    function refresh(composing = mark.composing) {
      noteDraftChange();
      mark.composing = composing;
      if (!composing && mark.generation < 0) removeBeatInputMark(mark);
      else addBeatInputMark(mark, scope(id));
    }
    function update() {
      mark.generation = draft.dirty ? draft.generation : -1;
      if (useGridBeatConflicts.getState().has(draft)) {
        showConflict(draft, draft.dirty && mark.generation !== mark.cancelled);
      }
      refresh();
    }
    function cancel() {
      mark.cancelled = draft.generation;
      mark.composing = false;
      update();
    }
    function settled() {
      const retained = draft.dirty && mark.generation !== mark.cancelled;
      showConflict(draft, mark.open && retained);
      if (retained) return;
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
    field.mark.open = true;
    noteDraftChange();
    return () => {
      field.mark.open = false;
      showConflict(draft, false);
      field.composition.onCompositionEnd();
    };
  }, [editing, field, draft]);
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
  addBeatInputMark(tail, scope(sceneId));
  void tail.finally(() => {
    if (sceneTails.get(sceneId) === tail) sceneTails.delete(sceneId);
    removeBeatInputMark(tail);
  });
  return run;
}

/** 書込みが進んでいる番号（場面と番号の組）の数。表示に未確定の変更が入る間だけ数える。 */
const writingBeats = new Map<string, number>();

function writingKey(sceneId: string, beatId: string): string {
  return `${sceneId}\u0000${beatId}`;
}

/** Grid がこの番号の行を書いている間は true（読込みは表示の行ではなく基点の行を返す）。 */
export function isBeatWriting(sceneId: string, beatId: string): boolean {
  return writingBeats.has(writingKey(sceneId, beatId));
}

/** この番号の書込みを、書込みの間の印で包む。印は書き終わるまで外れない。 */
export async function withBeatWriting<T>(
  sceneId: string,
  beatId: string,
  write: () => Promise<T>,
): Promise<T> {
  const key = writingKey(sceneId, beatId);
  writingBeats.set(key, (writingBeats.get(key) ?? 0) + 1);
  try {
    return await write();
  } finally {
    const count = (writingBeats.get(key) ?? 1) - 1;
    if (count > 0) writingBeats.set(key, count);
    else writingBeats.delete(key);
  }
}

/** Grid がこの場面の置き場と DB を書いている間は true。 */
export function isGridBeatMutationRunning(sceneId: string): boolean {
  return sceneTails.has(sceneId);
}

/** この場面で、まだ終わっていない Grid の書込みの末尾（無ければ undefined）。末尾は失敗しても解ける。 */
export function gridBeatMutationTail(
  sceneId: string,
): Promise<void> | undefined {
  return sceneTails.get(sceneId);
}

export function _resetGridBeatMutationQueueForTests(): void {
  sceneTails.clear();
  writingBeats.clear();
  _resetBeatInputStateForTests();
  useGridBeatConflicts.setState(new Map(), true);
  _resetMountedDraftsForTests();
}
