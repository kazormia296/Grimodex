import { useLayoutEffect } from "react";
import { and, eq } from "drizzle-orm";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { db } from "@/db/client";
import { treeNodes } from "@/db/schema";
import { useProjectStore } from "@/features/project/projectStore";
import { awaitPendingSceneContentWrite } from "@/features/tree/pendingSceneWrites";
import { useTreeStore, type NodeBeatPreview } from "@/features/tree/treeStore";
import { subscribeCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { gridBeatScope } from "../inlineAi/inlineAiPeerGuard";
import { buildUnplacedBeatPreview } from "./unplacedBeatPreview";

// DB の一覧には番号がない。編集用の置き場は変更せず、表示と番号だけを補う。
export function useGridBeatPreviewIds(
  sceneId: string,
  projectId: string,
  preview: NodeBeatPreview | null,
) {
  useLayoutEffect(() => {
    if (
      !preview?.unplaced ||
      preview.unplaced === "[]" ||
      preview.unplacedBeatIds ||
      projectId !== getCurrentProjectId()
    )
      return;

    const scope = gridBeatScope();
    let active = true;
    const current = () =>
      active &&
      scope === gridBeatScope() &&
      useTreeStore.getState().nodePreviews[sceneId] === preview;
    const check = () => {
      if (!current()) cancel();
    };
    const stopWorkspace = subscribeCurrentWorkspaceIdentity(check);
    const stopProject = useProjectStore.subscribe(check);
    function cancel() {
      active = false;
      stopWorkspace();
      stopProject();
    }

    async function read() {
      await awaitPendingSceneContentWrite(sceneId);
      if (!current()) return;
      const [row] = await db
        .select({ doc: treeNodes.unplacedBeatsDoc })
        .from(treeNodes)
        .where(
          and(eq(treeNodes.id, sceneId), eq(treeNodes.projectId, projectId)),
        )
        .limit(1);
      if (!current() || !row?.doc) return;
      const beats: unknown = JSON.parse(row.doc);
      if (!Array.isArray(beats)) return;
      const { unplacedBeatPreview, unplacedBeatIds } =
        buildUnplacedBeatPreview(beats);
      useTreeStore.getState().setNodePreview(sceneId, {
        unplaced: unplacedBeatPreview,
        unplacedBeatIds,
      });
    }
    void read()
      .catch(() => {
        // 読めない時は番号なしのままにし、位置での編集を許さない。
      })
      .finally(cancel);
    return cancel;
  }, [sceneId, projectId, preview]);
}
