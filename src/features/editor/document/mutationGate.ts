import type { LoadedEditorBinding } from "./types";
import { documentKeyFromBinding, encodeDocumentKey } from "./documentKey";

export interface SaveSnapshot {
  binding: LoadedEditorBinding;
  editGeneration: number;
}

export interface EditorMutationGate {
  beginLoad(): void;
  commitLoad(binding: LoadedEditorBinding, editor?: object): void;
  failLoad(): void;
  runProgrammatic<T>(fn: () => T): T;
  isProgrammatic(): boolean;
  markEdited(): void;
  captureSave(editor?: object | null): SaveSnapshot | null;
  mayClearDirty(snapshot: SaveSnapshot): boolean;
  /**
   * Advance a successfully persisted version without clearing edits that
   * arrived during the save. Returns whether dirty may be cleared.
   */
  commitSave(
    snapshot: SaveSnapshot,
    persistedBinding: LoadedEditorBinding,
  ): boolean;
  /**
   * Adopt the persisted binding announced by another local editor instance
   * displaying the exact same document. This advances only the OCC base; it
   * never clears this instance's dirty generation.
   */
  advancePeerSave(persistedBinding: LoadedEditorBinding): boolean;
}

function sameBinding(
  left: LoadedEditorBinding,
  right: LoadedEditorBinding,
): boolean {
  return left === right;
}

/**
 * The part of the gate that belongs to the document rather than to one pane:
 * the loaded version, whether a load completed, and the edit generation.
 * `programmaticDepth` stays per gate (per pane) so one pane's own
 * programmatic write never hides another pane's keystroke.
 */
export interface SharedGateState {
  binding: LoadedEditorBinding | null;
  loadReady: boolean;
  editGeneration: number;
}

export function createSharedGateState(): SharedGateState {
  return { binding: null, loadReady: false, editGeneration: 0 };
}

/**
 * Owns the invariants shared by loading, TipTap programmatic updates, and
 * autosave. It intentionally has no React dependency so the transition rules
 * can be tested without mounting the editor.
 *
 * Gates created from the same `SharedGateState` see one version and one edit
 * generation. Without an argument a gate owns its state (one pane, one gate).
 * Pass a function to re-point the gate at another state later (a pane that
 * moves to another scene's session keeps the same gate object); the function
 * is read on every call.
 */
export function createEditorMutationGate(
  source: SharedGateState | (() => SharedGateState) = createSharedGateState(),
): EditorMutationGate {
  let programmaticDepth = 0;
  // 本文を読み込んだ editor は画面固有。保存や版の引継ぎでは変わらない。
  let owner: object | undefined;
  const read = typeof source === "function" ? source : () => source;

  return {
    beginLoad() {
      owner = undefined;
      const shared = read();
      shared.binding = null;
      shared.loadReady = false;
    },

    commitLoad(nextBinding, editor = owner) {
      owner = editor;
      const shared = read();
      shared.binding = nextBinding;
      shared.loadReady = true;
    },

    failLoad() {
      owner = undefined;
      const shared = read();
      shared.binding = null;
      shared.loadReady = false;
    },

    runProgrammatic<T>(fn: () => T): T {
      programmaticDepth++;
      try {
        return fn();
      } finally {
        programmaticDepth--;
      }
    },

    isProgrammatic() {
      return programmaticDepth > 0;
    },

    markEdited() {
      const shared = read();
      if (!shared.loadReady || programmaticDepth > 0) return;
      shared.editGeneration++;
    },

    captureSave(editor) {
      if (editor !== undefined && owner && editor !== owner) return null;
      const shared = read();
      if (!shared.loadReady || !shared.binding) return null;
      return { binding: shared.binding, editGeneration: shared.editGeneration };
    },

    mayClearDirty(snapshot) {
      const shared = read();
      return (
        shared.loadReady &&
        shared.binding !== null &&
        sameBinding(shared.binding, snapshot.binding) &&
        shared.editGeneration === snapshot.editGeneration
      );
    },

    commitSave(snapshot, persistedBinding) {
      const shared = read();
      const binding = shared.binding;
      if (!shared.loadReady || !binding || binding !== snapshot.binding) {
        return false;
      }
      const currentKey = encodeDocumentKey(documentKeyFromBinding(binding));
      const persistedKey = encodeDocumentKey(
        documentKeyFromBinding(persistedBinding),
      );
      if (currentKey !== persistedKey) return false;
      shared.binding = persistedBinding;
      return shared.editGeneration === snapshot.editGeneration;
    },

    advancePeerSave(persistedBinding) {
      const shared = read();
      const binding = shared.binding;
      if (!shared.loadReady || !binding) return false;
      const currentKey = encodeDocumentKey(documentKeyFromBinding(binding));
      const persistedKey = encodeDocumentKey(
        documentKeyFromBinding(persistedBinding),
      );
      if (currentKey !== persistedKey) return false;
      if (
        "loadedVersion" in binding &&
        "loadedVersion" in persistedBinding &&
        persistedBinding.loadedVersion < binding.loadedVersion
      ) {
        return false;
      }
      shared.binding = persistedBinding;
      return true;
    },
  };
}
