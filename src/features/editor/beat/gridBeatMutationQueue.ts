const sceneTails = new Map<string, Promise<void>>();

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
    if (sceneTails.get(sceneId) === tail) sceneTails.delete(sceneId);
  });
  return run;
}

/** Grid がこの場面の置き場と DB を書いている間は true。 */
export function isGridBeatMutationRunning(sceneId: string): boolean {
  return sceneTails.has(sceneId);
}

export function _resetGridBeatMutationQueueForTests(): void {
  sceneTails.clear();
}
