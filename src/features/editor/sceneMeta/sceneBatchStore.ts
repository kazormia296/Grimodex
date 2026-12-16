import { create } from "zustand";
import type { SceneProposalItem } from "@/application/narrative-extraction/nativeApi";
import type { ChronicleBatchStatus } from "@/features/chronicle/ChronicleBatchApplyStatus";
import { applyChronicleBatch } from "@/features/chronicle/chronicleBatchApply";
import { refreshChronicleReviewAfterSceneWrite } from "@/features/chronicle/refreshChronicleReviewAfterSceneWrite";
import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { collectSceneProposals } from "./useSceneProposals";

interface SceneBatch {
  readonly status: ChronicleBatchStatus;
  readonly stopping: boolean;
  readonly version: number;
}

export const useSceneBatchStore = create<{
  readonly batches: ReadonlyMap<string, SceneBatch>;
}>(() => ({ batches: new Map() }));

let nextVersion = 0;

export function sceneBatchKey(
  workspacePath: string,
  projectId: string,
  sceneId: string,
): string {
  return `${workspacePath}\u0000${projectId}\u0000${sceneId}`;
}

export function isSceneBatchActive(batch: SceneBatch | undefined): boolean {
  return batch?.status.kind === "checking" || batch?.status.kind === "progress";
}

function writeBatch(key: string, batch?: SceneBatch): void {
  const batches = new Map(useSceneBatchStore.getState().batches);
  if (batch) batches.set(key, batch);
  else batches.delete(key);
  if (batch && !isSceneBatchActive(batch)) {
    const finished = [...batches].filter(
      ([, entry]) => !isSceneBatchActive(entry),
    );
    if (finished.length > 32) {
      // The record just written is never dropped before it is published.
      const removable = finished.filter(
        ([entryKey, { status }]) =>
          entryKey !== key &&
          (status.kind !== "done" ||
            status.result.counts["confirmation-pending"] === 0),
      );
      removable.sort(([, a], [, b]) => a.version - b.version);
      for (const [oldKey] of removable.slice(0, finished.length - 32))
        batches.delete(oldKey);
    }
  }
  useSceneBatchStore.setState({ batches });
}

export function stopSceneBatch(key: string, version: number): void {
  const batch = useSceneBatchStore.getState().batches.get(key);
  if (
    batch?.version === version &&
    isSceneBatchActive(batch) &&
    !batch.stopping
  )
    writeBatch(key, { ...batch, stopping: true });
}

export function clearSceneBatch(key: string, version: number): void {
  const batch = useSceneBatchStore.getState().batches.get(key);
  if (batch?.version === version && !isSceneBatchActive(batch)) writeBatch(key);
}

export async function runSceneBatch({
  projectId,
  sceneId,
  sceneIdsInReadingOrder,
  canApplyItem,
  isProjectCurrent,
  release,
}: {
  readonly projectId: string;
  readonly sceneId: string;
  readonly sceneIdsInReadingOrder: readonly string[];
  readonly canApplyItem: (item: SceneProposalItem) => boolean;
  readonly isProjectCurrent: () => boolean;
  readonly release: () => void;
}): Promise<void> {
  const workspacePath = getCurrentWorkspaceIdentity()?.path;
  if (!workspacePath) return;
  const key = sceneBatchKey(workspacePath, projectId, sceneId);
  const version = ++nextVersion;
  const getBatch = () => useSceneBatchStore.getState().batches.get(key);
  const shouldStop = () => getBatch()?.stopping === true || !isProjectCurrent();
  const publish = (status: ChronicleBatchStatus) =>
    writeBatch(key, {
      status,
      version,
      stopping: getBatch()?.stopping ?? false,
    });
  const affectedRunIds = new Set<string>();

  writeBatch(key, { status: { kind: "checking" }, version, stopping: false });
  let terminal: ChronicleBatchStatus;
  try {
    const all = await collectSceneProposals({ projectId, sceneId }, shouldStop);
    if (!all || shouldStop()) {
      terminal = { kind: "scanStopped" };
    } else {
      const targets = all.filter(canApplyItem).map((item) => ({
        ref: {
          projectId,
          runId: item.runId,
          proposalId: item.proposalId,
          revisionId: item.revisionId,
        },
        evidenceSceneIds: [sceneId, ...item.otherSceneIds],
      }));
      if (targets.length > 0)
        publish({ kind: "progress", index: 1, total: targets.length });
      const result = await applyChronicleBatch({
        projectId,
        targets,
        sceneIdsInReadingOrder,
        release,
        shouldStop,
        onProgress: ({ ref, result, index, total }) => {
          // `stale` may come from a write that was called, so it counts.
          if (
            result.kind !== "stopped" &&
            result.kind !== "candidate-events" &&
            !(result.kind === "failed" && result.stage === "target")
          )
            affectedRunIds.add(ref.runId);
          publish({
            kind: "progress",
            index: Math.min(index + 1, total),
            total,
          });
        },
      });
      terminal = { kind: "done", result };
    }
  } catch {
    terminal = { kind: shouldStop() ? "scanStopped" : "scanFailed" };
  } finally {
    await refreshChronicleReviewAfterSceneWrite(projectId, [...affectedRunIds]);
  }
  publish(terminal);
}
