import { useCallback, useEffect, useRef, useState } from "react";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { treeNodes } from "@/db/schema";
import { isFileBackedNode } from "@/features/external-mount/externalRootStore";
import { observeTreeNodeMutationTimestamp } from "@/lib/treeNodeMutationRegistry";
import {
  canScheduleQuiescenceMutation,
  isQuiescenceLeaseActive,
  waitForQuiescenceMutationAdmission,
} from "@/application/lifecycle/quiescenceLease";
import type { useEditor } from "@tiptap/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { resetEditorHistory } from "@/features/editor/editorDocumentLoad";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardPendingForeshadowRefresh } from "@/features/editor/pendingForeshadowRefresh";
import { extractPlacedBeatPreview } from "@/features/editor/beat/placedBeatPreview";
import { retainedDraftForLoad } from "@/features/editor/beat/retainedDraftForLoad";
import {
  beatsBeforeTyping,
  prepareBeatCollation,
  hasUnsavedUnreadableBeats,
  loadUnplacedBeatDoc,
  rereadUnplacedBeatList,
  startUnplacedBeatRead,
  useBeginUnplacedBeatLoad,
} from "./beat/unplacedBeatLoad";
import { getUnplacedBeatBasis } from "./beat/unplacedBeatBasis";
import {
  followLoadedBeats,
  useUnplacedBeatsStore,
} from "./beat/unplacedBeatsStore";
import type { UnplacedBeatsAccess } from "./retainedEditorDraft";
import { holdSceneVersionHandoff } from "./useEditorPaneSceneVersionHandoff";
import { useWorkspaceStore } from "@/features/workspace/store";
import {
  holdConflict,
  KeepInterruptedError,
} from "@/features/concurrency/keepConflictHold";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import {
  loadEditorDocument,
  targetFromTab,
} from "@/features/editor/document/loadEditorDocument";
import { recordLoadedPhaseBodySource } from "./inlineAi/inlineAiPhaseBody";
import { pendingPhaseCopy, phaseBodyCopy } from "./phaseBodyCopy";
import { usePhaseStore } from "@/features/codex/phaseStore";
import {
  findEffectiveOverridePhase,
  resolveApplicablePhases,
} from "@/features/codex/context/resolveApplicablePhases";
import {
  applySceneSidecars,
  loadSceneSidecars,
} from "@/features/editor/document/sceneSidecars";
import {
  documentKeyFromBinding,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import { type EditorInputScopeKey } from "@/features/editor/editorInputReady";
import {
  createLoadedTimelapseDescriptor,
  type LoadedTimelapseDescriptor,
} from "@/features/editor/sceneEditorTransactionPipeline";
import { getLogicalScrollOffset } from "@/features/editor/editorLayout";
import { useTabStore } from "@/features/editor/tabStore";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  announcePersistedBinding,
  clearRetainedEditorRecoveryDraft,
  retainedDraftFor,
  draftScope,
} from "@/features/editor/editorSaveRegistry";
import {
  hasRetiringSave,
  resolveRetiringEditorSave,
} from "@/hooks/useAutoSave";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { blankIfEmptyDoc } from "./document/blankIfEmptyDoc";
import { clearStaleBodyMark } from "./staleBodyMarks";
import {
  isSameDocumentAsShown,
  type DocumentLoadFailure,
} from "./document/loadFailure";
import { previousSceneSave } from "./document/previousSceneSave";
import {
  awaitExclusiveDocumentLeaseReleased,
  isExclusiveDocumentLeaseActive,
} from "./document/documentSaveCoordinator";
import { recordReloadBody, reloadCheck } from "./document/reloadGuard";
import {
  carryRemovedForeshadowMarks,
  recordShownForeshadowMarks,
} from "./document/shownForeshadowMarks";
import type { LoadedEditorDocument } from "./document/types";
import { getDocText } from "@/features/editor/RubyNode";
import { useForeshadowNavStore } from "@/features/foreshadow/foreshadowNavStore";
import { useSemanticNavStore } from "@/features/semantic-search/semanticNavStore";
import { findChunkInDoc } from "@/features/semantic-search/findChunkInDoc";
import { toast } from "sonner";
import { debugLog, errorDetail, rootCause } from "@/lib/debugLog";
import { markStart, markEnd } from "@/lib/perfLog";
import i18next from "i18next";
import type { GroupIndex, TabContentType } from "@/features/editor/tabStore";
import { backfillPlacedBeatPreview } from "@/features/editor/placedBeatPreviewBackfill";
import {
  getFocusedEditor,
  useFocusedContentEditorStore,
} from "@/store/focusedContentEditorStore";
import { hasPendingNir1EvidenceNavigation } from "@/features/related-scenes/nir1EvidenceNavigation";
import { revealJumpTarget, selectAndReveal } from "./revealJumpTarget";
import { handlePreSwitchFlushFailure } from "@/features/editor/document/editorSwitchPolicy";
import type { RefObject } from "react";
import type { EditorInstanceId } from "./document/documentKey";
import type { SplitLineage } from "./document/splitLineage";
import type { PhaseResolutionMode } from "@/features/codex/phaseResolver";
import type { SceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import type { DeferredPeerPersist } from "./useEditorPaneSave";
import { editorExtensionKind } from "./useEditorPaneTipTap";
import type { AutoSave } from "@/hooks/useAutoSave";
import type { EditorDocumentSession } from "./document/useEditorDocumentSession";
import {
  useCenterBodyPaneClaims,
  type CenterBodyAttempt,
} from "./useCenterBodyPaneClaims";

import type { PreparedStagedProseReload } from "./inlineAi/applyStagedProse";

/** 読み直しと違い、表示や下書きを入れ替えず、保持を押した版の組だけを読む。 */
export async function readSceneForKeep(
  id: string,
  projectId: string,
  version: number,
) {
  const [row] = await db
    .select({
      version: treeNodes.version,
      content: treeNodes.content,
      unplacedBeatsDoc: treeNodes.unplacedBeatsDoc,
      sourceUri: treeNodes.sourceUri,
      updatedAt: treeNodes.updatedAt,
    })
    .from(treeNodes)
    .where(and(eq(treeNodes.id, id), eq(treeNodes.projectId, projectId)))
    .limit(1);
  if (!row || row.version !== version || isFileBackedNode(row.sourceUri)) {
    throw new KeepInterruptedError(
      "Scene changed while reading the saved version",
    );
  }
  observeTreeNodeMutationTimestamp(row.updatedAt);
  return {
    version,
    contentJson: row.content ?? "",
    unplacedBeatsDoc: row.unplacedBeatsDoc ?? "[]",
  };
}

export interface EditorCursorState {
  from: number;
  to: number;
  /** Logical block-axis offset, or null if the writing mode changed. */
  scrollOffset: number | null;
}

interface EditorPaneDocumentLoadOptions {
  documentSession: Pick<
    EditorDocumentSession,
    | "mutationGate"
    | "sceneBodyBaselineRef"
    | "isDirtyRef"
    | "setDirtyRef"
    | "setLoadedPhaseId"
  >;
  editor: TiptapEditor | null;
  nodeId: string;
  groupIndex: GroupIndex;
  contentType: TabContentType;
  isFileBacked: boolean;
  treeNodeType: "scene" | "note";
  overridePhaseId: string | null;
  phaseIdOverride: string | null | undefined;
  codexPhaseStructureKey: string;
  phaseResolutionSceneId: string | null;
  phaseSceneTimeIndex: SceneTimeIndex | null;
  phaseResolutionMode: PhaseResolutionMode | null;
  activeDocumentStateKey: string | null;
  externalReloadNonce: number;
  stagedProseReloadRef: RefObject<PreparedStagedProseReload | null>;
  inputTargetProjectionKey: string;
  effectiveInputScopeKey: EditorInputScopeKey;
  editorRef: RefObject<ReturnType<typeof useEditor> | null>;
  editorContainerRef: RefObject<HTMLDivElement | null>;
  editorInstanceIdRef: RefObject<EditorInstanceId>;
  prevSceneIdRef: RefObject<string>;
  saveSceneIdRef: RefObject<string>;
  savedEditorStateRef: RefObject<Map<string, EditorCursorState>>;
  pendingCursorRestoreRef: RefObject<EditorCursorState | null>;
  wasEmptyRef: RefObject<boolean>;
  isVerticalModeNow: () => boolean;
  loadedDocumentKeyRef: RefObject<DocumentKey | null>;
  loadedTimelapseDescriptorRef: RefObject<LoadedTimelapseDescriptor | null>;
  deferredPeerPersistRef: RefObject<DeferredPeerPersist | null>;
  splitLineage: SplitLineage;
  schedule: AutoSave["schedule"];
  flush: AutoSave["flush"];
  cancel: AutoSave["cancel"];
  beginApplyingExternalUpdate: () => () => void;
  runProgrammaticProjectionUpdate: (update: () => void) => void;
  setIsSceneContentLoading: (loading: boolean) => void;
  setLoadedProjection: (
    key: DocumentKey | null,
    projectId: string | null,
    projectionKey: string,
    scopeKey: string,
  ) => void;
  setChronicleEventTitle: (title: string) => void;
}

/** 選ばれた下書きの列の入れ先。作者の選択なので、表示中の欄も合わせる。 */
const restoredBeatsAccess: UnplacedBeatsAccess = {
  getBeats: (sceneId) => useUnplacedBeatsStore.getState().getBeats(sceneId),
  setBeats(sceneId, beats, source) {
    followLoadedBeats(sceneId, beats, false);
    useUnplacedBeatsStore.getState().setBeats(sceneId, beats, source);
  },
};

export function useEditorPaneDocumentLoad({
  documentSession,
  editor,
  nodeId,
  groupIndex,
  contentType,
  isFileBacked,
  treeNodeType,
  overridePhaseId,
  phaseIdOverride,
  codexPhaseStructureKey,
  phaseResolutionSceneId,
  phaseSceneTimeIndex,
  phaseResolutionMode,
  activeDocumentStateKey,
  externalReloadNonce,
  stagedProseReloadRef,
  inputTargetProjectionKey,
  effectiveInputScopeKey,
  editorRef,
  editorContainerRef,
  editorInstanceIdRef,
  prevSceneIdRef,
  saveSceneIdRef,
  savedEditorStateRef,
  pendingCursorRestoreRef,
  wasEmptyRef,
  isVerticalModeNow,
  loadedDocumentKeyRef,
  loadedTimelapseDescriptorRef,
  deferredPeerPersistRef,
  splitLineage,
  schedule,
  flush,
  cancel,
  beginApplyingExternalUpdate,
  runProgrammaticProjectionUpdate,
  setIsSceneContentLoading,
  setLoadedProjection,
  setChronicleEventTitle,
}: EditorPaneDocumentLoadOptions) {
  const {
    mutationGate,
    sceneBodyBaselineRef,
    setDirtyRef: setIsDirtyRef,
    setLoadedPhaseId,
  } = documentSession;
  const isCodexMode = contentType === "codex";
  const isEntryMode = contentType !== "scene";
  const activeTreeProjectId = useTreeStore((state) => state.projectId);
  const activeWorkspacePath = useWorkspaceStore(
    (state) => state.activeWorkspacePath,
  );
  const workspaceOpenRevision = useWorkspaceStore(
    (state) => state.workspaceOpenRevision,
  );
  const workspaceSwitch = useWorkspaceStore((state) => {
    if (!state.workspaceSwitchInProgress) return null;
    return state.workspaceLifecycleStatus === "transition" ? "native" : "local";
  });

  const preserveCurrentLoadedDocumentRef = useRef<string | null>(null);
  // 失敗した文書の画面。editor に残る本文は、最後に読込みを確定した文書のもの。
  const [failure, setFailure] = useState<DocumentLoadFailure | null>(null);
  // 前の画面の保存が上限より遅れて終わった時に進め、読み直す。
  const [saveFinishedNonce, setSaveFinishedNonce] = useState(0);
  // 入力前は祖先の上書きの変化にも追従する。入力後の本文は下書きが持つ。
  useEffect(() => {
    if (!isCodexMode) return;
    return usePhaseStore.subscribe((next, previous) => {
      const key = loadedDocumentKeyRef.current;
      if (key?.kind !== "codex" || !key.phaseId) return;
      const rows = next.phasesByEntry[key.id];
      const prior = previous.phasesByEntry[key.id];
      if (rows === prior) return;
      const from = prior?.find((p) => p.id === key.phaseId);
      const to = rows?.find((p) => p.id === key.phaseId);
      if (!from || !to) return;
      if (to.contentOverride !== null) {
        if (
          pendingPhaseCopy(key) &&
          to.contentOverride !== from.contentOverride
        )
          setSaveFinishedNonce((n) => n + 1);
        return;
      }
      if (from.contentOverride === null) {
        if (documentSession.isDirtyRef.current) return;
        const source = (phases: typeof rows) =>
          findEffectiveOverridePhase(
            resolveApplicablePhases({
              phases,
              index: next.sceneTimeIndex,
              mode: next.resolutionMode,
              anchor: { kind: "phase", phaseId: to.id },
            }),
            "contentOverride",
          );
        const before = source(prior);
        const after = source(rows);
        if (
          before?.id === after?.id &&
          before?.contentOverride === after?.contentOverride &&
          (before?.contextModeOverride === "hidden") ===
            (after?.contextModeOverride === "hidden")
        )
          return;
      }
      setSaveFinishedNonce((n) => n + 1);
    });
  }, [isCodexMode, loadedDocumentKeyRef, documentSession.isDirtyRef]);
  const shownRef = useRef<{ editor: TiptapEditor; key: DocumentKey } | null>(
    null,
  );
  const loadedCodexTabOverrideRef = useRef<string | null>(null);
  // この呼び出しは useAutoSave（useEditorPaneSave）より後。順を変えない。
  const beginCenterBody = useCenterBodyPaneClaims();
  const externalReloadRef = useRef({
    key: activeDocumentStateKey,
    nonce: externalReloadNonce,
  });
  if (externalReloadRef.current.key !== activeDocumentStateKey) {
    externalReloadRef.current = {
      key: activeDocumentStateKey,
      nonce: externalReloadNonce,
    };
  }

  const beginBeatLoad = useBeginUnplacedBeatLoad();
  // 読み込み済みの文書は、切替の静止が拒まれただけでは読み直さない。
  // 再登録で切替通知の写しを失効させないよう、切替中の印以外の依存をまとめる。
  const committed = useRef(false);
  const load = useCallback(() => {
    if (!editor || editor.isDestroyed || !nodeId) return;

    let cancelled = false;
    let guard: ReturnType<typeof reloadCheck>;
    const abandoned = new AbortController();
    setIsSceneContentLoading(true);
    setFailure(null);
    const loadWorkspacePath = activeWorkspacePath;
    const loadWorkspaceRevision = workspaceOpenRevision;
    const loadProjectId = activeTreeProjectId;
    const isTargetStale = (): boolean => {
      const workspace = useWorkspaceStore.getState();
      const tree = useTreeStore.getState();
      return (
        cancelled ||
        workspace.workspaceSwitchInProgress ||
        workspace.activeWorkspacePath !== loadWorkspacePath ||
        workspace.workspaceOpenRevision !== loadWorkspaceRevision ||
        tree.projectId !== loadProjectId
      );
    };

    const isLoadStale = () => guard?.cancelled === true || isTargetStale();
    const beatLoad =
      !isEntryMode && treeNodeType === "scene" ? beginBeatLoad(nodeId) : null;
    const retryLoad = () => {
      beatLoad?.retry();
      setSaveFinishedNonce((n) => n + 1);
    };
    const target = targetFromTab(contentType, nodeId, {
      tree: {
        nodeType: treeNodeType,
        storage: isFileBacked ? "file" : "database",
      },
      phaseIdOverride: overridePhaseId,
      sceneId: phaseResolutionSceneId,
    });

    async function switchScene() {
      markStart("editor.switchScene");
      const prevId = prevSceneIdRef.current;
      const previousKey = loadedDocumentKeyRef.current;
      let loadStarted = false;
      const resumeCurrent = (key: DocumentKey) => {
        setLoadedProjection(
          key,
          loadedTimelapseDescriptorRef.current?.projectId ?? loadProjectId,
          inputTargetProjectionKey,
          effectiveInputScopeKey,
        );
        setIsSceneContentLoading(false);
        committed.current = true;
      };
      const keepCurrent = () => {
        if (!previousKey) return;
        useExternalWriteStore.getState().pushConflict({
          documentKey: previousKey,
          sceneId: nodeId,
          domain: "editor",
          opType: "doc.step",
          entityId: nodeId,
        });
        // 以前の投影で列に並んだ保存は通さず、今の本文と保存の束ねは保つ。
        resumeCurrent({ ...previousKey });
      };
      let attemptedKey: DocumentKey | null = null;
      let centerBody: CenterBodyAttempt | undefined;
      try {
        if (preserveCurrentLoadedDocumentRef.current === nodeId) {
          preserveCurrentLoadedDocumentRef.current = null;
          setIsSceneContentLoading(false);
          return;
        }
        // タブの中央がこの項目を持つことを、最初の await より前に登録する（詳細欄の
        // 本文はここから読むだけ）。広い表示の中央（phaseIdOverride）は別の受け渡し。
        const claimKind =
          phaseIdOverride !== undefined
            ? null
            : isCodexMode
              ? "codex"
              : contentType === "snippet"
                ? "snippet"
                : contentType === "chronicle_event"
                  ? "chronicle-event"
                  : null;
        centerBody = beginCenterBody(
          claimKind === null ? null : { kind: claimKind, id: nodeId },
        );
        // The render-time key reset above keeps this ref aligned with the
        // currently loaded canonical document without making this load effect
        // re-run merely because commitLoad published its key.
        const currentDocumentStateKey = externalReloadRef.current.key;
        const externalReloadRequested =
          currentDocumentStateKey !== null &&
          externalReloadRef.current.nonce !== externalReloadNonce &&
          // 切替元の文書の binding が残る間は、切替先の通知で保存を打ち切らない。
          (loadedDocumentKeyRef.current === null ||
            loadedDocumentKeyRef.current.id === nodeId);
        const held =
          externalReloadRequested && previousKey
            ? holdConflict(previousKey)
            : null;
        externalReloadRef.current = {
          key: currentDocumentStateKey,
          nonce: externalReloadNonce,
        };
        if (externalReloadRequested) {
          if (
            previousKey &&
            externalDocumentStateKey(previousKey) === currentDocumentStateKey
          ) {
            guard = reloadCheck(
              previousKey,
              editorInstanceIdRef.current,
              externalReloadNonce,
            );
            // 保存結果の照合に必要な束ねは保ち、入力は読込みが終わるまで止める。
            if (guard && !guard()) return keepCurrent();
          }
        } else if (prevId && prevId !== nodeId) {
          // Save current cursor/scroll state before leaving this scene
          const ed = editorRef.current;
          if (ed && previousKey) {
            const { from, to } = ed.view.state.selection;
            savedEditorStateRef.current.set(prevId, {
              from,
              to,
              scrollOffset: editorContainerRef.current
                ? getLogicalScrollOffset(
                    editorContainerRef.current,
                    isVerticalModeNow(),
                  )
                : 0,
            });
          }
          await flush();
        } else if (prevId === nodeId) {
          // Same node, phase override changed: flush unsaved changes before reloading
          await flush();
        }
        if (isLoadStale()) return;
        // 中央が DB を読む前に、詳細欄の未保存の本文を保存する。codex・断片・年表のタブ
        // 以外はここで await しない。
        const detailSave = centerBody.saveDetailDrafts();
        if (detailSave) {
          const saved = await detailSave;
          if (isLoadStale()) return;
          if (!saved) {
            // 中央はこの項目を開かず、通知して戻るか閉じる。この項目の登録は
            // finally の abandon が下ろし、持ったままの文書の登録は残る。
            const { leaveUnsavedDetail } =
              await import("./centerOpenSaveFailure");
            if (isLoadStale()) return;
            preserveCurrentLoadedDocumentRef.current = leaveUnsavedDetail({
              pane: prevSceneIdRef,
              nodeId,
              groupIndex,
              heldId: loadedDocumentKeyRef.current?.id ?? null,
              heldPhaseId: loadedCodexTabOverrideRef.current,
            });
            setIsSceneContentLoading(false);
            return;
          }
        }
        centerBody.commit();
        loadStarted = true;
        const beginReplacement = () => {
          cancel();
          saveSceneIdRef.current = nodeId;
          mutationGate.beginLoad();
          splitLineage.reset();
          // 古い伏線の版と、変換中に届いた peer の通知は次の本文に適用しない。
          if (editorRef.current)
            discardPendingForeshadowRefresh(editorRef.current);
          deferredPeerPersistRef.current = null;
          loadedTimelapseDescriptorRef.current = null;
          setLoadedProjection(null, null, "", "");
          if (getFocusedEditor() === editorRef.current) {
            useFocusedContentEditorStore.getState().setCurrent(null, null);
          }
        };
        if (!guard) beginReplacement();
        // 鍵を手放すと拡張が切り替わる。次の本文は新しい editor の effect で読む。
        if (
          previousKey &&
          editorExtensionKind(previousKey) !== editorExtensionKind(target)
        )
          return;
        // ここから新コンテンツの適用が成功するまで、エディタ内の doc は
        // 保存禁止 (coreSave が skip)。途中失敗した doc を autosave が
        // 書き戻すと本文消失になるため。

        // 閉じた画面の保存を待つのは、下の目印を持つ前。持ったまま待つと、この画面が
        // 別の文書へ移った後も目印が残り、移った先で打った分が保存されない。
        if (
          target.kind === "tree" &&
          target.nodeType === "scene" &&
          target.storage === "database"
        ) {
          const previous = previousSceneSave(
            target,
            abandoned.signal,
            retryLoad,
          );
          if (previous) {
            await previous;
            if (isLoadStale()) return;
          }
        }

        // Hold the external-update guard for the entire scene-switch sequence
        // (setContent + authorship load + foreshadow load). Releasing it earlier
        // lets a fast typist trigger autosave while marks are mid-load, which
        // would persist a doc with no setup marks and orphan every setup row.
        let finishExternalUpdate = guard
          ? undefined
          : beginApplyingExternalUpdate();
        let onStagedProseLoaded: (() => void) | undefined;
        // 列を読み直す前からある帯。読込みの終わりに外すのはこれだけで、読み直しが出した帯は残す。
        let heldBeforeRead = held;
        try {
          const phaseContext =
            target.kind !== "codex"
              ? { mode: "base" as const }
              : target.phase.mode === "base"
                ? { mode: "base" as const }
                : target.phase.mode === "explicit"
                  ? { mode: "explicit" as const, phaseId: target.phase.phaseId }
                  : { mode: "auto" as const, sceneId: target.phase.sceneId };
          const readDocument = () =>
            loadEditorDocument(target, {
              codex: {
                phase: phaseContext,
                sceneTimeIndex: phaseSceneTimeIndex,
                resolutionMode: phaseResolutionMode,
              },
            });
          const stagedReload = stagedProseReloadRef.current;
          let prepared =
            externalReloadRequested &&
            stagedReload?.nonce === externalReloadNonce &&
            stagedReload.loaded.binding.id === nodeId &&
            stagedReload.isCurrent()
              ? stagedReload
              : null;
          if (externalReloadRequested) stagedProseReloadRef.current = null;
          // 読む前の置き場の印。読んでいる間に置き場が変わったら、読んだ列も基点も採らない（W10r-1）。
          // 読み直しが残っていれば、その完了を待ってから下書きの選ぶ画面を出す（W10r-1）。
          let pendingBeatReread: Promise<void> | null = null;
          // この読込みで列を採れなかった（読み直しが失敗した、配列でない）。前の基点では照合しない。
          let beatListUnread = false;
          let beatReadStart;
          let loaded: LoadedEditorDocument;
          // 再読も含めて版の引継ぎを止め、解いてから入れ替えまで同期で進む。
          const releaseVersionHold = holdSceneVersionHandoff(nodeId);
          try {
            for (let retries = 0; ; retries++) {
              const before =
                guard && mutationGate.captureSave()?.binding.loadedVersion;
              beatReadStart = startUnplacedBeatRead(nodeId);
              loaded = prepared?.loaded ?? (await readDocument());
              if (isLoadStale()) return;
              if (!guard) break;

              // 本文・段階・独自項目を読み終えてから照合する。段階が違えば版は別々。
              const latest = mutationGate.captureSave()?.binding;
              if (!latest) return keepCurrent();
              const stale =
                before !== latest.loadedVersion ||
                (loaded.binding.loadedVersion < latest.loadedVersion &&
                  externalDocumentStateKey(loaded.binding) ===
                    currentDocumentStateKey);
              if (!guard(stale ? "retry" : true)) return keepCurrent();
              if (!stale) break;
              if (retries === 2) return keepCurrent();
              prepared = null;
            }
          } finally {
            releaseVersionHold();
          }
          if (guard) {
            guard = undefined;
            beginReplacement();
            finishExternalUpdate = beginApplyingExternalUpdate();
          }
          attemptedKey = documentKeyFromBinding(loaded.binding);
          const nextDocumentKey = attemptedKey;
          heldBeforeRead ??= holdConflict(nextDocumentKey);
          const committedProjectId = loaded.projectId ?? loadProjectId;
          const scope = draftScope(committedProjectId);
          // ファイルと結ばずに入れ直した場面の下書きは、結んでいた時の鍵に残る。
          const draftKey: DocumentKey =
            nextDocumentKey.kind === "tree" &&
            nextDocumentKey.storage === "database" &&
            !retainedDraftFor(nextDocumentKey, scope)
              ? { ...nextDocumentKey, storage: "file" }
              : nextDocumentKey;
          // 開いている本文を読み直す時は出さない。選ぶ画面の間に読み直した時は、出し直す。
          const draft =
            externalReloadRequested && previousKey
              ? undefined
              : retainedDraftFor(draftKey, scope);
          const previous =
            draft && previousSceneSave(draftKey, abandoned.signal, retryLoad);
          if (previous) {
            await previous;
            if (!isLoadStale()) retryLoad();
            return;
          }
          sceneBodyBaselineRef.current = loaded.sceneBodyBaseline ?? null;
          let loadedBinding = loaded.binding;
          if (loaded.title !== undefined) {
            setChronicleEventTitle(loaded.title);
          }
          // どの種類も、schema で読めない本文は読込み失敗にする。失敗にしないと TipTap が
          // 空の文書にし、打った後の自動保存が原文を上書きする。
          mutationGate.runProgrammatic(() => {
            markStart(`sceneLoad.setContent.${loaded.binding.kind}`);
            editor!.commands.setContent(blankIfEmptyDoc(loaded.content), {
              emitUpdate: false,
              errorOnInvalidContent: true,
            });
            markEnd(`sceneLoad.setContent.${loaded.binding.kind}`);
          });
          // editor の本文が入れ替わったのはここ。後の段で失敗しても、残る本文はこの文書のもの。
          shownRef.current = { editor: editor!, key: attemptedKey };
          clearStaleBodyMark(
            externalDocumentStateKey(attemptedKey),
            editorInstanceIdRef.current,
            "body",
          );
          if (loaded.binding.kind === "tree") {
            const contentLength =
              typeof loaded.content === "string"
                ? loaded.content.length
                : JSON.stringify(loaded.content).length;
            debugLog.info(
              "EditorPane",
              `load ${nodeId.slice(0, 8)}`,
              JSON.stringify({
                dbLen: contentLength,
                docLen: getDocText(editor!.state.doc).length,
                fileBacked: isFileBacked,
              }),
            );
            const collate = prepareBeatCollation(
              nextDocumentKey,
              beatReadStart,
              loaded.unplacedBeatsDoc,
              // 外部 file の場面は選ぶ画面を出さないが、字を下書きが持つのは同じ。
              externalReloadRequested
                ? undefined
                : retainedDraftForLoad(nextDocumentKey, scope),
              () => editor!.getJSON(),
            );
            if (collate) {
              // 読んでいる間に置き場が変わった（書込みなど）か、未保存の編集がある。読んだ列と基点は採らず、
              // 書込みが終わってから列と基点だけを読み直して照合する（W10r-1）。読み直すまで読込みの保留を持ち、追加は止めたままにする。
              // 本文と版は、この読込みのものをそのまま使う。
              beatLoad?.reread();
              // 読み直すまで、この読込みの版は引き継がせない（既存の期待を保つため。覆い隠しの防止ではない）。
              const releaseStaleVersionHold = holdSceneVersionHandoff(nodeId);
              pendingBeatReread = rereadUnplacedBeatList(
                nodeId,
                abandoned.signal,
                async () => {
                  const again = await readDocument();
                  return {
                    version: again.binding.loadedVersion,
                    unplacedBeatsDoc: again.unplacedBeatsDoc,
                  };
                },
                isLoadStale,
                collate,
              )
                .then((adopted) => {
                  // 帯を出した時は、DB の列が前の基点と違う。「戻す」は出さない。
                  if (!adopted) beatListUnread = true;
                })
                .catch((error: unknown) => {
                  // 読み直せなかった。前の基点は今の DB の列とは限らないので、「戻す」は出さない。
                  beatListUnread = true;
                  debugLog.error(
                    "EditorPane",
                    `reread beats failed ${nodeId.slice(0, 8)}`,
                    errorDetail(error),
                  );
                })
                .finally(() => {
                  releaseStaleVersionHold();
                  beatLoad?.settle();
                });
            } else {
              beatListUnread = !loadUnplacedBeatDoc(
                nodeId,
                loaded.binding.loadedVersion,
                loaded.unplacedBeatsDoc ?? "[]",
              );
            }
            const curPreview = useTreeStore.getState().nodePreviews[nodeId];
            if (!prepared && curPreview?.placed == null) {
              const preview = extractPlacedBeatPreview(editor!.getJSON());
              if (preview !== "[]") {
                loadedBinding = await backfillPlacedBeatPreview(
                  loaded.binding,
                  loaded.projectId ?? "",
                  preview,
                );
                if (isLoadStale()) return;
                // この書込みは本文もビートも変えず、版だけを進める。土台の版も進める。
                const baseline = sceneBodyBaselineRef.current;
                if (baseline?.version === loaded.binding.loadedVersion) {
                  sceneBodyBaselineRef.current = {
                    ...baseline,
                    version: loadedBinding.loadedVersion,
                  };
                }
                announcePersistedBinding(
                  documentKeyFromBinding(loadedBinding),
                  editorInstanceIdRef.current,
                  loadedBinding,
                );
                useTreeStore
                  .getState()
                  .setNodePreview(nodeId, { placed: preview });
              }
            }
          }
          if (!isEntryMode) {
            if (isLoadStale()) return;
            const sidecars =
              prepared?.sidecars ??
              (await loadSceneSidecars(
                nodeId,
                loaded.projectId ?? loadProjectId,
              ));
            if (isLoadStale()) return;
            let sidecarsCancelled = false;
            mutationGate.runProgrammatic(() => {
              runProgrammaticProjectionUpdate(() => {
                sidecarsCancelled =
                  applySceneSidecars(editor!, nodeId, sidecars, isLoadStale) ===
                  "cancelled";
              });
            });
            if (sidecarsCancelled) {
              // 取消コードには理由がない。窓が残り、静止が解けた時だけ本文から読み直す。
              while (
                await waitForQuiescenceMutationAdmission(abandoned.signal)
              ) {
                if (isLoadStale()) return;
                // 解除からこの続きまでに、次の静止や終了が始まることがある。
                if (canScheduleQuiescenceMutation()) return retryLoad();
              }
              return;
            }
          }
          // 下書きを戻す前の、印まで反映した本文を控える。
          recordReloadBody(mutationGate, editor!.state.doc);
          if (sceneBodyBaselineRef.current) {
            sceneBodyBaselineRef.current = {
              ...sceneBodyBaselineRef.current,
              shownDoc: editor!.state.doc,
            };
          }

          // Publish the canonical binding only after every awaited setup step
          // has finished. Publishing it before sidecar loading lets the shared
          // editable hook re-enable input while isApplyingExternalUpdate still
          // suppresses dirty/autosave, making those keystrokes losable.
          if (isLoadStale()) return;
          const version = loadedBinding.loadedVersion;
          if (!draft && loaded.needsPhaseCopyChoice) {
            phaseBodyCopy.set(nextDocumentKey, {});
          }
          if (draft) {
            const pauseDraft = () =>
              resolveRetiringEditorSave(draftKey, draft.instanceId, true);
            const requirePhaseCopyChoice = () => {
              if (draft.base.phaseCopyChoice) return;
              draft.base.phaseCopyChoice = "pending";
              pauseDraft();
            };
            if (draft.base.phaseCopyChoice === "pending") pauseDraft();
            else if (loaded.needsPhaseCopyChoice) requirePhaseCopyChoice();
            const { chooseDraft, restoreDraftBody } =
              await import("./retainedEditorDraft");
            if (isLoadStale()) return;
            // 場面の下書きは、読んだ列（基点）と今の DB の列が同じ時だけ「戻す」を出す。本文と組で戻すため。
            // この読込みで列を採れなかった時は、前の基点で照合しない。
            const restorable = () =>
              !beatLoad ||
              (!beatListUnread &&
                draft.base.beats != null &&
                getUnplacedBeatBasis(nodeId)?.doc === draft.base.beats.readDoc);
            // 読み直しが残っていれば、列が決まってから選ぶ画面を出す（画面の時点の列を読み直し後のものにする）。
            if (pendingBeatReread) {
              await pendingBeatReread;
              if (isLoadStale()) return;
            }
            // 戻すときは、この列の後に変わった行（読込みの間に打った字を含む）を今の版のまま残す。
            const shownBeats = beatsBeforeTyping(nodeId);
            const restore = await chooseDraft(
              abandoned.signal,
              (choice) => setFailure({ nodeId, hideBody: true, choice }),
              restorable(),
            );
            if (isLoadStale()) return;
            if (
              hasRetiringSave(draftKey) ||
              retainedDraftFor(draftKey, scope) !== draft
            ) {
              return retryLoad();
            }
            if (restore && !restorable()) {
              // 押した後に基点が変わっていたら、黙って保存済みを開かず、選ぶ画面を出し直す。
              return retryLoad();
            }
            // 取り込みの書込みの間は、下書きを戻さない。戻すと、その書込みの後の読み直しで
            // 戻した本文が確認なしに消えるため。書込みが終わってから、選び直させる。
            if (
              restore &&
              isExclusiveDocumentLeaseActive({
                kind: "tree",
                id: nodeId,
                storage: "file",
              })
            ) {
              await awaitExclusiveDocumentLeaseReleased(
                { kind: "tree", id: nodeId, storage: "file" },
                abandoned.signal,
              );
              // 待つ間に画面を閉じたら、選ぶ画面は出し直さない（下書きは残る）。
              if (abandoned.signal.aborted || isLoadStale()) return;
              return retryLoad();
            }
            // 回答待ちの間は表示中の文書の監視がない。読んだ本文の出所で公開設定を確かめ直す。
            const sourceId = loaded.codexContentSourcePhaseId;
            if (
              loadedBinding.kind === "codex" &&
              loadedBinding.phaseId &&
              sourceId &&
              sourceId !== loadedBinding.phaseId
            ) {
              const source = usePhaseStore
                .getState()
                .phasesByEntry[nodeId]?.find((phase) => phase.id === sourceId);
              if (!source) return retryLoad();
              if (source.contextModeOverride === "hidden") {
                phaseBodyCopy.set(nextDocumentKey, {});
                requirePhaseCopyChoice();
              }
            }
            if (restore) {
              const savedBody =
                loadedBinding.kind === "codex" &&
                loadedBinding.phaseId !== null &&
                loaded.codexContentSourcePhaseId === loadedBinding.phaseId
                  ? editor!.state.doc
                  : undefined;
              const restored = mutationGate.runProgrammatic(() =>
                restoreDraftBody(
                  editor!,
                  loadedBinding,
                  draftKey,
                  draft,
                  shownBeats,
                  beatLoad ? restoredBeatsAccess : null,
                ),
              );
              // 写すまでは退避元が下書きを持つ。表示だけを戻し、保存の対象にはしない。
              if (draft.base.phaseCopyChoice === "pending") {
                phaseBodyCopy.set(nextDocumentKey, {
                  draft,
                  restored,
                  savedBody,
                });
              } else {
                loadedBinding = restored;
                if (draft.base.phaseCopyChoice === "chosen") {
                  phaseBodyCopy.set(nextDocumentKey, "chosen");
                }
              }
            } else {
              pauseDraft();
              heldBeforeRead.release();
            }
            setFailure(null);
          }
          setLoadedPhaseId(
            loadedBinding.kind === "codex" ? loadedBinding.phaseId : null,
          );
          recordShownForeshadowMarks(editor!);
          if (loadedBinding.restoredFrom && draft?.base.removedForeshadowMarks)
            carryRemovedForeshadowMarks(
              editor!,
              draft.base.removedForeshadowMarks,
            );
          mutationGate.commitLoad(loadedBinding, editor!);
          splitLineage.load(loadedBinding.kind);
          loadedTimelapseDescriptorRef.current =
            createLoadedTimelapseDescriptor(committedProjectId, loadedBinding);
          if (isCodexMode && phaseIdOverride === undefined) {
            loadedCodexTabOverrideRef.current = overridePhaseId ?? null;
          }
          if (loadedBinding.kind === "codex") {
            recordLoadedPhaseBodySource(
              nextDocumentKey,
              loaded.codexContentSourcePhaseId,
            );
          }
          setLoadedProjection(
            nextDocumentKey,
            committedProjectId,
            inputTargetProjectionKey,
            effectiveInputScopeKey,
          );
          setIsSceneContentLoading(false);

          // 表示用の count 系は EditorStatsFooter が isLoading の false 遷移で
          // 再計算・tree 同期する。ここでは auto-draft 判定用の空判定だけ行う。
          const count = getDocText(editor!.state.doc).length;
          setIsDirtyRef.current(
            !!loadedBinding.restoredFrom ||
              (!!beatLoad && hasUnsavedUnreadableBeats(nodeId)),
          );
          if (loadedBinding.restoredFrom) {
            useEditorSessionStore
              .getState()
              .setDocumentDirty(
                nextDocumentKey,
                true,
                editorInstanceIdRef.current,
              );
            // 継承した本文の出所（項目本体や祖先の段階）の更新は、この文書自身の
            // 版に出ない。復元した稿を黙って段階の本文にしないよう、帯で選ばせる。
            const inheritedBody =
              loadedBinding.kind === "codex" &&
              loaded.codexContentSourcePhaseId !== undefined &&
              loaded.codexContentSourcePhaseId !== loadedBinding.phaseId;
            if (loadedBinding.loadedVersion !== version || inheritedBody)
              notifySameRendererDocumentWrite(nextDocumentKey, {
                domain: nextDocumentKey.kind,
                opType: `${nextDocumentKey.kind}.update`,
              });
          }
          wasEmptyRef.current = count === 0;
          onStagedProseLoaded = prepared?.onLoaded;
        } finally {
          finishExternalUpdate?.();
        }

        // シーン/Codex ロード完了後: 使い回しエディタの undo スタックを空にする。
        // 残すと Ctrl+Z が前シーンの doc スナップショットを復元して本文が消える。
        if (!isLoadStale() && mutationGate.captureSave() && editor) {
          resetEditorHistory(editor.view);
        }

        // Reset scroll to the start edge after scene load; saved state will be
        // restored below. Both axes so the reset is writing-mode independent.
        if (editorContainerRef.current) {
          editorContainerRef.current.scrollTop = 0;
          editorContainerRef.current.scrollLeft = 0;
        }

        prevSceneIdRef.current = nodeId;

        // Clear any pending lazy restore from a previous scene switch so stale
        // state is never applied if this new switch doesn't produce saved data.
        pendingCursorRestoreRef.current = null;

        // 伏線パネル / セマンティック検索からのジャンプ要求は saved cursor
        // 復元より優先する。伏線が先 (両方が同 scene に立つことはほぼ無いが
        // 念のため固定順)。両方の store から必ず consume する: そうしないと
        // 敗者側 (例: fJump 採用時の semantic jump) が次の switchScene まで
        // 残り、別シーンの呼び出しで余計な飛び先になる。
        const fJump = useForeshadowNavStore.getState().consumeJump(nodeId);
        const sJumpRaw = useSemanticNavStore.getState().consumeJump(nodeId);
        const sJump = fJump ? null : sJumpRaw;
        if (hasPendingNir1EvidenceNavigation(nodeId)) {
          // The NIR consumer requalifies after this load commits. Do not queue
          // a saved cursor or a Raw-prefix jump over its final selection.
          pendingCursorRestoreRef.current = null;
        } else if (fJump && !cancelled) {
          requestAnimationFrame(() => {
            if (cancelled) return;
            const ed = editorRef.current;
            if (ed) selectAndReveal(ed, fJump);
          });
        } else if (sJump && !cancelled) {
          requestAnimationFrame(() => {
            if (cancelled) return;
            const ed = editorRef.current;
            if (!ed) return;
            const range = findChunkInDoc(ed.state.doc, sJump.chunkText);
            if (!range) {
              revealJumpTarget(ed);
              return;
            }
            const docSize = ed.state.doc.content.size;
            const from = Math.min(range.from, Math.max(0, docSize - 1));
            const to = Math.min(range.to, Math.max(0, docSize - 1));
            ed.chain().setTextSelection({ from, to }).run();
            revealJumpTarget(ed);
          });
        } else if (!cancelled) {
          // 要求は読み込み後に useRequestedEditorFocus が受け取る。
          // カーソルとスクロールは実際に本文へ移った時に onFocus で戻す。
          pendingCursorRestoreRef.current =
            savedEditorStateRef.current.get(nodeId) ?? null;
        }
        if (externalReloadRequested && loadedDocumentKeyRef.current) {
          const reloadedDocumentKey = loadedDocumentKeyRef.current;
          clearRetainedEditorRecoveryDraft(
            reloadedDocumentKey,
            editorInstanceIdRef.current,
          );
          useEditorSessionStore
            .getState()
            .setDocumentDirty(
              reloadedDocumentKey,
              documentSession.isDirtyRef.current,
              editorInstanceIdRef.current,
            );
          heldBeforeRead?.release();
        }
        if (!isLoadStale()) {
          onStagedProseLoaded?.();
          committed.current = true;
          beatLoad?.onUnsaved(() => {
            if (isLoadStale()) return;
            if (!documentSession.isDirtyRef.current)
              setIsDirtyRef.current(true);
            schedule("keep");
          });
        }
      } catch (err) {
        if (!isLoadStale()) {
          if (guard && !guard()) return keepCurrent();
          if (!loadStarted) {
            // The old binding remains authoritative until the pre-switch
            // flush succeeds. Restore the tab target and keep the live draft;
            // invalidating the mutation gate here would strand that draft.
            const handled = handlePreSwitchFlushFailure({
              loadStarted,
              previousId: prevId,
              currentId: nodeId,
              groupIndex,
              // Do not use the normal guarded setters here. A failed flush can
              // itself be caused by a pending inline-AI session, so those
              // setters would reject the restoration and leave the new tab
              // selected while the old document is still mounted.
              restorePrimary: (id) => {
                const state = useTabStore.getState();
                if (state.activeTabId === nodeId) {
                  useTabStore.setState({
                    activeTabId: id,
                    activeGroupIndex: 0,
                  });
                }
              },
              restoreSecondary: (id) => {
                const state = useTabStore.getState();
                if (state.secondaryActiveTabId === nodeId) {
                  useTabStore.setState({ secondaryActiveTabId: id });
                }
              },
              restoreDocumentProjection: () => {
                if (
                  !isCodexMode ||
                  phaseIdOverride !== undefined ||
                  prevId !== nodeId
                ) {
                  return;
                }
                const state = useTabStore.getState();
                const failedOverride = overridePhaseId ?? null;
                const previousOverride = loadedCodexTabOverrideRef.current;
                const tabs =
                  groupIndex === 0 ? state.tabs : state.secondaryTabs;
                const activeId =
                  groupIndex === 0
                    ? state.activeTabId
                    : state.secondaryActiveTabId;
                const currentTab = tabs.find((tab) => tab.nodeId === nodeId);
                if (
                  activeId !== nodeId ||
                  currentTab?.contentType !== "codex" ||
                  (currentTab.overridePhaseId ?? null) !== failedOverride
                ) {
                  return;
                }
                const restoredTabs = tabs.map((tab) =>
                  tab.nodeId === nodeId
                    ? { ...tab, overridePhaseId: previousOverride }
                    : tab,
                );
                if (groupIndex === 0) {
                  useTabStore.setState({ tabs: restoredTabs });
                } else {
                  useTabStore.setState({ secondaryTabs: restoredTabs });
                }
              },
            });
            if (handled) {
              // A same-id Phase restoration also changes this effect's
              // dependency. Skip its second flush/load pass; the old document
              // is still mounted and remains the authoritative draft.
              preserveCurrentLoadedDocumentRef.current = prevId;
            }
            setIsSceneContentLoading(false);
            debugLog.error(
              "EditorPane",
              `pre-switch save failed ${prevId.slice(0, 8)}`,
              errorDetail(err),
            );
            return;
          }
          // 本文に追記がないまま読込みが失敗した時は、読取り中の保存予約を通さない。
          if (guard) cancel();
          loadedTimelapseDescriptorRef.current = null;
          mutationGate.failLoad();
          sceneBodyBaselineRef.current = null;
          centerBody?.fail();
          setLoadedProjection(null, null, "", "");
          if (getFocusedEditor() === editorRef.current) {
            useFocusedContentEditorStore.getState().setCurrent(null, null);
          }
          setIsSceneContentLoading(false);
          const shown = shownRef.current;
          setFailure({
            nodeId,
            hideBody: !isSameDocumentAsShown(
              shown?.editor === editor ? shown.key : null,
              attemptedKey,
              target,
            ),
          });
          // mutation gate は未ロード状態のまま = この doc は保存されない。無言で
          // rethrow すると「空のエディタが出て本文が消えた」ようにしか見えない
          // ため、ログ + トーストで可視化する。
          debugLog.error(
            "EditorPane",
            `switchScene failed ${nodeId.slice(0, 8)}`,
            errorDetail(err),
          );
          toast.error(
            i18next.t("sceneLoad.failed", { reason: rootCause(err) }),
          );
        }
        throw err;
      } finally {
        // 読取り中に「保持」を選んだ時も、同じ画面なら今の本文で入力を再開する。
        if (guard?.cancelled && previousKey && !isTargetStale())
          resumeCurrent(previousKey);
        if (!cancelled) beatLoad?.finish();
        centerBody?.abandon();
        markEnd("editor.switchScene");
      }
    }

    // The load path already records and surfaces its terminal failure. Effect
    // setup cannot await it, so explicitly terminate the rejection instead of
    // leaking a global unhandled-rejection event.
    void switchScene().catch(() => {});
    return () => {
      cancelled = true;
      abandoned.abort();
      beatLoad?.cancel();
    };
  }, [
    beginBeatLoad,
    nodeId,
    editor,
    activeTreeProjectId,
    activeWorkspacePath,
    schedule,
    flush,
    cancel,
    isCodexMode,
    isEntryMode,
    beginCenterBody,
    isFileBacked,
    treeNodeType,
    contentType,
    overridePhaseId,
    phaseIdOverride,
    groupIndex,
    effectiveInputScopeKey,
    externalReloadNonce,
    stagedProseReloadRef,
    inputTargetProjectionKey,
    workspaceOpenRevision,
    phaseResolutionSceneId,
    phaseSceneTimeIndex,
    phaseResolutionMode,
    beginApplyingExternalUpdate,
    mutationGate,
    sceneBodyBaselineRef,
    runProgrammaticProjectionUpdate,
    setIsDirtyRef,
    documentSession.isDirtyRef,
    setLoadedPhaseId,
    splitLineage,
    deferredPeerPersistRef,
    editorContainerRef,
    editorInstanceIdRef,
    editorRef,
    isVerticalModeNow,
    loadedDocumentKeyRef,
    loadedTimelapseDescriptorRef,
    pendingCursorRestoreRef,
    prevSceneIdRef,
    saveSceneIdRef,
    savedEditorStateRef,
    setChronicleEventTitle,
    setIsSceneContentLoading,
    setLoadedProjection,
    wasEmptyRef,
  ]);

  useEffect(() => {
    committed.current = false;
  }, [load, codexPhaseStructureKey, saveFinishedNonce]);

  useEffect(() => {
    if (workspaceSwitch) {
      // Native の遷移は確定を解除し、終えた後に読み直す。
      if (workspaceSwitch === "native") committed.current = false;
      // ローカルの静止中は lease が入力を止める。
      if (
        committed.current &&
        workspaceSwitch === "local" &&
        isQuiescenceLeaseActive("workspace-open")
      )
        return;
      setIsSceneContentLoading(true);
      setFailure(null);
      return;
    }
    // path や open revision が変われば load が変わり、上の効果が確定を解除する。
    // 同じ文書が確定済みなら、切替中の表示だけを終える。
    if (committed.current) {
      setIsSceneContentLoading(false);
      return;
    }
    return load();
  }, [
    load,
    codexPhaseStructureKey,
    saveFinishedNonce,
    workspaceSwitch,
    setIsSceneContentLoading,
  ]);

  return failure?.nodeId === nodeId ? failure : null;
}
