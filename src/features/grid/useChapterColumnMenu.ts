import { useEffect, useRef, useState } from "react";
import { useTreeStore } from "@/features/tree/treeStore";
import { useGridStore } from "./gridStore";
import { CONFIRMED_IN_EXISTING_DIALOG } from "@/features/tree/deleteConfirmGate";
import {
  countBeforeConfirm,
  type RevealCount,
} from "@/features/tree/deleteRevealText";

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

  // 数えている間の再要求は無視する（二重に数えない）。閉じた後（取り外し）の応答も捨てる。
  const countingRef = useRef(false);
  const requestRef = useRef(0);
  useEffect(
    () => () => {
      requestRef.current += 1;
    },
    [],
  );

  function requestDelete() {
    if (countingRef.current) return;
    countingRef.current = true;
    const request = requestRef.current + 1;
    requestRef.current = request;
    void countBeforeConfirm([folderId]).then((counted) => {
      if (requestRef.current !== request) return;
      countingRef.current = false;
      if (!counted) return;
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
