import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import type { DocumentKey } from "@/features/editor/document/documentKey";
import { treeDocumentKey } from "@/features/editor/document/treeDocumentStorage";
import { isInlineAiPending } from "@/features/editor/inlineAi/pendingGuard";
import {
  setHistoryDropHandler,
  setUndoConflictHandler,
  type HistoryCommand,
  type HistoryKind,
} from "@/store/globalHistoryStore";
import { useExternalWriteStore } from "./externalWriteStore";
import { notifyHistoryDropped } from "./notifyHistoryDropped";

/**
 * Surface a failed (version-conflict) undo/redo to the user. Defined here — not
 * in globalHistoryStore — so the low-level history store need not import
 * tabStore / externalWriteStore (which would form a module-init cycle with
 * projectStore→treeStore; see setUndoConflictHandler in globalHistoryStore).
 * Registered at module load: externalWriteFeed imports this module and is itself
 * imported by projectStore, so the handler is wired before any undo can run.
 */
function domainForHistoryKind(kind: HistoryKind): string | null {
  switch (kind) {
    case "codex":
      return "codex";
    case "phase":
      return "codex";
    case "snippets":
      return "snippet";
    case "scenes":
      return "grid";
    case "chronicle":
      return "event";
    default:
      return null;
  }
}

function handleUndoConflict(cmd: HistoryCommand): void {
  const entityId = cmd.entityId;
  const domain = domainForHistoryKind(cmd.kind);
  if (!entityId || !domain) return;
  const extStore = useExternalWriteStore.getState();
  const documentKey: DocumentKey | null =
    cmd.documentKey ??
    (cmd.kind === "codex"
      ? { kind: "codex", id: entityId, phaseId: null }
      : cmd.kind === "snippets"
        ? { kind: "snippet", id: entityId }
        : cmd.kind === "chronicle"
          ? { kind: "chronicle-event", id: entityId }
          : cmd.kind === "scenes"
            ? treeDocumentKey(entityId)
            : null);
  if (!documentKey) return;
  const editorState = useEditorSessionStore.getState();
  const dirty =
    typeof editorState.isDocumentDirty === "function"
      ? editorState.isDocumentDirty(documentKey)
      : editorState.dirtyDocumentIds.has(documentKey.id);
  if (dirty || isInlineAiPending()) {
    extStore.pushConflict({
      documentKey,
      sceneId: documentKey.id,
      domain,
      opType: "undo.version_conflict",
      entityId,
    });
  } else {
    extStore.bumpReloadNonce(documentKey);
  }
}

setUndoConflictHandler(handleUndoConflict);
setHistoryDropHandler(notifyHistoryDropped);
