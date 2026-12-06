import { useState, useSyncExternalStore } from "react";
import { createSceneSession } from "@/features/editor/sceneSession/sceneSession";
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
 * This hook only subscribes to the session and hands out stable handles.
 * Today every pane owns one session; the callers do not depend on that.
 */
export function useEditorDocumentSession(): EditorDocumentSession {
  const [handles] = useState(() => {
    const session = createSceneSession();
    const mutationGate = session.createGate();
    return {
      session,
      mutationGate,
      setDirtyRef: {
        current: (dirty: boolean) => {
          if (dirty) mutationGate.markEdited();
          session.setDirty(dirty);
        },
      },
    };
  });
  const { session, mutationGate, setDirtyRef } = handles;
  const { isDirty, isSaving, loadedPhaseId } = useSyncExternalStore(
    session.subscribe,
    session.getState,
  );

  return {
    mutationGate,
    isDirty,
    isSaving,
    loadedPhaseId,
    isDirtyRef: session.isDirtyRef,
    setDirtyRef,
    setSaving: session.setSaving,
    setLoadedPhaseId: session.setLoadedPhaseId,
  };
}
