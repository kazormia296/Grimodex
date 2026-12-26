import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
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
import {
  SCENE_BODY_NOT_DISPATCHED,
  type CanDispatchSceneBody,
  type SceneBodyNotDispatched,
} from "./sceneBodyDispatch";

export interface SceneBodyBaseline {
  version: number;
  contentJson: string;
  unplacedBeatsDoc: string;
  /** 版だけの引き継ぎで作った土台の、引き継ぎ前の土台。 */
  handoffFrom?: SceneBodyBaseline;
  /** 読み込むか保存した時の画面の本文。帯の「保持」が、打って戻した画面を見分ける。 */
  shownDoc?: ProseMirrorNode;
}

/** 本文を変えない書込みの版の引き継ぎで、土台の版とビートの列を進める。 */
export function handOffBaseline(
  baseline: SceneBodyBaseline,
  version: number,
  unplacedBeatsDoc: string,
): SceneBodyBaseline {
  return { ...baseline, version, unplacedBeatsDoc, handoffFrom: baseline };
}

/**
 * `current` が `start` から版の引き継ぎだけで進んだ土台か。読み直しや本文の差し替えで
 * 置き直された土台は、版が古くても含まない。
 */
export function isHandedOffFrom(
  current: SceneBodyBaseline | null,
  start: SceneBodyBaseline | null,
): boolean {
  if (!start) return false;
  for (let at = current?.handoffFrom; at; at = at.handoffFrom) {
    if (at === start) return true;
  }
  return false;
}

type SavedBundle = SaveSceneBodyBundleResult & { rebasedBaseVersion?: number };

export function saveSceneBodyBundleWithRetry(
  payload: SaveSceneBodyBundlePayload,
  baseline: SceneBodyBaseline,
  workspace: WorkspaceIdentity | null,
  canDispatch: CanDispatchSceneBody,
): Promise<SavedBundle | SceneBodyNotDispatched>;
export function saveSceneBodyBundleWithRetry(
  payload: SaveSceneBodyBundlePayload,
  baseline: SceneBodyBaseline,
  workspace: WorkspaceIdentity | null,
): Promise<SavedBundle>;
export async function saveSceneBodyBundleWithRetry(
  payload: SaveSceneBodyBundlePayload,
  baseline: SceneBodyBaseline,
  workspace: WorkspaceIdentity | null,
  canDispatch?: CanDispatchSceneBody,
): Promise<SavedBundle | SceneBodyNotDispatched> {
  try {
    return canDispatch
      ? await saveSceneBodyBundle(payload, canDispatch)
      : await saveSceneBodyBundle(payload);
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
        if (canDispatch && !canDispatch()) return SCENE_BODY_NOT_DISPATCHED;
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
          if (canDispatch && !canDispatch()) return SCENE_BODY_NOT_DISPATCHED;
          // The IPC rejection leaves sidecar OCC and replay data uncommitted.
          const requestId = crypto.randomUUID();
          observeTreeNodeMutationTimestamp(row.updatedAt);
          const retry = {
            ...payload,
            baseVersion: row.version,
            requestId,
            eventUid: requestId,
            updatedAt: nextTreeNodeMutationTimestamp(),
          };
          const result = canDispatch
            ? await saveSceneBodyBundle(retry, canDispatch)
            : await saveSceneBodyBundle(retry);
          if (result === SCENE_BODY_NOT_DISPATCHED) return result;
          return { ...result, rebasedBaseVersion: row.version };
        }
      }
    } catch {
      // Preserve the error from the original save even if recovery fails.
    }
    throw firstError;
  }
}
