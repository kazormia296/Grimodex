import { useTreeStore } from "@/features/tree/treeStore";

/** Grid の表示順で章の末尾へ移し、履歴は場面ごとに残す。 */
export async function moveScenesToChapter(
  orderedSceneIds: string[],
  targetParentId: string | null,
): Promise<void> {
  if (orderedSceneIds.length === 0) return;
  await useTreeStore
    .getState()
    .moveNode(orderedSceneIds, targetParentId, undefined);
}

/**
 * Delete multiple scenes. Each deletion is recorded individually in undo history.
 */
export async function deleteScenes(sceneIds: string[]): Promise<void> {
  if (sceneIds.length === 0) return;
  // 一括の削除は、ゲートで 1 回だけ確認する（件数 0 なら確認なし）。
  await useTreeStore.getState().deleteNodes(sceneIds);
}
