import { useEffect, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  hasWrittenBeats,
  onSceneVersionHandoff,
  type SceneVersionHandoff,
} from "./sceneVersionHandoff";
import type { EditorDocumentSession } from "./document/useEditorDocumentSession";
import { handOffBaseline, type SceneBodyBaseline } from "./sceneBodySaveRetry";
import { encodeDocumentKey, type DocumentKey } from "./document/documentKey";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { isInlineAiSaveBlocked } from "./editorEventPolicy";
import { invalidateQueuedLiveContent } from "./sceneContentStore";
import {
  applyPendingForeshadowRefresh,
  deferForeshadowRefresh,
  discardPendingForeshadowRefresh,
  installCompositionIdleListener,
  isEditorComposing,
} from "./pendingForeshadowRefresh";
import { applyPeerDocument } from "./document/applyPeerDocument";
import { debugLog, errorDetail } from "@/lib/debugLog";

type FieldActive = (forAi?: boolean) => boolean;
const holds = new Set<{ sceneId: string; active?: FieldActive }>();

/** AI の準備前と所有直前に生きている欄を照会する。読込み用の保留は含めない。 */
export function isUnplacedBeatInputPending(sceneId: string): boolean {
  return [...holds].some((h) => h.sceneId === sceneId && h.active?.(true));
}

/**
 * この場面の版を引き継がない条件を足す（戻り値で外す）。引き継ぐと、保存の拒否で DB に残って
 * いた Grid の分が上書きされる場合に使う：読込みが走っている（書込みの前の列を置き場に入れ
 * 得る）、未配置ビートの欄の文が置き場と違う（後で欄の文が置き場へ戻り得る）。
 */
export function holdSceneVersionHandoff(
  sceneId: string,
  active?: FieldActive,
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
 * - 本文のある引継ぎは、エディタの保存側で本文と一緒に扱う。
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
      const { from, to, contentJson, unplacedBeatsDoc } = handoff;
      const binding = mutationGate.captureSave()?.binding;
      if (
        contentJson !== undefined ||
        binding?.kind !== "tree" ||
        binding.id !== sceneId
      )
        return;
      if (binding.loadedVersion !== from) return;
      if (
        [...holds].some((h) => h.sceneId === sceneId && (h.active?.() ?? true))
      )
        return;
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

interface SceneBodyHandoffTarget {
  editor: Editor;
  version: number;
  generation: object | number;
  dirty: boolean;
  commit: (baseline: SceneBodyBaseline) => void;
}

export function subscribeSceneBodyHandoff(
  documentKey: DocumentKey,
  readTarget: () => SceneBodyHandoffTarget | null,
  beginExternalUpdate: () => () => void,
  runProgrammatic: (apply: () => void) => void,
): () => void {
  const sceneId = documentKey.id;
  const encodedKey = encodeDocumentKey(documentKey);
  let cancelRetry: (() => void) | undefined;
  const reportConflict = () => {
    useExternalWriteStore.getState().pushConflict({
      documentKey,
      sceneId,
      domain: "editor",
      opType: "doc.step",
      entityId: sceneId,
    });
  };

  const receive = (
    handoff: SceneVersionHandoff,
    deferredTarget?: SceneBodyHandoffTarget,
  ) => {
    const { from, to, contentJson, unplacedBeatsDoc, foreshadowRows } = handoff;
    const target = readTarget();
    if (
      contentJson === undefined ||
      to <= from ||
      !target ||
      target.editor.isDestroyed ||
      (deferredTarget &&
        (target.generation !== deferredTarget.generation ||
          target.editor !== deferredTarget.editor))
    ) {
      return;
    }
    if (target.version !== from) {
      if (target.version < to && target.dirty) reportConflict();
      return;
    }
    cancelRetry?.();
    cancelRetry = undefined;
    invalidateQueuedLiveContent(documentKey);

    const { editor } = target;
    const retry = () => {
      cancelRetry?.();
      cancelRetry = undefined;
      receive(handoff, target);
    };
    const ai = useInlineAiStore.getState();
    if (
      isInlineAiSaveBlocked({
        inlineAiStatus: ai.status,
        activeEditor: ai.activeEditor,
        editor,
      })
    ) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const unsubscribe = useInlineAiStore.subscribe((next) => {
        if (next.status !== "idle" && next.activeEditor === editor) return;
        clearTimeout(timer);
        // Accept/Reject finishes its editor transaction after resetting the store.
        timer = setTimeout(retry, 0);
      });
      cancelRetry = () => {
        unsubscribe();
        clearTimeout(timer);
      };
      return;
    }
    if (isEditorComposing(editor)) {
      cancelRetry = installCompositionIdleListener(editor, retry);
      return;
    }
    if (
      target.dirty ||
      !hasWrittenBeats(sceneId, unplacedBeatsDoc) ||
      [...holds].some((hold) => hold.sceneId === sceneId && hold.active?.())
    ) {
      reportConflict();
      return;
    }

    const finish = beginExternalUpdate();
    try {
      runProgrammatic(() => {
        applyPeerDocument(editor, JSON.parse(contentJson) as object, {
          strict: true,
          resetUndo: false,
          asSent: true,
        });
        target.commit({ version: to, contentJson, unplacedBeatsDoc });
        discardPendingForeshadowRefresh(editor);
        deferForeshadowRefresh(editor, foreshadowRows ?? []);
        applyPendingForeshadowRefresh(editor, (apply) => apply());
      });
    } catch (error) {
      debugLog.error("SceneVersionHandoff", encodedKey, errorDetail(error));
    } finally {
      finish();
    }
  };

  const unsubscribe = onSceneVersionHandoff(sceneId, receive, readTarget);
  return () => {
    unsubscribe();
    cancelRetry?.();
  };
}
