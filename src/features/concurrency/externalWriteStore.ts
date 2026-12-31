import { useLayoutEffect } from "react";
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

interface WriteTarget {
  key: DocumentKey;
  isDirty?: () => boolean;
  compareInstance?: string;
}

// タブ以外の詳細欄・連続表示も、実際に再読を受け取る間だけ登録する。
const targets = new Set<WriteTarget>();

export function registerExternalWriteTarget(
  key: DocumentKey,
  isDirty?: () => boolean,
  compareInstance?: string,
) {
  const target = { key, isDirty, compareInstance };
  targets.add(target);
  return () => {
    targets.delete(target);
  };
}

/** 同じ鍵を中央でも開いている時は、中央が未編集でも共有の帯で判断する。 */
export function canComparePendingEdits(
  stateKey: string,
  instances: ReadonlySet<string> | undefined,
) {
  if (!instances?.size) return false;
  const pending = new Set(instances);
  for (const { key, compareInstance } of targets) {
    if (encodeDocumentKey(key) !== stateKey) continue;
    if (!compareInstance) return false;
    pending.delete(compareInstance);
  }
  return pending.size === 0;
}

export function useExternalReloadNonce(
  key: DocumentKey | null,
  compareInstance?: string,
) {
  useLayoutEffect(
    () =>
      key
        ? registerExternalWriteTarget(key, undefined, compareInstance)
        : undefined,
    [key, compareInstance],
  );
  const encoded = key && encodeDocumentKey(key);
  return useExternalWriteStore((s) =>
    encoded ? (s.reloadNonce[encoded] ?? 0) : 0,
  );
}

/** 分割表示の同じ文書には一度だけ。どれか一面でも編集中なら再読しない。 */
export function openExternalWriteTargets() {
  const open = new Map<string, { key: DocumentKey; dirty: boolean }>();
  for (const { key, isDirty } of targets) {
    const id = encodeDocumentKey(key);
    if (!open.get(id)?.dirty) open.set(id, { key, dirty: !!isDirty?.() });
  }
  for (const conflict of useExternalWriteStore.getState().conflicts) {
    const key = conflict.documentKey;
    if (!key) continue;
    const id = encodeDocumentKey(key);
    // 詳細だけの帯も「保持」の途中の再通知を受け取る。
    if (open.has(id) || isDraftConflict(conflict))
      open.set(id, { key, dirty: true });
  }
  return open.values();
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
  /** 帯で「再読み込み」を選んだ通知の番号。後から出た帯とは結び付けない。 */
  userReloadNonce: Record<string, number>;
  pushConflict: (conflict: ExternalEditConflict) => void;
  shiftConflict: (document: DocumentReference) => void;
  bumpReloadNonce: (document: DocumentReference, source?: "user") => void;
  clear: () => void;
}

export const useExternalWriteStore = create<ExternalWriteState>((set, get) => ({
  conflicts: [],
  reloadNonce: {},
  userReloadNonce: {},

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

  bumpReloadNonce: (document, source) => {
    const key = externalDocumentStateKey(document);
    publishExternalDocumentReload(key, source);
  },

  clear: () => {
    clearExternalEditConflictRegistry();
    clearExternalDocumentReloadRegistry();
    set({ conflicts: [], reloadNonce: {}, userReloadNonce: {} });
  },
}));

subscribeExternalDocumentReloads((stateKey, nonce, source) => {
  useExternalWriteStore.setState((state) => ({
    ...(source === "user" && {
      userReloadNonce: { ...state.userReloadNonce, [stateKey]: nonce },
    }),
    reloadNonce: {
      ...state.reloadNonce,
      [stateKey]: nonce,
    },
  }));
});
