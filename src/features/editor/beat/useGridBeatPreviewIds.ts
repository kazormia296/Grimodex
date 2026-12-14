import { useLayoutEffect, useReducer } from "react";
import { and, eq } from "drizzle-orm";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { db } from "@/db/client";
import { treeNodes } from "@/db/schema";
import { useProjectStore } from "@/features/project/projectStore";
import { awaitPendingSceneContentWrite } from "@/features/tree/pendingSceneWrites";
import { useTreeStore, type NodeBeatPreview } from "@/features/tree/treeStore";
import * as workspace from "@/runtime/workspaceIdentity";
import { gridBeatScope } from "../inlineAi/inlineAiPeerGuard";
import { buildUnplacedBeatPreview } from "./unplacedBeatPreview";

const pendingText = (preview: NodeBeatPreview | null) =>
  preview?.unplacedBeatIds ? null : preview?.unplaced;

// DB の一覧には番号がない。編集用の置き場は変更せず、表示と番号だけを補う。
export function useGridBeatPreviewIds(
  sceneId: string,
  projectId: string,
  preview: NodeBeatPreview | null,
) {
  const unplaced = pendingText(preview);
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => {
    if (!unplaced || unplaced === "[]" || projectId !== getCurrentProjectId())
      return;

    const scope = gridBeatScope();
    const owner = workspace.getCurrentWorkspaceIdentity();
    const generation = useTreeStore.getState().hydratedWorkspaceOpenRevision;
    const hasOwner = owner && owner.openRevision === generation;
    let active = true;
    const current = () =>
      active &&
      scope === gridBeatScope() &&
      generation === useTreeStore.getState().hydratedWorkspaceOpenRevision &&
      pendingText(useTreeStore.getState().nodePreviews[sceneId]) === unplaced;
    const check = () => {
      // 切替が中止されたら次の一覧更新で読み直せるよう、購読は残す。
      if (!current()) active = false;
    };
    const stopWorkspace = workspace.subscribeCurrentWorkspaceIdentity((now) => {
      if (hasOwner || projectId !== getCurrentProjectId()) check();
      else if (now?.openRevision === generation) refresh();
    });
    const stopProject = useProjectStore.subscribe(check);
    const stopTree = useTreeStore.subscribe((state, prev) => {
      const before = prev.nodePreviews[sceneId];
      const next = state.nodePreviews[sceneId];
      if (next === before || projectId !== getCurrentProjectId()) return;
      if (scope !== gridBeatScope()) {
        const now = workspace.getCurrentWorkspaceIdentity();
        if (hasOwner || now?.openRevision !== generation) return;
      }
      // 配置済みだけなら継続。ツリー再取得では同じ表示でも nodes も替わる。
      if (
        state.nodes === prev.nodes &&
        pendingText(next) === unplaced &&
        next.placed !== before?.placed
      )
        return;
      cancel();
      refresh();
    });
    function cancel() {
      active = false;
      stopTree();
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
    if (!hasOwner) return cancel;
    void read().catch(() => {
      // 読めない時は番号なしのままにし、位置での編集を許さない。
    });
    return cancel;
  }, [sceneId, projectId, unplaced, revision]);
}
