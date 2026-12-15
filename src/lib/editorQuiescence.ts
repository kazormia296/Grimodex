/**
 * Feature-neutral projection used by workspace switching. Keeping only the
 * boolean avoids a workspace -> editor store dependency (and its import cycle)
 * while still making unresolved editor buffers part of the quiesce contract.
 */
let unresolvedEditorChanges = false;
let unresolvedMatrixBeatDrafts = false;
const pendingEditorWrites = new Set<Promise<unknown>>();

// React の参加登録前や、変換・入力を取り消して同じ値に戻った場合も切替の操作を失効させる。
let draftRevision = 0;
export const getDraftRevision = () => draftRevision;
export function noteDraftChange(): void {
  draftRevision++;
}

export function setUnresolvedEditorChanges(value: boolean): void {
  if (value !== unresolvedEditorChanges) noteDraftChange();
  unresolvedEditorChanges = value;
}

export function setUnresolvedMatrixBeatDrafts(value: boolean): void {
  unresolvedMatrixBeatDrafts = value;
}

export function hasUnresolvedMatrixBeatDrafts(): boolean {
  return unresolvedMatrixBeatDrafts;
}

export function hasUnresolvedEditorChanges(): boolean {
  return unresolvedEditorChanges || unresolvedMatrixBeatDrafts;
}

/** Track a non-debounced editor write so workspace quiesce can await it. */
export function trackPendingEditorWrite<T>(write: Promise<T>): Promise<T> {
  pendingEditorWrites.add(write);
  void write.finally(() => pendingEditorWrites.delete(write)).catch(() => {});
  return write;
}

/** Wait until writes present now, and writes spawned by them, have settled. */
export async function awaitPendingEditorWrites(): Promise<void> {
  const failures: unknown[] = [];
  while (pendingEditorWrites.size > 0) {
    const results = await Promise.allSettled([...pendingEditorWrites]);
    for (const result of results) {
      if (result.status === "rejected") failures.push(result.reason);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "One or more editor writes failed");
  }
}
