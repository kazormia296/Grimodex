import { useCallback, useLayoutEffect, useRef } from "react";
import { loadSceneContents } from "./api";
import {
  hasSceneDeleteContent,
  hasStoredDeleteContent,
} from "./sceneDeleteConfirmation";
import { getTreeIndex } from "./treeIndex";
import { useTreeStore } from "./treeStore";

function deletionLeaves(ids: string[]) {
  const { nodes } = useTreeStore.getState();
  const { leafDescendantIds, nodeById } = getTreeIndex(nodes);
  const leaves = new Set(
    ids.flatMap((id) => leafDescendantIds.get(id) ?? [id]),
  );
  return Array.from(leaves, (id) => nodeById.get(id)).filter((node) => !!node);
}

/** 文字数 0 の場面だけをまとめて読む。保存値と編集中の表示値は上書きしない。 */
async function checkDeleteContent(ids: string[]) {
  const { charCounts } = useTreeStore.getState();
  const toRead = deletionLeaves(ids)
    .filter(
      (node) =>
        node.nodeType === "scene" &&
        (!node.charCount || charCounts[node.id] === 0),
    )
    .map((node) => node.id);
  const bodies = toRead.length
    ? await loadSceneContents(toRead).catch(() => null)
    : null;

  // 待っている間に増えた場面も、本文が未確認なら確認の対象にする。
  const current = useTreeStore.getState();
  const nonEmpty = new Set<string>();
  for (const node of deletionLeaves(ids)) {
    const { id } = node;
    const count = current.charCounts[id] ?? node.charCount ?? 0;
    if (
      hasSceneDeleteContent(
        count,
        node.synopsis,
        current.nodePreviews[id]?.placed,
      ) ||
      (node.nodeType === "scene" && hasStoredDeleteContent(bodies?.get(id)))
    ) {
      nonEmpty.add(id);
    }
  }
  return nonEmpty;
}

/** 同じパネルからの連打と、画面や作品が切り替わった後の削除を防ぐ。 */
export function useSceneDeleteRequest(
  showConfirm: (
    ids: string[],
    nonEmpty: ReadonlySet<string>,
  ) => void | Promise<void>,
  onDeleted?: () => void,
  active = true,
) {
  const projectId = useTreeStore((s) => s.projectId);
  const pending = useRef<symbol | null>(null);
  useLayoutEffect(
    () => () => {
      pending.current = null;
    },
    [active, projectId],
  );

  return useCallback(
    async (ids: string[]) => {
      if (!active || pending.current) return;
      const request = Symbol();
      pending.current = request;
      const { hydratedWorkspaceOpenRevision } = useTreeStore.getState();
      try {
        const nonEmpty = await checkDeleteContent(ids);
        const state = useTreeStore.getState();
        if (
          pending.current !== request ||
          state.projectId !== projectId ||
          state.hydratedWorkspaceOpenRevision !== hydratedWorkspaceOpenRevision
        )
          return;
        if (nonEmpty.size) {
          await showConfirm(ids, nonEmpty);
        } else if (await state.deleteNodes(ids).catch(() => false)) {
          // 空でも、開示場面の確認は従来どおり削除ゲートに任せる。
          onDeleted?.();
        }
      } finally {
        if (pending.current === request) pending.current = null;
      }
    },
    [active, projectId, showConfirm, onDeleted],
  );
}
