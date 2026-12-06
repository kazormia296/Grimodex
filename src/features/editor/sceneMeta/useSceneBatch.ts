import {
  useLayoutEffect,
  useRef,
  type Dispatch,
  type SetStateAction,
} from "react";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { rememberChronicleBatchResults } from "@/features/chronicle/chronicleCardFeedback";
import type { SceneCardResult } from "./sceneProposalPresentation";
import {
  clearSceneBatch,
  isSceneBatchActive,
  sceneBatchKey,
  useSceneBatchStore,
} from "./sceneBatchStore";

export function useSceneBatch(
  projectId: string | null,
  sceneId: string | null,
  open: boolean,
  setResults: Dispatch<SetStateAction<ReadonlyMap<string, SceneCardResult>>>,
) {
  const key = projectId && sceneId ? sceneBatchKey(projectId, sceneId) : null;
  const batch = useSceneBatchStore((state) =>
    key ? state.batches.get(key) : undefined,
  );
  const anotherBatch = useSceneBatchStore(({ batches }) => {
    if (!key) return false;
    const prefix = `${projectId}\u0000`;
    for (const [otherKey, otherBatch] of batches) {
      if (
        otherKey !== key &&
        otherKey.startsWith(prefix) &&
        isSceneBatchActive(otherBatch)
      )
        return true;
    }
    return false;
  });
  const seen = useRef<{ key: string; version: number } | null>(null);

  useLayoutEffect(() => {
    if (seen.current && seen.current.key !== key) {
      clearSceneBatch(seen.current.key, seen.current.version);
      seen.current = null;
    }
    if (key && open && batch && !isSceneBatchActive(batch)) {
      seen.current = { key, version: batch.version };
    }
  }, [key, open, batch]);

  useLayoutEffect(() => {
    if (!key || !open) return;
    // Only a panel displaying the scene at completion receives card feedback.
    return useSceneBatchStore.subscribe((state, previous) => {
      const entry = state.batches.get(key);
      if (
        entry?.status.kind !== "done" ||
        entry === previous.batches.get(key) ||
        projectId !== getCurrentProjectId()
      )
        return;
      const { result } = entry.status;
      setResults((current) =>
        rememberChronicleBatchResults(current, result, { kind: "apply" }),
      );
    });
  }, [key, open, projectId, setResults]);

  return { key, batch, anotherBatch, batchActive: isSceneBatchActive(batch) };
}
