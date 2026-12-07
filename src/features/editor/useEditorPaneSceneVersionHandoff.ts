import { useEffect, type RefObject } from "react";
import { onSceneVersionHandoff } from "./sceneVersionHandoff";
import type { EditorDocumentSession } from "./document/useEditorDocumentSession";
import { handOffBaseline, type SceneBodyBaseline } from "./sceneBodySaveRetry";

const holds = new Set<{ sceneId: string; active: () => boolean }>();

/**
 * この場面の版を引き継がない条件を足す（戻り値で外す）。引き継ぐと、保存の拒否で DB に残って
 * いた Grid の分が上書きされる場合に使う：読込みが走っている（書込みの前の列を置き場に入れ
 * 得る）、未配置ビートの欄の文が置き場と違う（後で欄の文が置き場へ戻り得る）。
 */
export function holdSceneVersionHandoff(
  sceneId: string,
  active: () => boolean = () => true,
): () => void {
  const hold = { sceneId, active };
  holds.add(hold);
  return () => void holds.delete(hold);
}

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
  sceneBodyBaselineRef: RefObject<SceneBodyBaseline | null>,
) {
  useEffect(() => {
    if (!sceneId) return;
    return onSceneVersionHandoff(sceneId, (handoff) => {
      const { from, to, content, unplacedBeatsDoc } = handoff;
      const binding = mutationGate.captureSave()?.binding;
      if (content || binding?.kind !== "tree" || binding.id !== sceneId) return;
      if (binding.loadedVersion !== from) return;
      if ([...holds].some((h) => h.sceneId === sceneId && h.active())) return;
      const advanced = mutationGate.advancePeerSave({
        ...binding,
        loadedVersion: to,
      });
      const baseline = sceneBodyBaselineRef.current;
      if (advanced && baseline?.version === from) {
        sceneBodyBaselineRef.current = handOffBaseline(
          baseline,
          to,
          unplacedBeatsDoc,
        );
      }
    });
  }, [mutationGate, sceneBodyBaselineRef, sceneId]);
}
