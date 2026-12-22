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
  workspacePath: string | null,
  projectId: string | null,
  sceneId: string | null,
  open: boolean,
  setResults: Dispatch<SetStateAction<ReadonlyMap<string, SceneCardResult>>>,
) {
  const key =
    workspacePath && projectId && sceneId
      ? sceneBatchKey(workspacePath, projectId, sceneId)
      : null;
  const batch = useSceneBatchStore((state) =>
    key ? state.batches.get(key) : undefined,
  );
  const anotherBatch = useSceneBatchStore(({ batches }) => {
    if (!key || !workspacePath || !projectId) return false;
    const prefix = sceneBatchKey(workspacePath, projectId, "");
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
  const seen = useRef<{
    key: string;
    workspacePath: string | null;
    version: number;
  } | null>(null);
  const reflectedVersion = useRef<number | null>(null);

  useLayoutEffect(() => {
    reflectedVersion.current = null;
    setResults(new Map());
  }, [workspacePath, projectId, sceneId, setResults]);

  useLayoutEffect(() => {
    if (seen.current && seen.current.key !== key) {
      if (seen.current.workspacePath === workspacePath)
        clearSceneBatch(seen.current.key, seen.current.version);
      seen.current = null;
    }
    if (
      !key ||
      !open ||
      !batch ||
      isSceneBatchActive(batch) ||
      projectId !== getCurrentProjectId()
    )
      return;
    seen.current = { key, workspacePath, version: batch.version };
    if (
      batch.status.kind === "done" &&
      reflectedVersion.current !== batch.version
    ) {
      reflectedVersion.current = batch.version;
      const { result } = batch.status;
      setResults((current) =>
        rememberChronicleBatchResults(current, result, { kind: "apply" }),
      );
    }
  }, [key, workspacePath, open, batch, projectId, setResults]);

  return { key, batch, anotherBatch, batchActive: isSceneBatchActive(batch) };
}
