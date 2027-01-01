import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { debugLog } from "@/lib/debugLog";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import { buildUnplacedBeatPreview } from "@/features/editor/beat/unplacedBeatPreview";
import { useEffect } from "react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { isEditorComposing } from "@/features/editor/pendingForeshadowRefresh";
import {
  documentKeyFromBinding,
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import { isInlineAiSaveBlocked } from "@/features/editor/editorEventPolicy";
import {
  adoptPeerBodySource,
  readLoadedPhaseBodySource,
} from "@/features/editor/inlineAi/inlineAiPhaseBody";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { useEditorPaneSceneVersionHandoff } from "./useEditorPaneSceneVersionHandoff";
import {
  useSceneContentStore,
  subscribeLiveContentRafCoalesced,
} from "@/features/editor/sceneContentStore";
import { applyPeerDocument, resetPeerUndo } from "./document/applyPeerDocument";
import {
  isOlderMirror,
  joinLiveMirror,
  mayUnsavedApplyMirror,
} from "./document/splitLineage";
import {
  createSenderVersionReader,
  isStaleLiveMirror,
} from "@/features/editor/document/liveMirrorVersion";
import { markStart, markEnd } from "@/lib/perfLog";
import type { RefObject } from "react";
import type { EditorInstanceId } from "./document/documentKey";
import type { SplitLineage } from "./document/splitLineage";
import type { AutoSave } from "@/hooks/useAutoSave";
import type { EditorDocumentSession } from "./document/useEditorDocumentSession";

function matchesPeerDocument(editor: TiptapEditor, content: object): boolean {
  try {
    return editor.state.doc.eq(editor.schema.nodeFromJSON(content));
  } catch {
    return false;
  }
}

interface EditorPaneLiveSyncOptions {
  documentSession: Pick<
    EditorDocumentSession,
    "mutationGate" | "sceneBodyBaselineRef" | "isDirtyRef" | "setDirtyRef"
  >;
  editor: TiptapEditor | null;
  nodeId: string;
  isEntryMode: boolean;
  inputProjectionReady: boolean;
  activeLoadedDocumentKey: DocumentKey | null;
  sceneDocumentKey: DocumentKey | null;
  editorInstanceIdRef: RefObject<EditorInstanceId>;
  loadedDocumentKeyRef: RefObject<DocumentKey | null>;
  inputProjectionReadyRef: RefObject<boolean>;
  inputProjectionKeyRef: RefObject<string>;
  splitLineage: SplitLineage;
  schedule: AutoSave["schedule"];
  beginApplyingExternalUpdate: () => () => void;
  runProgrammaticProjectionUpdate: (update: () => void) => void;
}

export function useEditorPaneLiveSync({
  documentSession,
  editor,
  nodeId,
  isEntryMode,
  inputProjectionReady,
  activeLoadedDocumentKey,
  sceneDocumentKey,
  editorInstanceIdRef,
  loadedDocumentKeyRef,
  inputProjectionReadyRef,
  inputProjectionKeyRef,
  splitLineage,
  schedule,
  beginApplyingExternalUpdate,
  runProgrammaticProjectionUpdate,
}: EditorPaneLiveSyncOptions) {
  useEditorPaneSceneVersionHandoff(
    isEntryMode ? null : nodeId,
    documentSession.mutationGate,
    documentSession.sceneBodyBaselineRef,
  );
  const {
    mutationGate,
    sceneBodyBaselineRef,
    isDirtyRef,
    setDirtyRef: setIsDirtyRef,
  } = documentSession;
  // Subscribe to content sync from the other pane (or CodexContentEditor mini-editor).
  // Apply is rAF-coalesced: a typing burst on the peer pane collapses to at most
  // one full-doc setContent per frame on the mirror, instead of one per keystroke.
  useEffect(() => {
    // 読取り中に「保持」すると、文書の鍵は同じまま投影だけが切り替わる。
    if (!editor || !activeLoadedDocumentKey || !inputProjectionReady) return;
    const subscribedProjectionKey = inputProjectionKeyRef.current;
    const subscribedDocumentKey = encodeDocumentKey(activeLoadedDocumentKey);
    const unsubscribe = subscribeLiveContentRafCoalesced(
      activeLoadedDocumentKey,
      editorInstanceIdRef.current,
      (next, senderVersion, droppedPaneMirror) => {
        const documentKey =
          loadedDocumentKeyRef.current ?? activeLoadedDocumentKey;
        if (
          !inputProjectionReadyRef.current ||
          inputProjectionKeyRef.current !== subscribedProjectionKey ||
          encodeDocumentKey(documentKey) !== subscribedDocumentKey
        ) {
          return;
        }
        // Full-document peer sync is only a mirror update. Never replace a
        // local dirty draft or advance its OCC baseline from a queued peer
        // snapshot; the local writer must resolve the conflict explicitly.
        // 例外：本文を自分で変えていない（未配置ビートだけの）未保存の側。
        const unsaved = isDirtyRef.current;
        const origin = {
          mine: splitLineage.current(),
          sent: senderVersion?.lineage,
          senderVersion: senderVersion?.(),
          ownVersion: mutationGate.captureSave()?.binding.loadedVersion,
        };
        if (
          unsaved &&
          (splitLineage.bodyEdited() ||
            isEditorComposing(editor) ||
            !mayUnsavedApplyMirror(origin))
        ) {
          return;
        }
        // 版の古い送り手や遅れて届いた古い写しは、保存済みの本文を消すので当てない。
        if (
          isStaleLiveMirror(senderVersion, mutationGate) ||
          isOlderMirror(origin)
        ) {
          return;
        }
        const ai = useInlineAiStore.getState();
        if (
          sceneDocumentKey &&
          ai.status !== "idle" &&
          ai.activeEditor === editor
        ) {
          return;
        }
        // 同じ本文は当てず caret を保つ。相手の編集が含まれていれば undo を空にする。
        if (matchesPeerDocument(editor, next)) {
          if (senderVersion && splitLineage.adopt(senderVersion.lineage)) {
            resetPeerUndo(editor);
          }
          return;
        }
        const finishExternalUpdate = beginApplyingExternalUpdate();
        try {
          mutationGate.runProgrammatic(() => {
            markStart("editor.externalSync.setContent");
            runProgrammaticProjectionUpdate(() => {
              // 版の読み手を渡すのは分割の相手の EditorPane だけ。AI の反映、改名、
              // 小さい編集欄の写しは、今まで通り記録に積む。
              const before = editor.state.doc;
              applyPeerDocument(editor, next, {
                resetUndo: !!senderVersion || !!droppedPaneMirror,
                asSent: !!senderVersion,
              });
              if (!editor.state.doc.eq(before)) {
                if (documentKey.kind === "tree")
                  sceneBodyBaselineRef.current = null;
                if (documentKey.kind === "codex")
                  adoptPeerBodySource(documentKey, senderVersion);
              }
            });
            markEnd("editor.externalSync.setContent");
          });
        } finally {
          finishExternalUpdate();
        }
        splitLineage.adopt(senderVersion?.lineage);
        // 未保存の印と保存の予約は残す。保存中なら、その保存で「保存済み」にしない。
        if (unsaved) {
          setIsDirtyRef.current(true);
          schedule();
        }
      },
    );
    // 後から開いた側は DB の本文を読むので、未保存の側に今の本文を写し直してもらう。
    const leave = joinLiveMirror(activeLoadedDocumentKey, () => {
      const lineage = splitLineage.current();
      if (!lineage || !isDirtyRef.current || !inputProjectionReadyRef.current) {
        return;
      }
      // 未採用の AI の文は発行しない（onUpdate と同じ条件）。
      const ai = useInlineAiStore.getState();
      if (
        isInlineAiSaveBlocked({
          inlineAiStatus: ai.status,
          activeEditor: ai.activeEditor,
          editor,
        })
      ) {
        return;
      }
      const documentKey =
        loadedDocumentKeyRef.current ?? activeLoadedDocumentKey;
      useSceneContentStore
        .getState()
        .setLiveContent(
          activeLoadedDocumentKey,
          editor.getJSON(),
          editorInstanceIdRef.current,
          createSenderVersionReader(
            mutationGate,
            lineage,
            documentKey.kind === "codex"
              ? readLoadedPhaseBodySource(documentKey)
              : undefined,
          ),
        );
    });
    return () => {
      leave();
      unsubscribe();
    };
  }, [
    activeLoadedDocumentKey,
    beginApplyingExternalUpdate,
    editor,
    editorInstanceIdRef,
    inputProjectionKeyRef,
    inputProjectionReady,
    inputProjectionReadyRef,
    isDirtyRef,
    loadedDocumentKeyRef,
    mutationGate,
    sceneBodyBaselineRef,
    runProgrammaticProjectionUpdate,
    sceneDocumentKey,
    schedule,
    setIsDirtyRef,
    splitLineage,
  ]);

  // Subscribe to unplaced beats changes → mark dirty and schedule save,
  // and live-sync the Grid preview cache for immediate UI feedback.
  useEffect(() => {
    const expectedDocumentKey =
      activeLoadedDocumentKey?.kind === "tree" &&
      activeLoadedDocumentKey.id === nodeId
        ? activeLoadedDocumentKey
        : null;
    if (!nodeId || isEntryMode || !inputProjectionReady || !expectedDocumentKey)
      return;
    const expectedDocumentKeyEncoded = encodeDocumentKey(expectedDocumentKey);
    const unsubscribe = useUnplacedBeatsStore
      .getState()
      .subscribe(nodeId, () => {
        const snapshot = mutationGate.captureSave();
        if (
          !inputProjectionReadyRef.current ||
          !snapshot ||
          snapshot.binding.kind !== "tree" ||
          encodeDocumentKey(documentKeyFromBinding(snapshot.binding)) !==
            expectedDocumentKeyEncoded
        ) {
          // Loading sidecar hydration itself updates this store before the
          // canonical document binding is committed. Never turn that internal
          // update (or a load-failure bystander) into an unsaveable dirty draft.
          debugLog.warn(
            "EditorPane",
            `beats changed while unloaded ${nodeId.slice(0, 8)}`,
          );
          return;
        }
        schedule();
        setIsDirtyRef.current(true);
        const dirtyDocumentKey = loadedDocumentKeyRef.current;
        if (dirtyDocumentKey) {
          useEditorSessionStore
            .getState()
            .setDocumentDirty(
              dirtyDocumentKey,
              true,
              editorInstanceIdRef.current,
            );
        }
        const beats = useUnplacedBeatsStore.getState().getBeats(nodeId);
        const { unplacedBeatPreview: unplaced, unplacedBeatIds } =
          buildUnplacedBeatPreview(beats);
        useTreeStore
          .getState()
          .setNodePreview(nodeId, { unplaced, unplacedBeatIds });
      });
    return unsubscribe;
  }, [
    activeLoadedDocumentKey,
    editorInstanceIdRef,
    inputProjectionReady,
    inputProjectionReadyRef,
    isEntryMode,
    loadedDocumentKeyRef,
    mutationGate,
    nodeId,
    schedule,
    setIsDirtyRef,
  ]);
}
