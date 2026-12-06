import {
  createEditorMutationGate,
  createSharedGateState,
  type EditorMutationGate,
} from "@/features/editor/document/mutationGate";

/** 画面の描画に使う、場面の session の状態。 */
export interface SceneSessionState {
  isDirty: boolean;
  isSaving: boolean;
  loadedPhaseId: string | null;
}

/**
 * 同じ本文を出す画面が共有する状態（版・編集世代・未保存・保存中・読込み済みの Phase）。
 *
 * React を持たない。画面は `useEditorDocumentSession()` 経由で、購読して読む。
 * 今は 1 つの画面が 1 つの session を持つ（動きは今までと同じ）。同じ場面を出す
 * 画面で 1 つを共有する切替は、この境界の内側だけで済ませる。
 */
export function createSceneSession() {
  const shared = createSharedGateState();
  let state: SceneSessionState = {
    isDirty: false,
    isSaving: false,
    loadedPhaseId: null,
  };
  const listeners = new Set<() => void>();

  const update = (patch: Partial<SceneSessionState>) => {
    const keys = Object.keys(patch) as Array<keyof SceneSessionState>;
    if (keys.every((key) => state[key] === patch[key])) return;
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };

  return {
    /** 画面ごとの gate。版・編集世代は共有し、書き換え中の深さは画面ごと。 */
    createGate: (): EditorMutationGate => createEditorMutationGate(shared),
    getState: (): SceneSessionState => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** 打鍵と同じ tick で更新される未保存の同期ミラー。読み取り専用。 */
    isDirtyRef: {
      get current() {
        return state.isDirty;
      },
    } as { readonly current: boolean },
    setDirty: (isDirty: boolean) => update({ isDirty }),
    setSaving: (isSaving: boolean) => update({ isSaving }),
    setLoadedPhaseId: (loadedPhaseId: string | null) =>
      update({ loadedPhaseId }),
  };
}

export type SceneSession = ReturnType<typeof createSceneSession>;
