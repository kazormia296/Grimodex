import { create } from "zustand";
import {
  detailDraftKey,
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";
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
    const exists = get().conflicts.some(
      (candidate) =>
        externalDocumentStateKey(candidate.documentKey ?? candidate.sceneId) ===
        key,
    );
    if (exists) return;
    set((s) => ({ conflicts: [...s.conflicts, conflict] }));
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

/** 読取りの前後で、押下の対象（詳細欄では併存し得る専用帯も）を照合する。 */
export function captureConflictChoice(
  document: DocumentKey,
  includeDraft = false,
  pressed?: ExternalEditConflict,
) {
  const key = externalDocumentStateKey(document);
  const draftKey =
    includeDraft && (document.kind === "snippet" || document.kind === "codex")
      ? externalDocumentStateKey(detailDraftKey(document))
      : null;
  const find = (key: string | null) =>
    key === null
      ? undefined
      : useExternalWriteStore
          .getState()
          .conflicts.find(
            (item) =>
              externalDocumentStateKey(item.documentKey ?? item.sceneId) ===
              key,
          );
  // 専用帯を押した場合、未描画の共有帯を同じ押下の対象に含めない。
  const pressedDraft = includeDraft && pressed && isDraftConflict(pressed);
  const conflict = pressedDraft ? undefined : (pressed ?? find(key));
  const draft = pressedDraft ? pressed : find(draftKey);
  const choice = {
    conflict,
    draft,
    assertCurrent() {
      if (find(key) !== conflict || find(draftKey) !== draft) {
        throw new AlreadyNotifiedSaveError("Conflict choice changed");
      }
    },
    // 中央への委譲が不要なら、共有帯を終えて後着の専用帯で選び直せる。
    deferToNewDraft(
      expected: ExternalEditConflict | undefined,
      centralOwnsBody: boolean,
    ) {
      const next = find(draftKey);
      if (!conflict || find(key) !== conflict || !next || next === expected)
        return false;
      if (centralOwnsBody)
        throw new AlreadyNotifiedSaveError("Conflict choice changed");
      return true;
    },
    hasConflict: () => !!find(key) || !!find(draftKey),
  };
  choice.assertCurrent();
  return choice;
}

/** 押下後に同じキーで登録された別の競合には、解除も再読込も渡さない。 */
export function completeConflictChoice(
  conflict: ExternalEditConflict,
  choice: "keep" | "reload",
): void {
  const store = useExternalWriteStore.getState();
  if (!store.conflicts.includes(conflict)) return;
  const document = conflict.documentKey ?? conflict.sceneId;
  if (choice === "keep") store.shiftConflict(document);
  else store.bumpReloadNonce(document);
}

subscribeExternalDocumentReloads((stateKey, nonce) => {
  useExternalWriteStore.setState((state) => ({
    reloadNonce: {
      ...state.reloadNonce,
      [stateKey]: nonce,
    },
  }));
});
