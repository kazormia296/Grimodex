import { useRef, useState, useSyncExternalStore } from "react";
import { createPaneSessionBinding } from "@/features/editor/sceneSession/paneSessionBinding";
import type { Node } from "@tiptap/pm/model";
import type { EditorMutationGate } from "./mutationGate";
import type { SceneBodyBaseline } from "../sceneBodySaveRetry";

export interface EditorDocumentSession {
  mutationGate: EditorMutationGate;
  sceneBodyBaselineRef: React.RefObject<SceneBodyBaseline | null>;
  savedSnippetDoc: React.RefObject<Node | null>;
  isDirty: boolean;
  isSaving: boolean;
  loadedPhaseId: string | null;
  isDirtyRef: { readonly current: boolean };
  setDirtyRef: React.MutableRefObject<(dirty: boolean) => void>;
  setSaving: (saving: boolean) => void;
  setLoadedPhaseId: (phaseId: string | null) => void;
}

/** 画面ごとに独立した session を持ち、その状態を購読する。 */
export function useEditorDocumentSession(): EditorDocumentSession {
  const [pane] = useState(createPaneSessionBinding);
  const sceneBodyBaselineRef = useRef<SceneBodyBaseline | null>(null);
  const savedSnippetDoc = useRef<Node | null>(null);
  const { isDirty, isSaving, loadedPhaseId } = useSyncExternalStore(
    pane.subscribe,
    pane.getState,
  );

  return {
    mutationGate: pane.mutationGate,
    sceneBodyBaselineRef,
    savedSnippetDoc,
    isDirty,
    isSaving,
    loadedPhaseId,
    isDirtyRef: pane.isDirtyRef,
    setDirtyRef: pane.setDirtyRef,
    setSaving: pane.setSaving,
    setLoadedPhaseId: pane.setLoadedPhaseId,
  };
}
