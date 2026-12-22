import { collectQuiescenceParticipantRecovery } from "@/application/lifecycle/quiescenceParticipants";
import {
  flushPendingTrashItemsStrict,
  useTrashBinStore,
} from "@/features/trash-bin/trashBinStore";

export async function flushCreateUndoTrash(
  projectId: string,
  nodeId: string,
): Promise<void> {
  if (
    useTrashBinStore
      .getState()
      .pendingQueue.some(
        (item) =>
          item.data.projectId === projectId && item.originSceneId === nodeId,
      )
  ) {
    await flushPendingTrashItemsStrict();
  }

  // The editor's Backspace buffer has no per-origin flush before it reaches the queue.
  const hasBufferedFragment = collectQuiescenceParticipantRecovery().some(
    (draft) =>
      typeof draft === "object" &&
      draft !== null &&
      "kind" in draft &&
      draft.kind === "trash-capture" &&
      "projectId" in draft &&
      draft.projectId === projectId &&
      "origin" in draft &&
      typeof draft.origin === "object" &&
      draft.origin !== null &&
      "kind" in draft.origin &&
      draft.origin.kind === "scene" &&
      "id" in draft.origin &&
      draft.origin.id === nodeId &&
      "text" in draft &&
      typeof draft.text === "string" &&
      [...draft.text].length >= 2 &&
      draft.text.trim().length > 0,
  );
  if (hasBufferedFragment)
    throw new Error("Backspace fragment is still buffered");
}
