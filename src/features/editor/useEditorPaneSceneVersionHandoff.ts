import { useEffect } from "react";
import { onSceneVersionHandoff } from "./sceneVersionHandoff";
import type { EditorDocumentSession } from "./document/useEditorDocumentSession";

/**
 * Grid が画面の保存を通らずにビートを書いた後の版を、通常の表示に引き継ぐ。引き継がないと、
 * 開いている通常の表示の保存は古い版で拒まれ続ける。
 *
 * - 受けるのは本文を運ばない書込みだけ。受け手の版が書き手の基点と同じなら、未保存でも版だけ
 *   を進める（本文は変わっていない）。
 * - 本文のある引継ぎ（AI の自動反映）は受けない。版だけ先に進むと、次の保存が反映された
 *   本文を上書きする。
 * - 読込み中の画面は版を持たないので進まない（captureSave が null）。
 */
export function useEditorPaneSceneVersionHandoff(
  sceneId: string | null,
  mutationGate: EditorDocumentSession["mutationGate"],
) {
  useEffect(() => {
    if (!sceneId) return;
    return onSceneVersionHandoff(sceneId, ({ from, to, content }) => {
      const binding = mutationGate.captureSave()?.binding;
      if (content || binding?.kind !== "tree" || binding.id !== sceneId) return;
      if (binding.loadedVersion !== from) return;
      mutationGate.advancePeerSave({ ...binding, loadedVersion: to });
    });
  }, [mutationGate, sceneId]);
}
