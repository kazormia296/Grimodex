import { useState } from "react";
import { useTreeStore } from "@/features/tree/treeStore";
import { useGridStore } from "./gridStore";
import { CONFIRMED_IN_EXISTING_DIALOG } from "@/features/tree/deleteConfirmGate";
import type { RevealCount } from "@/features/tree/deleteRevealText";
import { useRevealCountRequest } from "./revealCountRequest";

export interface ChapterColumnMenu {
  diveIn: () => void;
  addScene: () => Promise<void>;
  requestRename: () => void;
  /** 確認を開く前に、開示場面の件数を数えてから開く。 */
  requestDelete: () => void;
  reveal: RevealCount | null;
  commitDelete: () => Promise<void>;
  deleteOpen: boolean;
  setDeleteOpen: (open: boolean) => void;
  busy: boolean;
  folderTitle: string;
}

/**
 * Shared handlers + delete-dialog state for the chapter column menu pair
 * (`GridChapterColumnMenu` dropdown / `GridChapterColumnContextMenu`).
 * The menu primitives stay in each component; only the logic is shared.
 */
export function useChapterColumnMenu(folderId: string): ChapterColumnMenu {
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reveal, setReveal] = useState<RevealCount | null>(null);
  const [revealProjectId, setRevealProjectId] = useState("");

  const folder = useTreeStore((s) => s.nodes.find((n) => n.id === folderId));
  const projectId = useTreeStore((s) => s.projectId);
  const createNode = useTreeStore((s) => s.createNode);
  const setContainerId = useGridStore((s) => s.setContainerId);

  function diveIn() {
    void setContainerId(projectId, folderId);
  }

  async function addScene() {
    await createNode({ nodeType: "scene", parentId: folderId });
  }

  function requestRename() {
    useTreeStore.getState().setPendingRenameId(folderId);
  }

  // 件数は画面をまたぐ共有の守りで数える（古い応答では開かない）。
  const countRequest = useRevealCountRequest();
  function requestDelete() {
    countRequest([folderId], (counted) => {
      setReveal(counted.reveal);
      setRevealProjectId(counted.projectId);
      setDeleteOpen(true);
    });
  }

  async function commitDelete() {
    if (busy) return;
    setBusy(true);
    try {
      // 件数の行を見せた確認の確定。ゲートは通さない（確認は 1 回）。
      await useTreeStore.getState().deleteNodes([folderId], {
        confirmed: CONFIRMED_IN_EXISTING_DIALOG,
        projectId: revealProjectId,
      });
      setDeleteOpen(false);
    } finally {
      setBusy(false);
    }
  }

  return {
    diveIn,
    addScene,
    requestRename,
    requestDelete,
    reveal,
    commitDelete,
    deleteOpen,
    setDeleteOpen,
    busy,
    folderTitle: folder?.title ?? "",
  };
}
