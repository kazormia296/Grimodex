import { create } from "zustand";
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import {
  clearExternalEditConflictRegistry,
  registerExternalEditConflict,
  unregisterExternalEditConflict,
} from "@/lib/externalEditConflictRegistry";
import {
  clearExternalDocumentReloadRegistry,
  publishExternalDocumentReload,
  subscribeExternalDocumentReloads,
} from "@/lib/externalDocumentReloadRegistry";

export const RETIRED_SAVE_OP_TYPE = "scene.retired-save";

type DocumentReference = string | DocumentKey;

export function externalDocumentStateKey(document: DocumentReference): string {
  return typeof document === "string" ? document : encodeDocumentKey(document);
}

export interface ExternalEditConflict {
  /** Canonical identity for editor-aware writes. `sceneId` remains for logs/UI. */
  documentKey?: DocumentKey;
  sceneId: string;
  domain: string;
  opType: string;
  entityId: string | null;
}

/** 別ウィンドウの年表への取り込み（Native の `narrative.commit.apply`）か。 */
export function isNarrativeApply(event: {
  domain: string;
  opType: string;
}): boolean {
  return (
    event.domain === "narrative" && event.opType === "narrative.commit.apply"
  );
}

/** 詳細欄だけの下書きの衝突（`detailDraftKey`）か。 */
export function isDraftConflict(conflict: ExternalEditConflict): boolean {
  const key = conflict.documentKey;
  return !!key && "draftOnly" in key && key.draftOnly === true;
}

interface ExternalWriteState {
  conflicts: ExternalEditConflict[];
  /** sceneId → monotonic nonce; EditorPane watches to reload clean buffers. */
  reloadNonce: Record<string, number>;
  pushConflict: (conflict: ExternalEditConflict) => void;
  shiftConflict: (document: DocumentReference) => void;
  bumpReloadNonce: (document: DocumentReference) => void;
  clear: () => void;
}

export const useExternalWriteStore = create<ExternalWriteState>((set, get) => ({
  conflicts: [],
  reloadNonce: {},

  pushConflict: (conflict) => {
    const key = externalDocumentStateKey(
      conflict.documentKey ?? conflict.sceneId,
    );
    const { conflicts } = get();
    const index = conflicts.findIndex(
      (candidate) =>
        externalDocumentStateKey(candidate.documentKey ?? candidate.sceneId) ===
        key,
    );
    const replace =
      conflicts[index]?.opType === RETIRED_SAVE_OP_TYPE &&
      conflict.opType !== RETIRED_SAVE_OP_TYPE;
    if (index === -1 || replace) {
      const next = [...conflicts];
      if (replace) next[index] = conflict;
      else next.push(conflict);
      set({ conflicts: next });
    }
    // 捨てる 2 件目でも登録は替える。「保持」の途中に届いたことを見分ける。
    registerExternalEditConflict(key, {
      documentId: conflict.documentKey?.id ?? conflict.sceneId,
      documentKind: conflict.documentKey?.kind ?? null,
      ...(isDraftConflict(conflict) && { detailOnly: true }),
    });
  },

  shiftConflict: (document) => {
    const key = externalDocumentStateKey(document);
    set((s) => ({
      conflicts: s.conflicts.filter(
        (conflict) =>
          externalDocumentStateKey(conflict.documentKey ?? conflict.sceneId) !==
          key,
      ),
    }));
    unregisterExternalEditConflict(key);
  },

  bumpReloadNonce: (document) => {
    const key = externalDocumentStateKey(document);
    publishExternalDocumentReload(key);
  },

  clear: () => {
    clearExternalEditConflictRegistry();
    clearExternalDocumentReloadRegistry();
    set({ conflicts: [], reloadNonce: {} });
  },
}));

subscribeExternalDocumentReloads((stateKey, nonce) => {
  useExternalWriteStore.setState((state) => ({
    reloadNonce: {
      ...state.reloadNonce,
      [stateKey]: nonce,
    },
  }));
});
