import { useEffect, useMemo } from "react";
import {
  detailDraftKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
  type ExternalEditConflict,
} from "./externalWriteStore";

/** 詳細欄だけの下書きの衝突か。 */
export function isDraftConflict(conflict: ExternalEditConflict): boolean {
  const key = conflict.documentKey;
  return !!key && "draftOnly" in key && key.draftOnly === true;
}

/**
 * 詳細欄が自分の下書きの衝突（`detailDraftKey`）を読む。帯を出すのはこの欄だけ
 * なので、外れる時に片付ける（下書きは、戻し直す時にもう一度確かめる）。
 */
export function useDetailDraftConflict(documentKey: DocumentKey | null) {
  const draftKey = useMemo(
    () => (documentKey ? detailDraftKey(documentKey) : null),
    [documentKey],
  );
  const stateKey = draftKey ? externalDocumentStateKey(draftKey) : null;
  const conflicted = useExternalWriteStore((state) =>
    state.conflicts.some(
      (conflict) =>
        externalDocumentStateKey(conflict.documentKey ?? conflict.sceneId) ===
        stateKey,
    ),
  );
  const reloadNonce = useExternalWriteStore((state) =>
    stateKey ? (state.reloadNonce[stateKey] ?? 0) : 0,
  );
  useEffect(() => {
    if (!stateKey) return;
    return () => useExternalWriteStore.getState().shiftConflict(stateKey);
  }, [stateKey]);
  return { draftKey, conflicted, reloadNonce };
}
