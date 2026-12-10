import { useEffect, useMemo } from "react";
import {
  detailDraftKey,
  type DetailDraftSource,
} from "@/features/editor/document/documentKey";
import {
  externalDocumentStateKey,
  type ExternalEditConflict,
  isDraftConflict,
  useExternalWriteStore,
} from "./externalWriteStore";

/** Phase の欄は項目の全 phase の下書きを持つので、外れる時にまとめて片付ける。 */
export function useDropPhaseDraftConflicts(entryId: string): void {
  useEffect(
    () => () => {
      const { conflicts, shiftConflict } = useExternalWriteStore.getState();
      for (const conflict of conflicts) {
        const key = conflict.documentKey;
        if (
          isDraftConflict(conflict) &&
          key?.kind === "codex" &&
          key.id === entryId &&
          key.phaseId !== null
        ) {
          shiftConflict(key);
        }
      }
    },
    [entryId],
  );
}

/**
 * 詳細欄が自分の下書きの衝突（`detailDraftKey`）を読む。帯を出すのはこの欄だけ
 * なので、外れる時に片付ける（下書きは、戻し直す時にもう一度確かめる）。
 */
export function useDetailDraftConflict(
  documentKey: DetailDraftSource | null,
  owner: "document" | "allPhases" = "document",
) {
  const draftKey = useMemo(
    () => (documentKey ? detailDraftKey(documentKey) : null),
    [documentKey],
  );
  const stateKey = draftKey ? externalDocumentStateKey(draftKey) : null;
  const matches = (conflict: ExternalEditConflict) =>
    externalDocumentStateKey(conflict.documentKey ?? conflict.sceneId) ===
    stateKey;
  const conflict = useExternalWriteStore((state) =>
    state.conflicts.find(matches),
  );
  const reloadNonce = useExternalWriteStore((state) =>
    stateKey ? (state.reloadNonce[stateKey] ?? 0) : 0,
  );
  // 全段階の所有者では、表示段階の変更は離脱ではない。
  const cleanupKey = owner === "document" ? stateKey : null;
  useEffect(
    () => () => {
      if (cleanupKey)
        useExternalWriteStore.getState().shiftConflict(cleanupKey);
    },
    [cleanupKey],
  );
  return { draftKey, conflict, reloadNonce };
}
