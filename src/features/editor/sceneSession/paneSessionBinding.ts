import {
  createEditorMutationGate,
  type EditorMutationGate,
} from "@/features/editor/document/mutationGate";
import {
  createSceneSession,
  type SceneSession,
  type SceneSessionState,
} from "./sceneSession";

/**
 * 画面が持つ、場面の session への束ね。
 *
 * 画面（EditorPane）は gate・未保存の ref・setter を、呼び手へ配る object として一度だけ
 * 作る。どの場面の session を見るかは後から付け替えられる（`bind`）ので、呼び手は
 * 付け替えを知らずに済む。付け替えの前は、その画面だけの session を見る。
 *
 * 書き換え中の深さ（`programmaticDepth`）は gate が画面ごとに持つ。付け替えても
 * 画面の gate は同じ object で、版・編集世代・読込み済みの印だけが今の session のものになる。
 */
export function createPaneSessionBinding() {
  const privateSession = createSceneSession();
  let source: SceneSession = privateSession;
  const listeners = new Set<() => void>();
  let unsubscribeSource: (() => void) | null = null;

  const emit = () => {
    for (const listener of [...listeners]) listener();
  };

  const mutationGate: EditorMutationGate = createEditorMutationGate(
    () => source.shared,
  );

  const bind = (next: SceneSession) => {
    if (next === source) return;
    unsubscribeSource?.();
    source = next;
    unsubscribeSource = listeners.size > 0 ? source.subscribe(emit) : null;
    emit();
  };

  return {
    mutationGate,
    /** 打鍵と同じ tick で更新される未保存の同期ミラー。読み取り専用。 */
    isDirtyRef: {
      get current() {
        return source.isDirtyRef.current;
      },
    } as { readonly current: boolean },
    setDirtyRef: {
      current: (dirty: boolean) => {
        if (dirty) mutationGate.markEdited();
        source.setDirty(dirty);
      },
    },
    setSaving: (saving: boolean) => source.setSaving(saving),
    setLoadedPhaseId: (phaseId: string | null) =>
      source.setLoadedPhaseId(phaseId),
    getState: (): SceneSessionState => source.getState(),
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) unsubscribeSource = source.subscribe(emit);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          unsubscribeSource?.();
          unsubscribeSource = null;
        }
      };
    },
    /** 場面の session に付け替える。 */
    bind,
    /** その画面だけの session に戻す。 */
    bindPrivate: () => bind(privateSession),
  };
}

export type PaneSessionBinding = ReturnType<typeof createPaneSessionBinding>;
