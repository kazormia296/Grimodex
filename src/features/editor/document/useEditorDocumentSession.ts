import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import { createPaneSessionBinding } from "@/features/editor/sceneSession/paneSessionBinding";
import { acquireSceneSession } from "@/features/editor/sceneSession/sceneSessionRegistry";
import type { EditorMutationGate } from "./mutationGate";

export interface EditorDocumentSession {
  mutationGate: EditorMutationGate;
  isDirty: boolean;
  isSaving: boolean;
  loadedPhaseId: string | null;
  isDirtyRef: { readonly current: boolean };
  setDirtyRef: React.MutableRefObject<(dirty: boolean) => void>;
  setSaving: (saving: boolean) => void;
  setLoadedPhaseId: (phaseId: string | null) => void;
}

/**
 * React-facing view of the editor's session. The state lives in a non-React
 * scene session (`sceneSession.ts`) and the mutation rules in the
 * EditorMutationGate, so async save/load behavior stays directly testable.
 *
 * The pane hands out one set of handles for its whole life. `sharedKey` picks
 * which scene session they point at: panes that pass the same key share one
 * session (version, edit generation, unsaved, saving), and `null` keeps the
 * pane's own session. No caller passes a key yet, so each pane still has its
 * own session.
 */
export function useEditorDocumentSession(
  sharedKey: string | null = null,
): EditorDocumentSession {
  const [pane] = useState(createPaneSessionBinding);
  useLayoutEffect(() => {
    if (sharedKey === null) return;
    const lease = acquireSceneSession(sharedKey);
    pane.bind(lease.session);
    return () => {
      pane.bindPrivate();
      lease.release();
    };
  }, [pane, sharedKey]);
  const { isDirty, isSaving, loadedPhaseId } = useSyncExternalStore(
    pane.subscribe,
    pane.getState,
  );

  return {
    mutationGate: pane.mutationGate,
    isDirty,
    isSaving,
    loadedPhaseId,
    isDirtyRef: pane.isDirtyRef,
    setDirtyRef: pane.setDirtyRef,
    setSaving: pane.setSaving,
    setLoadedPhaseId: pane.setLoadedPhaseId,
  };
}
