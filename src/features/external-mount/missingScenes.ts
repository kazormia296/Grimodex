import { runTreeTopologyMutation } from "@/application/tree/treeTopologyMutationRegistry";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import {
  getNode,
  listArchivedScenes,
  updateNode,
  type TreeNodeLite,
} from "@/features/tree/api";
import { generateKeyBetween } from "@/features/tree/fractionalIndex";
import { nextSortOrder, useTreeStore } from "@/features/tree/treeStore";
import { useExternalRootStore } from "./externalRootStore";
import { runInMountOrder } from "./mountManager";
import { parseSourceUri } from "./sourceUri";

export async function listMissingScenes(projectId: string) {
  const rows = await listArchivedScenes(projectId);
  return rows.flatMap((row) => {
    const source = row.sourceUri && parseSourceUri(row.sourceUri);
    return source && source.relPath && source.relPath !== ".mount"
      ? [{ ...row, ...source }]
      : [];
  });
}

export type MissingScene = Awaited<
  ReturnType<typeof listMissingScenes>
>[number];

export function missingSceneActions() {
  const { projectId } = useTreeStore.getState();
  const scope = captureMutationAuthority(projectId, getCurrentProjectId);
  const isCurrent = () =>
    isCurrentMutationAuthority(scope) &&
    useExternalRootStore.getState().isInitialized &&
    useTreeStore.getState().projectId === projectId;

  function withScene<T>(
    scene: MissingScene,
    write: (row: TreeNodeLite) => Promise<T>,
  ) {
    return runInMountOrder(scene.rootId, async () => {
      if (!isCurrent()) throw new Error("Inactive project");
      const row = await getNode(scene.id);
      if (
        !isCurrent() ||
        !row ||
        row.projectId !== projectId ||
        row.nodeType !== "scene" ||
        !row.archivedAt ||
        row.archivedAt !== scene.archivedAt ||
        row.sourceUri !== scene.sourceUri
      ) {
        throw new Error("Archive changed");
      }
      return write(row);
    });
  }

  async function keep(scenes: MissingScene[], onKept: (id: string) => void) {
    const roots = useTreeStore
      .getState()
      .nodes.filter((node) => node.parentId === null);
    let sortOrder = nextSortOrder(roots, null);
    let changed = false;
    try {
      for (const scene of scenes) {
        await withScene(scene, () =>
          runTreeTopologyMutation(async () => {
            const kept = await updateNode(scene.id, {
              parentId: null,
              sortOrder,
              archivedAt: null,
              sourceUri: null,
              sourceMtime: null,
            });
            if (!kept) throw new Error("Scene not found");
            changed = true;
            onKept(scene.id);
          }),
        );
        sortOrder = generateKeyBetween(sortOrder, null);
      }
    } finally {
      if (changed && isCurrent()) {
        await useTreeStore
          .getState()
          .reloadTreeOrThrow(
            projectId,
            scope.workspaceOpenRevision ?? undefined,
          );
      }
    }
  }

  async function remove(scene: MissingScene) {
    if (!isCurrent()) return false;
    return useTreeStore.getState().deleteNode(scene.id, {
      withArchivedScene: (commit) =>
        withScene(scene, async (row) => {
          if (!(await commit(row))) throw new Error("Scene deletion blocked");
          return true;
        }),
    });
  }

  return { projectId, isCurrent, keep, remove };
}
