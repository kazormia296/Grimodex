import { usePhaseStore } from "@/features/codex/phaseStore";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import { getSnippet } from "@/features/snippets/api";
import { getCodexEntry } from "@/features/codex/api";
import { centralSaveConflict } from "./document/centralSaveConflict";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { getEvent } from "@/features/chronicle/api";
import { getSceneVersion } from "@/features/tree/api";
import { useState, useEffect, useRef, useCallback } from "react";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import type { useEditor } from "@tiptap/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { areSplitInlineAiDocumentsEqual } from "./inlineAi/prepareSplitInlineAi";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  applyPendingForeshadowRefresh,
  applyPendingForeshadowRefreshForFlush,
  deferForeshadowRefresh,
  discardPendingForeshadowRefresh,
  hasPendingForeshadowRefresh,
  isEditorComposing,
} from "@/features/editor/pendingForeshadowRefresh";
import {
  externalDocumentStateKey,
  type ExternalEditConflict,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import {
  holdConflict,
  KeepInterruptedError,
} from "@/features/concurrency/keepConflictHold";
import type { KeepEdit } from "./ExternalEditConflictBanner";
import { linkBeatMoves, assembleMerge } from "./externalMerge/linkBeatMoves";
import { reconcileSceneBody } from "./document/sceneBodyReconcile";
import { blankIfEmptyDoc } from "./document/blankIfEmptyDoc";
import { reconcileUnplacedBeats } from "./beat/unplacedBeatReconcile";
import { readSceneForKeep } from "./useEditorPaneDocumentLoad";
import {
  useAutoSave,
  resolveRetiringEditorSave,
  type AutoSave,
  type AutoSaveSaveOptions,
} from "@/hooks/useAutoSave";
import { hasExternalEditConflictForStateKey } from "@/lib/externalEditConflictRegistry";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { isVersionConflictError } from "@/lib/versionConflict";
import {
  defaultEditorDocumentServices,
  saveEditorDocument,
  type StagedProseSave,
} from "@/features/editor/document/saveEditorDocument";
import { type SaveSnapshot } from "@/features/editor/document/mutationGate";
import {
  documentKeyFromBinding,
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import { scheduleAutoRevision } from "@/features/revision/autoRevisionScheduler";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
  isSameWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { isInlineAiSaveBlocked } from "@/features/editor/editorEventPolicy";
import { type LoadedTimelapseDescriptor } from "@/features/editor/sceneEditorTransactionPipeline";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useEditorSettings } from "@/features/settings/hooks/useEditorSettings";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { peerPersistedBindingDisposition } from "@/features/editor/inlineAi/inlineAiPeerGuard";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  beatDocFromJson,
  beatDocOfList,
  getUnreadableBeatBasis,
  getUnplacedBeatBasis,
  recordUnplacedBeatBasis,
  retainedBeatsOf,
} from "@/features/editor/beat/unplacedBeatBasis";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import {
  createRevision,
  getLatestRevisionContent,
} from "@/features/revision/api";
import {
  allowBeatDiscard,
  followLoadedBeats,
  type UnplacedBeat,
  revokeBeatDiscard,
  isUnplacedBeatListReplacedSince,
  unplacedBeatEditRevision,
  unplacedBeatListMark,
  useUnplacedBeatsStore,
} from "@/features/editor/beat/unplacedBeatsStore";
import { discardBeatEditsOnClose } from "@/features/editor/beat/discardBeatEdits";
import {
  announcePersistedBinding,
  registerLoadingSurface,
  registerSaveHandler,
  registerPersistedBindingHandler,
  registerDiscardHandler,
  registerRecoveryDraftProvider,
  registeredEditorInstances,
  retainEditorRecoveryDraft,
  draftScope,
  clearRetainedEditorRecoveryDraft,
  unregisterSaveHandler,
  unregisterPersistedBindingHandler,
  unregisterDiscardHandler,
  unregisterRecoveryDraftProvider,
  dirtyGatedSaveHandler,
  type PersistedPeerContext,
  type RegisteredSaveOptions,
} from "@/features/editor/editorSaveRegistry";
import { applyPeerDocument, resetPeerUndo } from "./document/applyPeerDocument";
import { registerStandaloneKeepMine } from "./standaloneKeepMine";
import { peerSaveStep } from "./document/splitLineage";
import {
  cancelRequestedReload,
  captureReload,
  forgetReloadBody,
  recordReloadBody,
  registerReloadPane,
  startReloadBodySave,
} from "./document/reloadGuard";
import {
  forgetRemovedForeshadowMarks,
  removedForeshadowMarks,
} from "./document/shownForeshadowMarks";
import type { RemovedForeshadowMarks } from "@/../electron/shared/removedForeshadowMarks";
import { debugLog, errorDetail, rootCause } from "@/lib/debugLog";
import {
  createDocumentSaveSession,
  hasPendingCoordinatedDocumentMutation,
  isExclusiveDocumentLeaseActive,
  runCoordinatedDocumentSave,
  type DocumentSaveContext,
} from "@/features/editor/document/documentSaveCoordinator";
import { checkpointPerfSession, markStart, markEnd } from "@/lib/perfLog";
import type { GroupIndex } from "@/features/editor/tabStore";
import { guardInlineAiPending } from "@/features/editor/inlineAi/pendingGuard";
import {
  AlreadyNotifiedSaveError,
  INLINE_AI_SAVE_BLOCKED_MESSAGE,
  SaveDeferredError,
} from "@/features/editor/document/saveErrors";
import {
  shouldClearRetainedEditorRecoveryDraft,
  type EditorSaveAttemptResult,
  type SaveAheadResult,
} from "@/features/editor/document/editorSaveResult";
import type { RefObject } from "react";
import type { EditorInstanceId } from "./document/documentKey";
import type { LoadedEditorBinding } from "./document/types";
import type { SplitLineage } from "./document/splitLineage";
import type { EditorDocumentSession } from "./document/useEditorDocumentSession";
import { isHandedOffFrom, type SceneBodyBaseline } from "./sceneBodySaveRetry";
import {
  isUnplacedBeatInputPending,
  subscribeSceneBodyHandoff,
} from "./useEditorPaneSceneVersionHandoff";
import {
  clearStaleBodyMark,
  hasStaleBodyMark,
  markStaleBody,
} from "./staleBodyMarks";
import { showsStoredBody } from "./showsStoredBody";
import type {
  PreparedStagedProseReload,
  StagedProseApply,
} from "./inlineAi/applyStagedProse";
import { notifyDiscardedSave } from "./notifyDiscardedSave";
import { pendingPhaseCopy, phaseBodyCopy } from "./phaseBodyCopy";

function sceneMerge(
  editor: TiptapEditor,
  id: string,
  baseline: SceneBodyBaseline | null,
  stored: SceneBodyBaseline,
) {
  const body = (raw: string) => {
    const content =
      !raw || raw === "{}" ? "" : blankIfEmptyDoc(JSON.parse(raw));
    const doc =
      content === ""
        ? editor.schema.topNodeType.createAndFill()!
        : editor.schema.nodeFromJSON(content);
    if (doc.type !== editor.schema.topNodeType)
      throw new Error("Invalid scene document");
    doc.check();
    return doc;
  };
  const mineBeats = useUnplacedBeatsStore.getState().getBeats(id);
  const savedDoc = beatDocFromJson(stored.unplacedBeatsDoc);
  const unreadable = getUnreadableBeatBasis(id);
  // 読めない列は、原文も欄も変わっていない時だけ原文のまま運ぶ。
  if (unreadable || savedDoc === null) {
    if (
      unreadable?.raw !== stored.unplacedBeatsDoc ||
      unreadable.shown !== JSON.stringify(mineBeats)
    ) {
      throw new KeepInterruptedError("Cannot reconcile unreadable beats");
    }
  }
  const savedBeats: UnplacedBeat[] =
    savedDoc === null ? mineBeats : JSON.parse(savedDoc);
  const baseDoc = baseline && beatDocFromJson(baseline.unplacedBeatsDoc);
  const known =
    baseline &&
    (unreadable
      ? baseline.unplacedBeatsDoc === unreadable.raw
      : baseDoc === getUnplacedBeatBasis(id)?.doc);
  const baseBody = known ? body(baseline.contentJson) : null;
  const baseBeats: UnplacedBeat[] | null = known
    ? baseDoc
      ? JSON.parse(baseDoc)
      : mineBeats
    : null;
  const savedBody = body(stored.contentJson);
  const linked = linkBeatMoves({
    base:
      baseBody && baseBeats
        ? { body: baseBody.toJSON().content, beats: baseBeats }
        : null,
    bodyRows: reconcileSceneBody(
      baseBody && JSON.stringify(baseBody),
      JSON.stringify(editor.state.doc),
      JSON.stringify(savedBody),
    ),
    beatRows: reconcileUnplacedBeats(baseBeats, mineBeats, savedBeats),
    mineBeats,
    savedBeats,
  });
  return {
    linked,
    savedDoc,
    needsChoice:
      !savedBody.eq(baseBody ?? editor.state.doc) ||
      linked.units.some((unit) => unit.kind === "both"),
  };
}

