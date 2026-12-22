import { createEditorMutationGate } from "@/features/editor/document/mutationGate";
import { createSceneSession } from "./sceneSession";

/** 画面専用の session と mutation gate を束ねる。 */
export function createPaneSessionBinding() {
  const session = createSceneSession();
  const mutationGate = createEditorMutationGate(session.shared);

  return {
    mutationGate,
    isDirtyRef: session.isDirtyRef,
    setDirtyRef: {
      current: (dirty: boolean) => {
        if (dirty) mutationGate.markEdited();
        session.setDirty(dirty);
      },
    },
    setSaving: session.setSaving,
    setLoadedPhaseId: session.setLoadedPhaseId,
    getState: session.getState,
    subscribe: session.subscribe,
  };
}

export type PaneSessionBinding = ReturnType<typeof createPaneSessionBinding>;
