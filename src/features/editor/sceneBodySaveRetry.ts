import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { treeNodes } from "@/db/schema";
import { isFileBackedNode } from "@/features/external-mount/externalRootStore";
import { IpcInvokeError, isIpcLifecycleCancellation } from "@/lib/tauri";
import {
  nextTreeNodeMutationTimestamp,
  observeTreeNodeMutationTimestamp,
} from "@/lib/treeNodeMutationRegistry";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
  type WorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  saveSceneBodyBundle,
  type SaveSceneBodyBundlePayload,
  type SaveSceneBodyBundleResult,
} from "./sceneBodyBundleApi";

export interface SceneBodyBaseline {
  version: number;
  contentJson: string;
  unplacedBeatsDoc: string;
}

export async function saveSceneBodyBundleWithRetry(
  payload: SaveSceneBodyBundlePayload,
  baseline: SceneBodyBaseline,
  workspace: WorkspaceIdentity | null,
): Promise<SaveSceneBodyBundleResult & { rebasedBaseVersion?: number }> {
  try {
    return await saveSceneBodyBundle(payload);
  } catch (firstError) {
    // A wrapped transport rejection may arrive after the transaction committed.
    if (
      payload.baseVersion === undefined ||
      payload.baseVersion !== baseline.version ||
      !payload.includeSidecars ||
      !(firstError instanceof IpcInvokeError) ||
      firstError.outcome !== "failed" ||
      firstError.cause !== undefined ||
      isIpcLifecycleCancellation(firstError)
    ) {
      throw firstError;
    }
    const isCurrent = () =>
      workspace
        ? isCurrentWorkspaceIdentity(workspace)
        : getCurrentWorkspaceIdentity() === null;
    try {
      if (isCurrent()) {
        // loadSceneFull waits for this very save's serialization chain.
        const [row] = await db
          .select({
            version: treeNodes.version,
            content: treeNodes.content,
            unplacedBeatsDoc: treeNodes.unplacedBeatsDoc,
            sourceUri: treeNodes.sourceUri,
            updatedAt: treeNodes.updatedAt,
          })
          .from(treeNodes)
          .where(
            and(
              eq(treeNodes.id, payload.sceneId),
              eq(treeNodes.projectId, payload.projectId),
            ),
          )
          .limit(1);
        if (
          row &&
          isCurrent() &&
          !isFileBackedNode(row.sourceUri) &&
          Number.isSafeInteger(row.version) &&
          row.version >= 0 &&
          row.version !== payload.baseVersion &&
          row.content === baseline.contentJson &&
          row.unplacedBeatsDoc === baseline.unplacedBeatsDoc
        ) {
          // The IPC rejection leaves sidecar OCC and replay data uncommitted.
          const requestId = crypto.randomUUID();
          observeTreeNodeMutationTimestamp(row.updatedAt);
          const result = await saveSceneBodyBundle({
            ...payload,
            baseVersion: row.version,
            requestId,
            eventUid: requestId,
            updatedAt: nextTreeNodeMutationTimestamp(),
          });
          return { ...result, rebasedBaseVersion: row.version };
        }
      }
    } catch {
      // Preserve the error from the original save even if recovery fails.
    }
    throw firstError;
  }
}