export interface DeferredPeerPersist {
  binding: LoadedEditorBinding;
  persistedContent: object | undefined;
  context?: PersistedPeerContext;
}

type PersistedBindingHandler = (
  binding: LoadedEditorBinding,
  persistedContent?: object,
  context?: PersistedPeerContext,
) => void;

/** 画面の文を手動の版に 1 つ残す。最新の版が同じ文なら作らない。残せなければ投げる。 */
async function keepSceneTextAsRevision(
  sceneId: string,
  content: string,
): Promise<void> {
  const scope = captureWorkspaceWriteScope(getCurrentProjectId());
  const isLatest = async () =>
    (await getLatestRevisionContent("scene", sceneId)) === content;
  if (await isLatest()) return;
  const created = await createRevision({
    scope,
    entityType: "scene",
    entityId: sceneId,
    content,
    snapshotType: "manual",
  });
  // null は「最新と同じ」か「拒まれた」。読み直して分ける。
  if (!created && !(await isLatest())) {
    throw new Error("The scene text was not recorded as a revision");
  }
}

interface EditorPaneSaveOptions {
  documentSession: Pick<
    EditorDocumentSession,
    | "mutationGate"
    | "sceneBodyBaselineRef"
    | "isDirty"
    | "isDirtyRef"
    | "setDirtyRef"
    | "setSaving"
  >;
  activeLoadedDocumentKey: DocumentKey | null;
  sceneDocumentKey: DocumentKey | null;
  editorRef: RefObject<ReturnType<typeof useEditor> | null>;
  editorInstanceIdRef: RefObject<EditorInstanceId>;
  loadedDocumentKeyRef: RefObject<DocumentKey | null>;
  loadedTimelapseDescriptorRef: RefObject<LoadedTimelapseDescriptor | null>;
  inputProjectionReadyRef: RefObject<boolean>;
  setReloadHold?: (hold: boolean) => void;
  inputProjectionKeyRef: RefObject<string>;
  splitLineage: SplitLineage;
  beginApplyingExternalUpdate: () => () => void;
  runProgrammaticProjectionUpdate: (update: () => void) => void;
  groupIndex: GroupIndex;
  /** undefined 以外なら Codex パネルの中央（standalone）。 */
  phaseIdOverride?: string | null;
}

