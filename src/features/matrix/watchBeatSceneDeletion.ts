import { deletedSceneRoots } from "@/features/concurrency/externalTreeReload";
import { beatInputScope } from "@/features/editor/beat/beatInputState";
import { useTreeStore } from "@/features/tree/treeStore";
import { isSameWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { onBeatDraftDeletion } from "./beatDraft";

type Tree = ReturnType<typeof useTreeStore.getState>;

export function watchBeatSceneDeletion(
  field: string,
  sceneId: string,
  deleted: () => void,
) {
  const { projectId, workspace } = beatInputScope();
  const sameTree = (tree: Tree) =>
    tree.projectId === projectId &&
    tree.hydratedWorkspaceOpenRevision === (workspace?.openRevision ?? null);
  const hasScene = (tree: Tree) => tree.nodes.some((n) => n.id === sceneId);
  const pending = new Set<string>();
  let lastParents: Map<string, string | null> | undefined;

  function checkPending(tree: Tree) {
    if (!pending.size || tree.isLoading || !sameTree(tree)) return;
    // 読込完了時に根または場面が残る削除は、次の読込に持ち越さない。
    for (const node of tree.nodes) pending.delete(node.id);
    const missing = pending.size > 0 && !hasScene(tree);
    pending.clear();
    if (missing) deleted();
  }

  const stopTree = useTreeStore.subscribe((next, prev) => {
    if (!isSameWorkspaceIdentity(workspace)) return;
    if (
      next.nodes !== prev.nodes &&
      sameTree(prev) &&
      hasScene(prev) &&
      (!sameTree(next) || !hasScene(next))
    ) {
      if (sameTree(next) && !prev.isLoading && !next.isLoading)
        return deleted();
      // 再読込は変更行の配信より先。移動先候補のフォルダも記録する。
      lastParents = new Map();
      for (const node of prev.nodes) {
        if (node.id === sceneId || node.nodeType === "folder")
          lastParents.set(node.id, node.parentId);
      }
    }
    checkPending(next);
  });
  const stopExternal = onBeatDraftDeletion(field, sceneId, (events) => {
    const roots = deletedSceneRoots(events, projectId, sceneId, lastParents);
    for (const root of roots) pending.add(root);
    checkPending(useTreeStore.getState());
  });
  return () => {
    stopExternal();
    stopTree();
  };
}