export function useEditorPaneSave({
  documentSession,
  activeLoadedDocumentKey,
  sceneDocumentKey,
  editorRef,
  editorInstanceIdRef,
  loadedDocumentKeyRef,
  loadedTimelapseDescriptorRef,
  inputProjectionReadyRef,
  setReloadHold,
  inputProjectionKeyRef,
  splitLineage,
  beginApplyingExternalUpdate,
  runProgrammaticProjectionUpdate,
  groupIndex,
  phaseIdOverride,
}: EditorPaneSaveOptions) {
  const { autoSaveDelay } = useEditorSettings();
  const {
    mutationGate,
    sceneBodyBaselineRef,
    isDirty,
    isDirtyRef,
    setDirtyRef: setIsDirtyRef,
    setSaving: setIsSaving,
  } = documentSession;
  const [documentSaveSession] = useState(createDocumentSaveSession);
  const deferredPeerPersistRef = useRef<DeferredPeerPersist | null>(null);
  const persistedBindingHandlerRef = useRef<PersistedBindingHandler | null>(
    null,
  );
  const reviewing = useRef<string | null>(null);
  // 確認した版に対する最初の保存は、版だけ進んだ場合も自動で取り直さない。
  const keepSave = useRef<{
    binding: LoadedEditorBinding;
    baseline: SceneBodyBaseline;
    conflict: ExternalEditConflict;
  } | null>(null);
  const coreSave = useCallback(
    async (
      snapshot: SaveSnapshot,
      doc: ProseMirrorNode,
      removedMarks: RemovedForeshadowMarks,
      context: DocumentSaveContext = {},
      stagedProse?: StagedProseSave,
    ) => {
      markStart("editor.coreSave");
      try {
        return await saveEditorDocument(
          snapshot.binding,
          doc,
          defaultEditorDocumentServices,
          {
            sceneBodyBaseline:
              keepSave.current?.binding === snapshot.binding
                ? undefined
                : (sceneBodyBaselineRef.current ?? undefined),
            removedForeshadowMarks: removedMarks,
            ...(stagedProse && { stagedProse }),
            timelapseDocument: loadedTimelapseDescriptorRef.current?.document,
            timelapseDocumentIdentity:
              loadedTimelapseDescriptorRef.current?.documentIdentity,
            ...(context.preexistingDraft ? { preexistingDraft: true } : {}),
          },
        );
      } finally {
        markEnd("editor.coreSave");
      }
    },
    [loadedTimelapseDescriptorRef, sceneBodyBaselineRef],
  );

  // 伏線 mark の baseVersion の更新（pending）を適用する囲み。dirty を立てない
  // programmatic な dispatch（保存結果の反映と同形）。
  const runForeshadowRefresh = useCallback(
    (apply: () => void) => {
      mutationGate.runProgrammatic(() => {
        runProgrammaticProjectionUpdate(apply);
      });
    },
    [mutationGate, runProgrammaticProjectionUpdate],
  );

  // 「保存せず閉じる」の回数。依頼の後に閉じられた保存は、知らせ方を変える。
  const discardCountRef = useRef(0);
  const saveLatestFn = useCallback(
    async (
      context: DocumentSaveContext = {},
      // 列に並んでいる間に閉じられた保存も数えるため、依頼の時の値を受ける。
      discardCountAtIssue: number = discardCountRef.current,
      staged?: StagedProseApply,
      direct?: AutoSave["captureReservation"],
    ): Promise<EditorSaveAttemptResult> => {
      // T0 の直前（doc の捕捉より前）：前の保存で未適用の伏線 mark の baseVersion を
      // 適用する。適用できない（日本語の変換中）背景の保存は、doc の捕捉・setIsSaving・
      // hold・native の呼び出しより前に延期する（古い baseVersion で FORESHADOW_VERSION_MISMATCH
      // にならないため。EAR-7）。flush（閉じる・切替・手動保存）は延期せず、変換を確定させて適用する。
      const preEditor = editorRef.current;
      if (
        !staged &&
        preEditor &&
        !preEditor.isDestroyed &&
        hasPendingForeshadowRefresh(preEditor)
      ) {
        if (context.background === true) {
          if (!applyPendingForeshadowRefresh(preEditor, runForeshadowRefresh)) {
            throw new SaveDeferredError();
          }
        } else {
          applyPendingForeshadowRefreshForFlush(
            preEditor,
            runForeshadowRefresh,
          );
        }
      }
      const snapshot = staged?.snapshot ?? mutationGate.captureSave(preEditor);
      const doc = staged?.doc ?? preEditor?.state.doc;
      if (!snapshot || !doc) {
        // 未保存の本文を持つ切替元では、書けなかった flush を成功扱いにしない。
        if (isDirtyRef.current) {
          throw new Error("Cannot save an editor document before it is loaded");
        }
        // coreSave 側でも skip するが、ここで弾かないと後続の auto-revision が
        // 未ロードの空 doc を getJSON してリビジョン履歴に書き込んでしまう
        // (実機ログで確認: save skipped 直後に空 doc の revision insert)。
        // dirty 解除も「保存していないのに消す」ことになるので丸ごと skip する。
        debugLog.warn("EditorPane", "saveFn skipped: document is not loaded");
        return { persisted: false, committed: false };
      }
      const loaded = loadedDocumentKeyRef.current;
      if (pendingPhaseCopy(loaded))
        return { persisted: false, committed: false };
      const confirm = direct?.();
      const heldKey = documentKeyFromBinding(snapshot.binding);
      const heldStateKey = externalDocumentStateKey(heldKey);
      if (reviewing.current === heldStateKey) {
        throw new AlreadyNotifiedSaveError("Scene is waiting for review");
      }
      const keep = keepSave.current;
      if (
        keep &&
        ((sceneBodyBaselineRef.current === keep.baseline &&
          snapshot.binding !== keep.binding) ||
          isHandedOffFrom(sceneBodyBaselineRef.current, keep.baseline))
      ) {
        useExternalWriteStore.getState().pushConflict(keep.conflict);
        throw new AlreadyNotifiedSaveError(
          "Scene version changed after review",
        );
      }
      const codexBody = heldKey.kind === "codex" && heldKey.phaseId === null;
      const snippetOrEvent =
        heldKey.kind === "snippet" || heldKey.kind === "chronicle-event";
      if (
        snapshot.binding.restoredFrom &&
        hasExternalEditConflictForStateKey(heldStateKey)
      ) {
        throw new AlreadyNotifiedSaveError(
          "Restored draft is waiting for conflict resolution",
        );
      }
      if (
        (codexBody || snippetOrEvent) &&
        hasExternalEditConflictForStateKey(heldStateKey)
      ) {
        throw new AlreadyNotifiedSaveError("editor has an unresolved conflict");
      }
      if (
        !staged &&
        hasStaleBodyMark(heldStateKey, editorInstanceIdRef.current, "body")
      ) {
        // 打っていないなら書くものが無い。打っていれば、帯を出し直して作者に選ばせる。
        if (!isDirtyRef.current) return { persisted: false, committed: false };
        useExternalWriteStore.getState().pushConflict({
          documentKey: heldKey,
          sceneId: heldKey.id,
          domain: heldKey.kind,
          opType: `${heldKey.kind}.update`,
          entityId: heldKey.id,
        });
        throw new AlreadyNotifiedSaveError("editor body is based on old text");
      }
      const inlineAi = useInlineAiStore.getState();
      if (
        !staged &&
        isInlineAiSaveBlocked({
          inlineAiStatus: inlineAi.status,
          activeEditor: inlineAi.activeEditor,
          editor: editorRef.current,
        })
      ) {
        guardInlineAiPending();
        throw new AlreadyNotifiedSaveError(INLINE_AI_SAVE_BLOCKED_MESSAGE);
      }
      setIsSaving(true);
      // 本文（doc）と同じ同期区間で取る。保存の完了後の表は、後の打鍵を含む。
      let savedLineage = splitLineage.current();
      const baselineAtStart = sceneBodyBaselineRef.current;
      const workspaceAtStart =
        heldKey.kind === "tree" ? null : getCurrentWorkspaceIdentity();
      // 取り消し・やり直しの返事を待つ間の拒否は、返事の後に版を取り直して通る。帯は出さない。
      const replayingAtStart = useGlobalHistoryStore.getState().isReplaying;
      const removedMarks = removedForeshadowMarks(editorRef.current, doc);
      let result: Awaited<ReturnType<typeof coreSave>>;
      const finishWrite = staged
        ? undefined
        : startReloadBodySave(mutationGate, doc);
      try {
        result = await coreSave(
          snapshot,
          doc,
          removedMarks,
          context,
          staged?.payload,
        );
        if (keep?.binding === snapshot.binding && keepSave.current === keep)
          keepSave.current = null;
        finishWrite?.(true);
        splitLineage.noteSaveResult(true);
      } catch (error) {
        finishWrite?.(false);
        splitLineage.noteSaveResult(false);
        const conflict = centralSaveConflict(snapshot.binding, error);
        if (
          keep?.binding === snapshot.binding &&
          keepSave.current === keep &&
          discardCountRef.current === discardCountAtIssue &&
          (isVersionConflictError(error) ||
            rootCause(error).includes("scene content conflict"))
        ) {
          useExternalWriteStore.getState().pushConflict(keep.conflict);
        } else if (
          snapshot.binding.restoredFrom &&
          (heldKey.kind === "codex" || heldKey.kind === "tree") &&
          (isVersionConflictError(error) ||
            (heldKey.kind === "tree" &&
              rootCause(error).includes("scene content conflict")))
        ) {
          notifySameRendererDocumentWrite(heldKey, {
            domain: heldKey.kind,
            opType: `${heldKey.kind}.update`,
          });
        } else if (
          conflict &&
          workspaceAtStart &&
          !replayingAtStart &&
          !useGlobalHistoryStore.getState().isReplaying &&
          isCurrentWorkspaceIdentity(workspaceAtStart) &&
          discardCountRef.current === discardCountAtIssue &&
          mutationGate.captureSave()?.binding === snapshot.binding &&
          registeredEditorInstances(heldKey.id).has(editorInstanceIdRef.current)
        ) {
          if (snapshot.binding.restoredFrom && snippetOrEvent) {
            notifySameRendererDocumentWrite(heldKey, conflict);
          } else {
            useExternalWriteStore.getState().pushConflict({
              documentKey: heldKey,
              sceneId: heldKey.id,
              ...conflict,
            });
          }
        }
        throw error;
      } finally {
        setIsSaving(false);
      }
      let projected = !staged;
      if (staged) {
        const finish = beginApplyingExternalUpdate();
        try {
          if (mutationGate.mayClearDirty(snapshot)) {
            runProgrammaticProjectionUpdate(() => {
              projected = staged.project(
                result.persistedSceneBody?.contentVersion,
              );
              if (projected) {
                splitLineage.edited();
                savedLineage = splitLineage.current();
              }
            });
          }
          if (!projected) savedLineage = undefined;
        } finally {
          finish();
        }
      }
      const version = result.binding.loadedVersion;
      if (staged && !staged.isCurrentScope()) {
        return { persisted: true, committed: false, version };
      }
      const persistedForeshadows = result.persistedSceneBody?.foreshadowRows;
      const currentEditor = editorRef.current;
      if (
        projected &&
        persistedForeshadows?.length &&
        currentEditor &&
        !currentEditor.isDestroyed
      ) {
        // 変換中でなければ従来どおり直ちに適用する。変換中なら pending に残し、
        // compositionend／blur／次の保存の T0 で必ず適用する（捨てない。§3.3a）。
        deferForeshadowRefresh(currentEditor, persistedForeshadows);
        applyPendingForeshadowRefresh(currentEditor, runForeshadowRefresh);
      }
      markStart("editor.save.durableComplete");
      let committed: boolean;
      try {
        // Persisted version always advances for the same loaded document. Edits
        // that arrived while the write was in flight keep dirty set and will use
        // the new baseVersion on the coalesced follow-up save.
        committed =
          projected && mutationGate.commitSave(snapshot, result.binding);
        if (projected && result.sceneBodyBaseline) {
          const baseline = sceneBodyBaselineRef.current;
          const handedOff = isHandedOffFrom(baseline, baselineAtStart);
          // 保存の途中の版の引き継ぎは束ねを差し替えるので、commitSave は確定しない。
          // その時だけ書いた版へ進める。読み直しで差し替わった束ねは進めない（画面の
          // 本文が古いまま版だけ新しくなり、次の保存が書いた分を消す）。
          if (handedOff) mutationGate.advancePeerSave(result.binding);
          if (
            mutationGate.captureSave()?.binding === result.binding &&
            (baseline === baselineAtStart || handedOff)
          ) {
            sceneBodyBaselineRef.current = {
              ...result.sceneBodyBaseline,
              // 保存の後、画面には伏線の印の版が入る。打鍵が無ければ今の画面を控える。
              shownDoc:
                committed && currentEditor && !currentEditor.isDestroyed
                  ? currentEditor.state.doc
                  : doc,
            };
          }
        }
        if (
          projected &&
          mutationGate.captureSave()?.binding === result.binding
        ) {
          recordReloadBody(mutationGate, doc);
          if (currentEditor)
            forgetRemovedForeshadowMarks(
              currentEditor,
              result.persistedSceneBody?.removedForeshadowMarks,
            );
        }
        if (committed) {
          splitLineage.markSaved();
          setIsDirtyRef.current(false);
          useEditorSessionStore
            .getState()
            .setDocumentDirty(
              documentKeyFromBinding(result.binding),
              false,
              editorInstanceIdRef.current,
            );
        }
        // 保存中に打たれた分があれば（committed が偽）、doc は T0 の本文で、peer は live
        // mirror で既に T0 より新しい本文を持っている。T0 を content として渡すと、
        // 受け手が clean のとき setContent で巻き戻して打鍵を失う（EAR-23）。
        // その場合は content を付けずに版だけ announce する（受け手は setContent せず
        // 版だけ進める）。続く追従保存が最新の本文を content 付きで announce する。
        // 保存せず閉じた後に書き終わった項目・段階・断片・出来事の保存は、版を渡さない。
        // 開き直した画面や詳細欄はこの本文を持たず、版だけ進むと次の保存が消す。
        if (
          discardCountRef.current !== discardCountAtIssue &&
          result.binding.kind !== "tree"
        ) {
          notifyDiscardedSave(result.binding);
        } else {
          announcePersistedBinding(
            documentKeyFromBinding(result.binding),
            editorInstanceIdRef.current,
            result.binding,
            committed || (staged && !projected) ? doc.toJSON() : undefined,
            savedLineage && {
              baseVersion:
                result.persistedSceneBody?.rebasedBaseVersion ??
                snapshot.binding.loadedVersion,
              lineage: savedLineage,
              savedDoc: doc,
              foreshadowRows: persistedForeshadows,
            },
            undefined,
            snapshot.binding.loadedVersion,
          );
        }
        if (
          result.persistedSceneBody?.proseReverted &&
          mutationGate.captureSave()?.binding === result.binding
        ) {
          useProseStagingStore.getState().requestResurface(result.binding.id);
        }
      } finally {
        markEnd("editor.save.durableComplete");
      }
      checkpointPerfSession("durableSave");

      // Auto-revision is non-critical and uses the exact JSON that reached the
      // durable scene write. The scoped queue flushes before workspace switches.
      if (
        snapshot.binding.kind === "tree" &&
        result.persistedSceneBody &&
        useTreeStore.getState().projectId
      ) {
        const id = snapshot.binding.id;
        const intervalMs =
          useSettingsStore.getState().getNumber("revision.autoInterval", 5) *
          60 *
          1000;
        // Retain the historical attribution label for the former serialization
        // stage. It should now measure only the exact-string handoff and remain
        // near zero because `doc.toJSON()` is not called here.
        markStart("editor.autoRevision.serialize");
        const revisionContentJson = result.persistedSceneBody.contentJson;
        markEnd("editor.autoRevision.serialize");
        scheduleAutoRevision({
          workspaceIdentity: getCurrentWorkspaceIdentity(),
          projectId: useTreeStore.getState().projectId,
          sceneId: id,
          contentVersion: result.persistedSceneBody.contentVersion,
          contentJson: revisionContentJson,
          intervalMs,
          keepCount: useSettingsStore
            .getState()
            .getNumber("revision.keepCount", 50),
        });
      }
      const attempt = { persisted: true, committed, version };
      if (confirm && shouldClearRetainedEditorRecoveryDraft(attempt)) {
        const saved = {
          binding: result.binding,
          editGeneration: snapshot.editGeneration,
        };
        confirm(
          () =>
            loaded === loadedDocumentKeyRef.current &&
            !isDirtyRef.current &&
            editorRef.current === preEditor &&
            preEditor?.state.doc === doc &&
            mutationGate.mayClearDirty(saved),
        );
      }
      return attempt;
    },
    [
      loadedDocumentKeyRef,
      coreSave,
      beginApplyingExternalUpdate,
      runProgrammaticProjectionUpdate,
      editorInstanceIdRef,
      isDirtyRef,
      editorRef,
      mutationGate,
      sceneBodyBaselineRef,
      runForeshadowRefresh,
      setIsDirtyRef,
      setIsSaving,
      splitLineage,
    ],
  );
  const saveFn = useCallback(
    async (
      context?: AutoSaveSaveOptions,
      direct?: AutoSave["captureReservation"],
    ) => {
      const saveKey = activeLoadedDocumentKey ?? loadedDocumentKeyRef.current;
      const canSave = context?.canSaveBeforeInlineAi;
      const discardCountAtIssue = discardCountRef.current;
      const saveLatest = canSave
        ? (saveContext?: DocumentSaveContext) => {
            if (loadedDocumentKeyRef.current !== saveKey || !canSave()) {
              throw new SaveDeferredError();
            }
            return saveLatestFn(
              { ...saveContext, background: true },
              discardCountAtIssue,
            );
          }
        : (saveContext?: DocumentSaveContext) => {
            if (loadedDocumentKeyRef.current !== saveKey) {
              // 読み直しで鍵が変わっても、打った文が残っていなければ失敗にしない。
              if (isDirtyRef.current) {
                throw new Error(
                  "Cannot save an editor document before it is loaded",
                );
              }
              return Promise.resolve({ persisted: false, committed: false });
            }
            return saveLatestFn(
              saveContext,
              discardCountAtIssue,
              undefined,
              direct,
            );
          };
      if (!saveKey) {
        const result = await saveLatest(context);
        if (result.persisted) context?.reportPersisted?.(result);
        if (!result.persisted && isDirtyRef.current) {
          throw new Error("Cannot save an editor document before it is loaded");
        }
        return;
      }
      const result = await runCoordinatedDocumentSave(saveKey, saveLatest, {
        session: documentSaveSession,
        didPersist: (attempt) => attempt.persisted,
        ...(context?.preexistingDraft ? { preexistingDraft: true } : {}),
        ...(context?.background ? { background: true } : {}),
      });
      if (result.persisted) context?.reportPersisted?.(result);
      if (shouldClearRetainedEditorRecoveryDraft(result)) {
        clearRetainedEditorRecoveryDraft(saveKey, editorInstanceIdRef.current);
      }
    },
    [
      activeLoadedDocumentKey,
      documentSaveSession,
      editorInstanceIdRef,
      isDirtyRef,
      loadedDocumentKeyRef,
      saveLatestFn,
    ],
  );

  const autoSave = useAutoSave(saveFn, autoSaveDelay, {
    onActivate: documentSaveSession.activate,
    onRetire: () => documentSaveSession.retire(loadedDocumentKeyRef.current),
    documentKey: () => loadedDocumentKeyRef.current,
    detachedOwner: () => editorInstanceIdRef.current,
  });
  const { schedule, cancel, pause, resume, flush: flushAutoSave } = autoSave;
  const { prepare, captureReservation, status } = autoSave;
  const flush = useCallback<AutoSave["flush"]>(
    (options) => {
      // 切替時は、直接保存で同じ本文・版・世代が確定した予約だけを先に消化する。
      if (
        loadedDocumentKeyRef.current !== null &&
        !inputProjectionReadyRef.current &&
        !isDirtyRef.current &&
        status() === "unsaved"
      ) {
        prepare(
          () => isDirtyRef.current,
          () => true,
        );
      }
      return flushAutoSave(options);
    },
    [
      flushAutoSave,
      inputProjectionReadyRef,
      isDirtyRef,
      loadedDocumentKeyRef,
      prepare,
      status,
    ],
  );
  // 変換中と入力中の条件は呼び手の canSave が持つ。
  const prepareSave = useCallback(
    (
      canSave?: () => boolean,
      report?: (result: SaveAheadResult) => void,
      completedBindings?: Set<LoadedEditorBinding>,
    ) => {
      const key = activeLoadedDocumentKey;
      const snapshot = mutationGate.captureSave();
      if (!key || !snapshot) {
        report?.({ kind: "unsettled", reason: "not-issued" });
        return "deferred";
      }
      const dirty = () => isDirtyRef.current;
      let completed: LoadedEditorBinding | undefined;
      const current = () =>
        loadedDocumentKeyRef.current === key &&
        inputProjectionReadyRef.current &&
        mutationGate.captureSave()?.editGeneration ===
          snapshot.editGeneration &&
        !hasExternalEditConflictForStateKey(externalDocumentStateKey(key)) &&
        // 集計では、確定した面の後ろに並んだ保存の決着を全員の終了時に調べる。
        !(status() === "saving" || completed
          ? isExclusiveDocumentLeaseActive(key)
          : hasPendingCoordinatedDocumentMutation(key)) &&
        canSave?.() !== false;
      if (!report) return prepare(dirty, current);

      const initial = status();
      const wasDirty = dirty();
      let attempt: EditorSaveAttemptResult | undefined;
      const prepared = prepare(dirty, current, (result) => {
        attempt = result;
        if (!completedBindings || !result.committed) return;
        const saved = mutationGate.captureSave();
        if (
          saved?.editGeneration === snapshot.editGeneration &&
          saved.binding.loadedVersion === result.version
        ) {
          completed = saved.binding;
          completedBindings.add(completed);
        }
      });
      const waiting = typeof prepared !== "string";
      const finish = (state: Awaited<typeof prepared>) => {
        if (state === "failed") {
          report({ kind: "unsettled", reason: "failed" });
        } else if (attempt?.persisted) {
          const latest = mutationGate.captureSave();
          const saved = completedBindings ? completed : latest?.binding;
          // 相手の確定通知が先に予約を外すと prepare は deferred になる。
          // 進んだ束ねが当回の保存由来かは全員の終了時に checkSurface で照合する。
          const advanced =
            state === "deferred" &&
            completed &&
            latest &&
            latest.binding.loadedVersion > completed.loadedVersion &&
            status() === "clean" &&
            !dirty() &&
            current();
          if (
            (state === "done" || advanced) &&
            attempt.committed &&
            latest?.editGeneration === snapshot.editGeneration &&
            saved &&
            attempt.version === saved.loadedVersion
          ) {
            report({ kind: "settled", version: attempt.version });
          } else {
            report({ kind: "unsettled", reason: "changed" });
          }
        } else if (
          (initial === "saving" && waiting) ||
          (initial === "unsaved" && !wasDirty && state === "done")
        ) {
          report({ kind: "unsettled", reason: "other-save" });
        } else if (initial === "clean" && !wasDirty && state === "done") {
          report({ kind: "unneeded" });
        } else {
          report({ kind: "unsettled", reason: "not-issued" });
        }
        return state;
      };
      return waiting ? prepared.then(finish) : finish(prepared);
    },
    [
      activeLoadedDocumentKey,
      inputProjectionReadyRef,
      isDirtyRef,
      loadedDocumentKeyRef,
      mutationGate,
      prepare,
      status,
    ],
  );

  const persistStagedProse = useCallback(
    async (staged: StagedProseApply) => {
      const key = documentKeyFromBinding(staged.snapshot.binding);
      await runCoordinatedDocumentSave(
        key,
        (context) => {
          if (!staged.isCurrent()) throw new SaveDeferredError();
          return saveLatestFn(context, discardCountRef.current, staged);
        },
        {
          session: documentSaveSession,
          didPersist: (attempt) => attempt.persisted,
        },
      );
    },
    [documentSaveSession, saveLatestFn],
  );

  const stagedProseReloadRef = useRef<PreparedStagedProseReload | null>(null);
  const reloadStagedProse = useCallback(
    (reload: PreparedStagedProseReload) => {
      const key = documentKeyFromBinding(reload.loaded.binding);
      const external = useExternalWriteStore.getState();
      const nonce =
        (external.reloadNonce[externalDocumentStateKey(key)] ?? 0) + 1;
      const approve = captureReload(key, undefined, {
        gate: mutationGate,
        doc: reload.expectedDoc,
      });
      if (!approve?.(nonce)) {
        external.pushConflict({
          documentKey: key,
          sceneId: key.id,
          domain: "editor",
          opType: "doc.step",
          entityId: key.id,
        });
        return;
      }
      stagedProseReloadRef.current = { ...reload, nonce };
      external.bumpReloadNonce(key);
    },
    [mutationGate],
  );

  // Register this pane's save function so external callers (tab context menu,
  // agent writes, rename cascade, …) can flush it. dirty ゲート付き:
  // clean な editor への外部 flush は no-op (詳細は dirtyGatedSaveHandler)。
  useEffect(() => {
    if (!activeLoadedDocumentKey) {
      return registerLoadingSurface((key) => {
        // 読込中は loadedDocumentKeyRef も空。EditorPane の投影先は切替のたびに変わる。
        try {
          const [, kind, id, target] = JSON.parse(
            inputProjectionKeyRef.current,
          ) as unknown[];
          if (kind === "codex" && target === "auto") {
            return key.kind === "codex" && key.id === id;
          }
          return (
            typeof target !== "string" || target === encodeDocumentKey(key)
          );
        } catch {
          return true;
        }
      });
    }
    const editorInstanceId = editorInstanceIdRef.current;
    const saveIfDirty = dirtyGatedSaveHandler(
      () => isDirtyRef.current,
      () => saveFn(undefined, captureReservation),
    );
    const saveStateKey = externalDocumentStateKey(activeLoadedDocumentKey);
    const readEditor = () => editorRef.current;
    const unregisterReload = registerReloadPane(
      activeLoadedDocumentKey,
      editorInstanceId,
      {
        gate: mutationGate,
        editor: readEditor,
        setLoading: setReloadHold,
        dirty: () => isDirtyRef.current,
        sameBody(doc, base) {
          // 別の画面から届いた本文は、照合する時だけこちらの schema にそろえる。
          const comparable =
            base instanceof ProseMirrorNode &&
            base.type.schema === doc.type.schema
              ? base
              : doc.type.schema.nodeFromJSON(base.toJSON());
          return areSplitInlineAiDocumentsEqual(doc, comparable);
        },
        composing: () =>
          !!editorRef.current && isEditorComposing(editorRef.current),
        captureBeats(chooseCurrent) {
          const binding = mutationGate.captureSave()?.binding;
          if (binding?.kind !== "tree" || binding.nodeType !== "scene")
            return () => false;
          const beats = () =>
            useUnplacedBeatsStore.getState().getBeats(binding.id);
          const selected = beats();
          const mark = unplacedBeatListMark(binding.id);
          const doc = beatDocOfList(selected);
          if (
            !chooseCurrent &&
            isDirtyRef.current &&
            doc !== getUnplacedBeatBasis(binding.id)?.doc
          )
            return () => true;
          return () => {
            const now = beats();
            if (!isDirtyRef.current || now === selected) return false;
            // 分割の相手が先に列を読み込んだ時は、その列からの編集だけを見る。
            if (isUnplacedBeatListReplacedSince(binding.id, mark))
              return (
                beatDocOfList(now) !== getUnplacedBeatBasis(binding.id)?.doc
              );
            // 読取り中の末尾への追加（生成・Grid）は列の再読が扱う。追加後に打った分は守る。
            return (
              beatDocOfList(now.slice(0, selected.length)) !== doc ||
              now
                .slice(selected.length)
                .some((beat) => unplacedBeatEditRevision(beat.content) > 0)
            );
          };
        },
      },
    );
    const handler = async (
      canSave?: () => boolean,
      options?: RegisteredSaveOptions,
    ) => {
      if (!canSave) return saveIfDirty();
      if (options?.prepare) {
        const completedBindings = isDirtyRef.current
          ? options.completedBindings
          : undefined;
        // 先に終わった面も、ほかの面の保存中に交替・追加入力がないか照合する。
        if (options.checkSurface) {
          const editor = editorRef.current;
          const projection = inputProjectionKeyRef.current;
          const snapshot = mutationGate.captureSave();
          options.checkSurface((savedVersion) => {
            const latest = mutationGate.captureSave();
            return (
              !!editor &&
              editor === editorRef.current &&
              editorInstanceIdRef.current === editorInstanceId &&
              !editor.isDestroyed &&
              !isEditorComposing(editor) &&
              loadedDocumentKeyRef.current === activeLoadedDocumentKey &&
              inputProjectionReadyRef.current &&
              inputProjectionKeyRef.current === projection &&
              !!latest &&
              latest.editGeneration === snapshot?.editGeneration &&
              encodeDocumentKey(documentKeyFromBinding(latest.binding)) ===
                saveStateKey &&
              (savedVersion === undefined ||
                (completedBindings
                  ? completedBindings.has(latest.binding) &&
                    latest.binding.loadedVersion >= savedVersion
                  : savedVersion === latest.binding.loadedVersion))
            );
          });
        }
        if (
          (await prepareSave(canSave, options.report, completedBindings)) ===
          "failed"
        ) {
          throw new AlreadyNotifiedSaveError("AutoSave failed");
        }
        return;
      }
      // 既存の呼び手（改名の波及の前、分割の AI 開始、列の後続）は基点どおり。
      const canSaveThisPane = () =>
        loadedDocumentKeyRef.current === activeLoadedDocumentKey &&
        !hasExternalEditConflictForStateKey(saveStateKey) &&
        canSave();
      if (!canSaveThisPane()) return;
      // A direct save leaves the debounce timer (or failed attempt) armed.
      if (isDirtyRef.current && !schedule()) return;
      await flush({
        editorStaysOpen: true,
        canSaveBeforeInlineAi: canSaveThisPane,
      });
    };
    registerSaveHandler(activeLoadedDocumentKey, editorInstanceId, handler);
    const recoveryProvider = () => {
      const editor = readEditor();
      if (!editor || editor.isDestroyed) return null;
      if (!isDirtyRef.current && reviewing.current !== saveStateKey)
        return null;
      const unplacedBeats = useUnplacedBeatsStore
        .getState()
        .getBeats(activeLoadedDocumentKey.id);
      return {
        plainText: editor.getText(),
        prosemirror: editor.getJSON(),
        ...(unplacedBeats.length > 0 && { unplacedBeats }),
      };
    };
    const captureRecoveryBinding = () =>
      useInlineAiStore.getState().activeEditor !== editorRef.current &&
      loadedDocumentKeyRef.current === activeLoadedDocumentKey
        ? mutationGate.captureSave()?.binding
        : undefined;
    registerRecoveryDraftProvider(
      activeLoadedDocumentKey,
      editorInstanceId,
      recoveryProvider,
      () => mutationGate.captureSave()?.editGeneration,
    );
    const restoredFrom = mutationGate.captureSave()?.binding.restoredFrom;
    if (
      restoredFrom &&
      isDirtyRef.current &&
      schedule() &&
      clearRetainedEditorRecoveryDraft(
        restoredFrom.key,
        restoredFrom.instanceId,
      )
    ) {
      resolveRetiringEditorSave(restoredFrom.key, restoredFrom.instanceId);
    }
    const recoveryScope = draftScope(
      loadedTimelapseDescriptorRef.current?.projectId,
    );
    const encodedSceneKey =
      sceneDocumentKey && encodeDocumentKey(sceneDocumentKey);
    const unsubscribeSceneBody =
      activeLoadedDocumentKey.kind === "tree" &&
      activeLoadedDocumentKey.storage === "database"
        ? subscribeSceneBodyHandoff(
            activeLoadedDocumentKey,
            () => {
              const editor = editorRef.current;
              const binding = mutationGate.captureSave()?.binding;
              if (
                !editor ||
                !inputProjectionReadyRef.current ||
                binding?.kind !== "tree" ||
                binding.storage !== "database" ||
                binding.id !== activeLoadedDocumentKey.id
              ) {
                return null;
              }
              return {
                editor,
                version: binding.loadedVersion,
                generation: binding,
                dirty: isDirtyRef.current,
                commit: (baseline) => {
                  mutationGate.advancePeerSave({
                    ...binding,
                    loadedVersion: baseline.version,
                  });
                  sceneBodyBaselineRef.current = baseline;
                  recordReloadBody(mutationGate, editor.state.doc);
                  splitLineage.load("tree");
                },
              };
            },
            beginApplyingExternalUpdate,
            (apply) =>
              mutationGate.runProgrammatic(() =>
                runProgrammaticProjectionUpdate(apply),
              ),
          )
        : undefined;
    let deferredInlineAiPeerWrite: {
      editor: NonNullable<typeof editorRef.current>;
      projectionKey: string;
    } | null = null;
    let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribeInlineAi = sceneDocumentKey
      ? useInlineAiStore.subscribe((ai, previous) => {
          if (
            !deferredInlineAiPeerWrite ||
            ai.status !== "idle" ||
            previous.status === "idle"
          ) {
            return;
          }
          clearTimeout(reconcileTimer);
          // Accept/Reject dispatch the final deletion or marks after reset().
          reconcileTimer = setTimeout(() => {
            const deferred = deferredInlineAiPeerWrite;
            if (!deferred) return;
            if (
              editorRef.current !== deferred.editor ||
              deferred.editor.isDestroyed ||
              !inputProjectionReadyRef.current ||
              inputProjectionKeyRef.current !== deferred.projectionKey ||
              loadedDocumentKeyRef.current !== sceneDocumentKey
            ) {
              deferredInlineAiPeerWrite = null;
              return;
            }
            const activeAi = useInlineAiStore.getState();
            if (
              activeAi.status !== "idle" &&
              activeAi.activeDocumentKey === encodedSceneKey
            ) {
              return;
            }
            deferredInlineAiPeerWrite = null;
            notifySameRendererDocumentWrite(
              sceneDocumentKey,
              {
                domain: "editor",
                opType: "doc.step",
              },
              { inlineAiPending: false },
            );
          }, 0);
        })
      : undefined;
    // 相手の保存した本文を持った後：伏線の版を取り込み、失敗した保存は予約し直す。
    // 版の取込みは本文の編集ではない。保存済みの受け手を未保存にすると、写しがまだ
    // 届いていない古い本文を発行・保存する道になるので、外からの反映として当てる。
    const adoptPeerForeshadows = (
      currentEditor: TiptapEditor,
      context: PersistedPeerContext | undefined,
    ) => {
      deferForeshadowRefresh(currentEditor, context?.foreshadowRows ?? []);
      const finishExternalUpdate = beginApplyingExternalUpdate();
      try {
        applyPendingForeshadowRefresh(currentEditor, runForeshadowRefresh);
      } finally {
        finishExternalUpdate();
      }
      if (splitLineage.takeSaveFailed() && isDirtyRef.current) schedule();
    };
    const persistedBindingHandler = (
      binding: Parameters<typeof mutationGate.advancePeerSave>[0],
      persistedContent?: object,
      context?: PersistedPeerContext,
      bodylessFrom?: number,
      comparedVersion?: number,
    ) => {
      if (!inputProjectionReadyRef.current) return;
      const currentBinding = mutationGate.captureSave()?.binding;
      const currentEditor = editorRef.current;
      const ai = useInlineAiStore.getState();
      const unsaved = isDirtyRef.current;
      const step = peerSaveStep({
        mine: splitLineage.current(),
        saved: context?.lineage,
        baseVersion: context?.baseVersion,
        ownVersion: currentBinding?.loadedVersion,
        unsaved,
      });
      const disposition = peerPersistedBindingDisposition({
        currentVersion: currentBinding?.loadedVersion,
        incomingVersion: binding.loadedVersion,
        dirty: step === "ignore",
        ownsInlineAiDiff:
          sceneDocumentKey !== null &&
          currentEditor !== null &&
          isInlineAiSaveBlocked({
            inlineAiStatus: ai.status,
            activeEditor: ai.activeEditor,
            editor: currentEditor,
          }),
      });
      // 本文を運ばない保存は本文を変えていない。保存前の版が自分の版なら、未保存でも
      // 版だけを引き継ぐ（本文、未保存の印、予約は変えない）。引き継がないと、以後の
      // 保存が拒まれ続ける。
      if (
        disposition === "ignore" &&
        bodylessFrom !== undefined &&
        currentBinding?.loadedVersion === bodylessFrom
      ) {
        mutationGate.advancePeerSave(binding);
      }
      if (disposition === "ignore") return;
      if (disposition === "defer" && currentEditor) {
        deferredInlineAiPeerWrite = {
          editor: currentEditor,
          projectionKey: inputProjectionKeyRef.current,
        };
        return;
      }
      // 項目と断片の版は、本文を受けないなら、相手が照合した版が自分の版の時だけ進める。
      // 違えば間に別の書込みがあり、版だけ進めると次の保存がそれを上書きする。
      if (
        !persistedContent &&
        (binding.kind === "codex" || binding.kind === "snippet") &&
        (comparedVersion === undefined ||
          currentBinding?.loadedVersion !== comparedVersion)
      ) {
        return;
      }
      // 本文の無い通知で版を進めるのは、保存した本文を持つ（advance）か当てる（adopt）
      // 時だけ。古い本文のまま版だけ進めると、次の保存が相手の保存済みの文を消す。
      // 付記の無い通知（読込み時の埋め戻し、改名など）は今までどおり版を進める。
      if (
        step === "clean" &&
        !persistedContent &&
        context &&
        splitLineage.current()
      ) {
        return;
      }
      const content =
        step === "advance"
          ? undefined
          : step === "adopt"
            ? context!.savedDoc.toJSON()
            : persistedContent;
      if (content && currentEditor && !currentEditor.isDestroyed) {
        try {
          const persistedDoc = currentEditor.schema.nodeFromJSON(content);
          if (currentEditor.state.doc.eq(persistedDoc)) {
            if (!mutationGate.advancePeerSave(binding)) return;
            recordReloadBody(mutationGate, currentEditor.state.doc);
            // 表示は保存された本文と同じ。
            clearStaleBodyMark(
              externalDocumentStateKey(documentKeyFromBinding(binding)),
              editorInstanceIdRef.current,
              "body",
            );
            if (context && splitLineage.adopt(context.lineage)) {
              resetPeerUndo(currentEditor);
            }
            adoptPeerForeshadows(currentEditor, context);
            return;
          }
        } catch {
          // setContent 側の既存の変換とエラー処理に任せる。
        }
        // 自分の autosave は editor を read-only にしないので、peer の保存の通知が
        // 日本語の変換中に届きうる。変換中の setContent は入力を乱すので、変換が
        // 終わった後（compositionend／blur）に同じ通知を処理し直す。版は進めない
        // （古い本文のまま版だけ進めて、後の保存が peer の編集を上書きするのを防ぐ）。
        if (isEditorComposing(currentEditor)) {
          deferredPeerPersistRef.current = {
            binding,
            persistedContent,
            context,
          };
          return;
        }
        const finishExternalUpdate = beginApplyingExternalUpdate();
        try {
          mutationGate.runProgrammatic(() => {
            runProgrammaticProjectionUpdate(() => {
              // 届くのは同じ文書を開いた別の editor の本文なので、記録を空にする。
              applyPeerDocument(currentEditor, content, {
                strict: binding.kind === "tree" || binding.kind === "codex",
                resetUndo: true,
                asSent: true,
              });
              clearStaleBodyMark(
                externalDocumentStateKey(documentKeyFromBinding(binding)),
                editorInstanceIdRef.current,
                "body",
              );
            });
          });
          // doc が peer の最新の本文で置き換わったので、古い pending で
          // baseVersion を巻き戻さない。
          sceneBodyBaselineRef.current = null;
          discardPendingForeshadowRefresh(currentEditor);
        } catch (error) {
          debugLog.error(
            "EditorPane",
            "peer persisted snapshot failed",
            errorDetail(error),
          );
          return;
        } finally {
          finishExternalUpdate();
        }
      }
      if (!mutationGate.advancePeerSave(binding)) return;
      // 保存済みの受け手に残った予約に書くものは無い。残すと、両方を直接保存した後の
      // linear などで、外れる時の flush が「古い下書き」の失敗になる。
      if (context && !unsaved) cancel();
      if (!currentEditor || currentEditor.isDestroyed) return;
      if (content) recordReloadBody(mutationGate, currentEditor.state.doc);
      else if (context) recordReloadBody(mutationGate, context.savedDoc);
      // 本文を当てた時だけ、回数表を当てた本文のものにする。
      if (content) splitLineage.adopt(context?.lineage);
      // 未保存の印と保存の予約は残す。保存中なら、その保存で「保存済み」にしない。
      if (step === "adopt" && unsaved) {
        setIsDirtyRef.current(true);
        schedule();
      }
      adoptPeerForeshadows(currentEditor, context);
    };
    registerPersistedBindingHandler(
      activeLoadedDocumentKey,
      editorInstanceId,
      persistedBindingHandler,
    );
    persistedBindingHandlerRef.current = persistedBindingHandler;
    return () => {
      unregisterReload();
      unsubscribeSceneBody?.();
      unsubscribeInlineAi?.();
      clearTimeout(reconcileTimer);
      if (persistedBindingHandlerRef.current === persistedBindingHandler) {
        persistedBindingHandlerRef.current = null;
      }
      deferredPeerPersistRef.current = null;
      const draft = recoveryProvider();
      const editor = readEditor();
      if (draft && editor) {
        const binding = captureRecoveryBinding();
        retainEditorRecoveryDraft(
          activeLoadedDocumentKey,
          editorInstanceId,
          draft,
          binding && {
            scope: recoveryScope,
            version: binding.loadedVersion,
            removedForeshadowMarks: removedForeshadowMarks(
              editor,
              editor.state.doc,
            ),
            ...(phaseBodyCopy.get(activeLoadedDocumentKey) === "chosen" && {
              phaseCopyChoice: "chosen",
            }),
            beats:
              activeLoadedDocumentKey.kind === "tree"
                ? retainedBeatsOf(
                    binding.id,
                    useUnplacedBeatsStore.getState().getBeats(binding.id),
                  )
                : undefined,
          },
        );
      }
      unregisterSaveHandler(activeLoadedDocumentKey, editorInstanceId, handler);
      unregisterRecoveryDraftProvider(
        activeLoadedDocumentKey,
        editorInstanceId,
        recoveryProvider,
      );
      unregisterPersistedBindingHandler(
        activeLoadedDocumentKey,
        editorInstanceId,
        persistedBindingHandler,
      );
    };
  }, [
    activeLoadedDocumentKey,
    beginApplyingExternalUpdate,
    editorInstanceIdRef,
    editorRef,
    inputProjectionKeyRef,
    inputProjectionReadyRef,
    isDirtyRef,
    loadedDocumentKeyRef,
    loadedTimelapseDescriptorRef,
    mutationGate,
    sceneBodyBaselineRef,
    runProgrammaticProjectionUpdate,
    saveFn,
    sceneDocumentKey,
    captureReservation,
    prepareSave,
    schedule,
    flush,
    runForeshadowRefresh,
    setIsDirtyRef,
    setReloadHold,
    splitLineage,
    cancel,
  ]);

  // Sync isDirty to the tab store for unsaved-changes detection
  useEffect(() => {
    if (!activeLoadedDocumentKey) return;
    const editorInstanceId = editorInstanceIdRef.current;
    useEditorSessionStore
      .getState()
      .setDocumentDirty(activeLoadedDocumentKey, isDirty, editorInstanceId);
    return () =>
      useEditorSessionStore
        .getState()
        .setDocumentDirty(activeLoadedDocumentKey, false, editorInstanceId);
  }, [activeLoadedDocumentKey, editorInstanceIdRef, isDirty]);

  // "Close without saving" is the one lifecycle path allowed to destroy a
  // dirty/conflicted EditorPane. Cancel its queued AutoSave synchronously
  // before the tab disappears; otherwise the hook cleanup sees a paused
  // pending edit and retains a detached instance that no UI can resume.
  useEffect(() => {
    if (!activeLoadedDocumentKey) return;
    const instanceId = editorInstanceIdRef.current;
    let discarded = false;
    // 外れる時点の未保存を見る。捨てた後に打った字は、下書きが列と一緒に持つ。
    const editedSince = () => isDirtyRef.current;
    const discard = () => {
      discarded = true;
      discardCountRef.current += 1;
      cancel();
      setIsDirtyRef.current(false);
      useEditorSessionStore
        .getState()
        .setDocumentDirty(activeLoadedDocumentKey, false, instanceId);
      useExternalWriteStore.getState().shiftConflict(activeLoadedDocumentKey);
    };
    registerDiscardHandler(
      activeLoadedDocumentKey,
      instanceId,
      discard,
      groupIndex,
    );
    return () => {
      unregisterDiscardHandler(activeLoadedDocumentKey, instanceId, discard);
      // 捨てた後も画面が開いたまま（切り替えの失敗）なら、列は画面の本文と組で持つ。外れる時に列の編集も捨てる。
      if (discarded && !editedSince())
        discardBeatEditsOnClose(activeLoadedDocumentKey, instanceId);
    };
  }, [
    activeLoadedDocumentKey,
    cancel,
    editorInstanceIdRef,
    groupIndex,
    isDirtyRef,
    setIsDirtyRef,
  ]);

  const keepDraftOnlyRef = useRef<{ needsBodyChoice: boolean } | null>(null);
  const handleKeepExternalEdit = useCallback<KeepEdit>(
    async (scene) => {
      const workspace = getCurrentWorkspaceIdentity();
      const detailKeep = keepDraftOnlyRef.current;
      keepDraftOnlyRef.current = null;
      if (pendingPhaseCopy(loadedDocumentKeyRef.current)) return;
      const snapshot = mutationGate.captureSave();
      if (!snapshot) {
        throw new Error("The editor document is not loaded");
      }
      const key = documentKeyFromBinding(snapshot.binding);
      if (
        scene &&
        (snapshot.binding.kind !== "tree" ||
          snapshot.binding.nodeType !== "scene" ||
          snapshot.binding.storage !== "database" ||
          externalDocumentStateKey(
            scene.conflict.documentKey ?? scene.conflict.sceneId,
          ) !== externalDocumentStateKey(key))
      )
        return false;
      cancelRequestedReload(key);
      if (snapshot.binding.kind === "tree")
        revokeBeatDiscard(snapshot.binding.id);
      const held = holdConflict(key);

      let persistedBinding = snapshot.binding;
      // 項目・段階・断片・出来事は、版と本文を同じ 1 回の読みから取る（一覧は絞り込みで入れ替わる）。
      let storedRow: { content: string | null } | undefined;
      if (
        snapshot.binding.kind === "codex" &&
        snapshot.binding.phaseId === null
      ) {
        const row = await getCodexEntry(
          getCurrentProjectId(),
          snapshot.binding.id,
        );
        if (!row) {
          throw new Error(
            `Codex document '${snapshot.binding.id}' no longer exists`,
          );
        }
        persistedBinding = { ...snapshot.binding, loadedVersion: row.version };
        storedRow = row;
      } else if (snapshot.binding.kind === "codex") {
        const binding = snapshot.binding;
        // 取り消しの記録は店の行から作るので、店を読み直してからその行を使う。
        await usePhaseStore.getState().loadPhasesForEntry(binding.id);
        const row = usePhaseStore
          .getState()
          .phasesByEntry[
            binding.id
          ]?.find((phase) => phase.id === binding.phaseId);
        if (!row) {
          throw new Error(`Codex document '${binding.id}' no longer exists`);
        }
        if (detailKeep && isDirtyRef.current) {
          // 段階の本文は読み込み時の内容と照合できないので、中央で選んでもらう。
          useExternalWriteStore.getState().pushConflict({
            documentKey: documentKeyFromBinding(binding),
            sceneId: binding.id,
            domain: "codex",
            opType: "codex.update",
            entityId: binding.id,
          });
          detailKeep.needsBodyChoice = true;
          return;
        }
        persistedBinding = { ...binding, loadedVersion: row.version ?? 0 };
        storedRow = { content: row.contentOverride };
      } else if (snapshot.binding.kind === "snippet") {
        // 詳細欄の帯の選択もここへ届く。
        const row = await getSnippet(
          getCurrentProjectId(),
          snapshot.binding.id,
        );
        if (!row) {
          throw new Error(`Snippet '${snapshot.binding.id}' no longer exists`);
        }
        persistedBinding = { ...snapshot.binding, loadedVersion: row.version };
        storedRow = row;
      } else if (snapshot.binding.kind === "chronicle-event") {
        const row = await getEvent(getCurrentProjectId(), snapshot.binding.id);
        if (!row) {
          throw new Error(`Event '${snapshot.binding.id}' no longer exists`);
        }
        persistedBinding = { ...snapshot.binding, loadedVersion: row.version };
        storedRow = { content: row.detail };
      } else if (snapshot.binding.kind === "tree") {
        const version = await getSceneVersion(snapshot.binding.id);
        persistedBinding = { ...snapshot.binding, loadedVersion: version };
      }
      await held.confirmRead();
      if (
        scene &&
        (scene.signal.aborted ||
          !isSameWorkspaceIdentity(workspace) ||
          !mutationGate.mayClearDirty(snapshot))
      )
        return false;

      if (
        editorRef.current &&
        useInlineAiStore.getState().activeEditor === editorRef.current &&
        guardInlineAiPending()
      ) {
        throw new AlreadyNotifiedSaveError(INLINE_AI_SAVE_BLOCKED_MESSAGE);
      }
      // 打った後、読込みか保存の時と同じ本文に戻した場面は、打っていないに数え、外の本文を読み直す。
      // 未配置ビートは同じ保存に乗るので、基点と同じ時に限る。
      const sceneId = snapshot.binding.id;
      // 読み直しは同じ場面の全画面に効くので、ほかの画面が未保存なら打って戻しに数えない。
      const isPeerDirty = () =>
        [
          ...(useEditorSessionStore.getState().dirtyEditorInstances[
            encodeDocumentKey(documentKeyFromBinding(snapshot.binding))
          ] ?? []),
        ].some((id) => id !== editorInstanceIdRef.current);
      const isTypedBackScene = () => {
        const binding = mutationGate.captureSave()?.binding;
        const editor = editorRef.current;
        const shownDoc = sceneBodyBaselineRef.current?.shownDoc;
        return (
          !detailKeep &&
          isDirtyRef.current &&
          binding?.kind === "tree" &&
          binding.storage === "database" &&
          binding.nodeType === "scene" &&
          binding.id === sceneId &&
          !!editor &&
          !!shownDoc &&
          !isEditorComposing(editor) &&
          editor.state.doc.eq(shownDoc) &&
          beatDocOfList(useUnplacedBeatsStore.getState().getBeats(sceneId)) ===
            getUnplacedBeatBasis(sceneId)?.doc &&
          !isPeerDirty()
        );
      };
      if (isTypedBackScene()) {
        await keepSceneTextAsRevision(
          sceneId,
          JSON.stringify(editorRef.current!.getJSON()),
        );
        // 版を書く間に打った分があれば読み直さない。帯は読込みの成功が外すので残す。
        held.assertCurrent();
        if (isTypedBackScene() && !scene?.signal.aborted) {
          const external = useExternalWriteStore.getState();
          const nonce = (external.reloadNonce[encodeDocumentKey(key)] ?? 0) + 1;
          if (!captureReload(key, undefined)?.(nonce)) return false;
          cancel();
          external.bumpReloadNonce(key);
        }
        return false;
      }
      if (scene) {
        const { conflict, signal, review } = scene;
        const editor = editorRef.current;
        if (!editor) return false;
        const stored = await readSceneForKeep(
          sceneId,
          getCurrentProjectId(),
          persistedBinding.loadedVersion,
        );
        held.assertCurrent();
        const current = () =>
          !signal.aborted &&
          !editor.isDestroyed &&
          editorRef.current === editor &&
          mutationGate.mayClearDirty(snapshot) &&
          isSameWorkspaceIdentity(workspace) &&
          useExternalWriteStore.getState().conflicts.includes(conflict);
        if (!current()) return false;
        const before = editor.state.doc;
        const beats = useUnplacedBeatsStore.getState().sceneBeats[sceneId];
        // 別の版から戻した下書きには、開き直した時の DB の本文を基点として使えない。
        const baseline = sceneBodyBaselineRef.current;
        const { linked, savedDoc, needsChoice } = sceneMerge(
          editor,
          sceneId,
          baseline?.version === snapshot.binding.loadedVersion
            ? baseline
            : null,
          stored,
        );
        // 打鍵なしの画面も、確認中は終了時の flush を止め、外れたら退避する。
        const reserve =
          needsChoice && !isDirtyRef.current && status() === "clean";
        if (reserve && !schedule("keep")) return false;
        reviewing.current = externalDocumentStateKey(key);
        let choices;
        try {
          choices = needsChoice ? await review(linked) : {};
          if (!choices) return false;
          await held.confirmRead();
        } finally {
          reviewing.current = null;
          if (reserve && current() && !isDirtyRef.current) cancel();
        }
        if (
          !current() ||
          editor.state.doc !== before ||
          beats !== useUnplacedBeatsStore.getState().sceneBeats[sceneId]
        )
          return false;
        if (isUnplacedBeatInputPending(sceneId)) {
          toast.error(i18next.t("externalWrite.unplacedBeatSaveBlocked"));
          return false;
        }
        if (guardInlineAiPending()) return false;
        for (const unit of linked.units)
          choices[unit.id] ??=
            unit.kind === "savedOnly" ? "useSaved" : "useMine";
        const merged = assembleMerge(linked, choices, () =>
          crypto.randomUUID(),
        );
        const doc = editor.schema.nodeFromJSON({
          type: "doc",
          content: merged.body.length ? merged.body : [{ type: "paragraph" }],
        });
        doc.check();
        if (
          stored.version < snapshot.binding.loadedVersion ||
          (!doc.eq(before) && isEditorComposing(editor))
        )
          return false;
        if (!schedule("keep")) return false;
        runForeshadowRefresh(() => {
          if (doc.eq(before)) resetPeerUndo(editor);
          else {
            applyPeerDocument(editor, doc.toJSON(), {
              strict: true,
              resetUndo: true,
              asSent: true,
            });
            discardPendingForeshadowRefresh(editor);
          }
        });
        if (savedDoc !== null) {
          followLoadedBeats(sceneId, merged.beats, false);
          useUnplacedBeatsStore
            .getState()
            .setBeats(sceneId, merged.beats, "load");
          recordUnplacedBeatBasis(sceneId, stored.version, savedDoc);
        }
        sceneBodyBaselineRef.current = stored;
        keepSave.current = {
          binding: persistedBinding,
          baseline: stored,
          conflict,
        };
      }
      if (!mutationGate.advancePeerSave(persistedBinding)) {
        throw new Error(
          "The editor document changed while resolving the conflict",
        );
      }
      if (storedRow) {
        const stateKey = externalDocumentStateKey(
          documentKeyFromBinding(persistedBinding),
        );
        const instance = editorInstanceIdRef.current;
        const shown = editorRef.current;
        // 読んだ後に打った分も「打っている」と数える。
        if (
          !isDirtyRef.current &&
          shown &&
          !showsStoredBody(shown, storedRow.content, persistedBinding.kind)
        ) {
          markStaleBody(stateKey, instance, "body");
          return;
        }
        clearStaleBodyMark(stateKey, instance, "body");
      }
      // 画面の文を残すと決めた場面は、次の帯の「保持」でも読み直さない。保存の途中の
      // 比較が同じ土台を指すので、土台は差し替えずに外す。
      if (sceneBodyBaselineRef.current) {
        sceneBodyBaselineRef.current.shownDoc = undefined;
      }
      // 残した本文は外部の版に含まれないので、自分の変更として数える。
      splitLineage.edited();
      // 予約だけにすると、帯を外すまでの間に提案の差分が出て予約が取り消される。
      if (persistedBinding.kind === "tree") {
        forgetReloadBody(mutationGate);
        setIsDirtyRef.current(true);
        useEditorSessionStore
          .getState()
          .setDocumentDirty(
            documentKeyFromBinding(persistedBinding),
            true,
            editorInstanceIdRef.current,
          );
      }
      if (!scene) schedule("keep");
    },
    [
      runForeshadowRefresh,
      status,
      cancel,
      editorInstanceIdRef,
      editorRef,
      isDirtyRef,
      loadedDocumentKeyRef,
      mutationGate,
      sceneBodyBaselineRef,
      schedule,
      setIsDirtyRef,
      splitLineage,
    ],
  );

  // Codex パネルの中央（standalone）と Codex・断片・年表のタブは、詳細欄の帯の選択も受ける。
  useEffect(() => {
    if (!activeLoadedDocumentKey) return;
    if (
      phaseIdOverride === undefined &&
      activeLoadedDocumentKey.kind !== "codex" &&
      activeLoadedDocumentKey.kind !== "snippet" &&
      activeLoadedDocumentKey.kind !== "chronicle-event"
    ) {
      return;
    }
    return registerStandaloneKeepMine(
      activeLoadedDocumentKey,
      async (draftOnly) => {
        const detailKeep = draftOnly ? { needsBodyChoice: false } : null;
        keepDraftOnlyRef.current = detailKeep;
        await handleKeepExternalEdit();
        return detailKeep?.needsBodyChoice;
      },
      phaseIdOverride !== undefined,
      () => isDirtyRef.current,
    );
  }, [
    activeLoadedDocumentKey,
    handleKeepExternalEdit,
    isDirtyRef,
    phaseIdOverride,
  ]);

  // 予約を取り消すのは、押した後の打鍵を照合して本文を入れ替える時だけ。
  const handleReloadExternalEdit = useCallback(() => {
    const key = loadedDocumentKeyRef.current;
    if (key?.kind === "tree") allowBeatDiscard(key.id);
    return pause();
  }, [loadedDocumentKeyRef, pause]);

  return {
    prepareSave,
    schedule,
    cancel,
    pause,
    resume,
    flush,
    runForeshadowRefresh,
    deferredPeerPersistRef,
    persistedBindingHandlerRef,
    handleKeepExternalEdit,
    handleReloadExternalEdit,
    persistStagedProse,
    reloadStagedProse,
    stagedProseReloadRef,
  };
}

// 中央の場面の読込みの印と、再読の保留。読込みが終わる時は保留も解く。
export function useSceneLoading() {
  const [loading, setRawLoading] = useState(true);
  const [reloadHold, setReloadHold] = useState(false);
  const setLoading = useCallback((next: boolean) => {
    setRawLoading(next);
    if (!next) setReloadHold(false);
  }, []);
  return { loading, setLoading, reloadHold, setReloadHold };
}
