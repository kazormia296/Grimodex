import i18next from "i18next";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import { getSnippet } from "@/features/snippets/api";
import { SnippetDispatchCancelled } from "@/features/snippets/occ";
import { getCodexEntry } from "@/features/codex/api";
import { centralSaveConflict } from "./document/centralSaveConflict";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { getEvent } from "@/features/chronicle/api";
import { getSceneVersion } from "@/features/tree/api";
import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
} from "react";
import type { useEditor } from "@tiptap/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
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
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import {
  useAutoSave,
  MAX_DRAIN_RUNS,
  resolveRetiringEditorSave,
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
  announcePersistedBinding,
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
} from "@/features/editor/editorSaveRegistry";
import { applyPeerDocument, resetPeerUndo } from "./document/applyPeerDocument";
import {
  registerStandaloneKeepMine,
  type SnippetKeepPass,
} from "./standaloneKeepMine";
import { peerSaveStep } from "./document/splitLineage";
import { debugLog, errorDetail, rootCause } from "@/lib/debugLog";
import {
  createDocumentSaveSession,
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
} from "@/features/editor/document/editorSaveResult";
import type { RefObject } from "react";
import type { EditorInstanceId } from "./document/documentKey";
import type { LoadedEditorBinding } from "./document/types";
import type { SplitLineage } from "./document/splitLineage";
import type { EditorDocumentSession } from "./document/useEditorDocumentSession";
import { isHandedOffFrom } from "./sceneBodySaveRetry";
import { subscribeSceneBodyHandoff } from "./useEditorPaneSceneVersionHandoff";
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

interface EditorPaneSaveOptions {
  documentSession: Pick<
    EditorDocumentSession,
    | "mutationGate"
    | "sceneBodyBaselineRef"
    | "savedSnippetDoc"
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
    savedSnippetDoc,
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
  const coreSave = useCallback(
    async (
      snapshot: SaveSnapshot,
      doc: ProseMirrorNode,
      context: DocumentSaveContext = {},
      stagedProse?: StagedProseSave,
      snippetKeep?: SnippetKeepPass,
    ) => {
      markStart("editor.coreSave");
      try {
        return await saveEditorDocument(
          snippetKeep && snapshot.binding.kind === "snippet"
            ? { ...snapshot.binding, loadedVersion: snippetKeep.version }
            : snapshot.binding,
          doc,
          defaultEditorDocumentServices,
          {
            sceneBodyBaseline: sceneBodyBaselineRef.current ?? undefined,
            ...(stagedProse && { stagedProse }),
            ...(snippetKeep && {
              snippetDispatch: {
                allowDispatch: () =>
                  snippetKeep.allow() &&
                  mutationGate.captureSave()?.binding === snapshot.binding,
                matchesSnapshot: () => mutationGate.mayClearDirty(snapshot),
              },
            }),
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
    [loadedTimelapseDescriptorRef, mutationGate, sceneBodyBaselineRef],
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
      snippetKeep?: SnippetKeepPass,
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
      const snapshot = staged?.snapshot ?? mutationGate.captureSave();
      const doc = staged?.doc ?? editorRef.current?.state.doc;
      if (!snapshot || !doc) {
        // coreSave 側でも skip するが、ここで弾かないと後続の auto-revision が
        // 未ロードの空 doc を getJSON してリビジョン履歴に書き込んでしまう
        // (実機ログで確認: save skipped 直後に空 doc の revision insert)。
        // dirty 解除も「保存していないのに消す」ことになるので丸ごと skip する。
        debugLog.warn("EditorPane", "saveFn skipped: document is not loaded");
        return { persisted: false, committed: false };
      }
      if (
        snippetKeep &&
        (snapshot.binding.kind !== "snippet" || !snippetKeep.allow())
      ) {
        throw new AlreadyNotifiedSaveError("Snippet choice expired");
      }
      const heldKey = documentKeyFromBinding(snapshot.binding);
      const codexBody = heldKey.kind === "codex" && heldKey.phaseId === null;
      const snippetOrEvent =
        heldKey.kind === "snippet" || heldKey.kind === "chronicle-event";
      const heldStateKey = externalDocumentStateKey(heldKey);
      if (
        !snippetKeep &&
        snapshot.binding.restoredFrom &&
        hasExternalEditConflictForStateKey(heldStateKey)
      ) {
        throw new AlreadyNotifiedSaveError(
          "Restored draft is waiting for conflict resolution",
        );
      }
      if (
        !snippetKeep &&
        (codexBody || snippetOrEvent) &&
        hasExternalEditConflictForStateKey(heldStateKey)
      ) {
        throw new AlreadyNotifiedSaveError("editor has an unresolved conflict");
      }
      if (
        !staged &&
        !snippetKeep &&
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
      let result: Awaited<ReturnType<typeof coreSave>>;
      try {
        result = await coreSave(
          snapshot,
          doc,
          context,
          staged?.payload,
          snippetKeep,
        );
        splitLineage.noteSaveResult(true);
      } catch (error) {
        if (
          snippetKeep &&
          error instanceof AlreadyNotifiedSaveError &&
          error.cause instanceof SnippetDispatchCancelled &&
          snippetKeep.allow() &&
          mutationGate.captureSave()?.binding === snapshot.binding
        ) {
          // 同じ押下・同じ binding で取り消すのは、未送信の本文が打ち直された時だけ。
          return { persisted: false, committed: false };
        }
        splitLineage.noteSaveResult(false);
        const conflict = centralSaveConflict(snapshot.binding, error);
        if (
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
          snippetKeep?.allow() !== false &&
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
      const comparedVersion =
        snippetKeep?.version ?? snapshot.binding.loadedVersion;
      if (
        result.binding.kind === "snippet" &&
        mutationGate.captureSave()?.binding === snapshot.binding
      ) {
        savedSnippetDoc.current = doc;
      }
      if (snippetKeep && result.binding.kind === "snippet") {
        snippetKeep.version = result.binding.loadedVersion;
        if (!snippetKeep.allow()) {
          // 実際に書けた分だけを元の中央に記録し、別の欄には通知しない。
          const committed = mutationGate.commitSave(snapshot, result.binding);
          if (committed) {
            setIsDirtyRef.current(false);
            useEditorSessionStore
              .getState()
              .setDocumentDirty(heldKey, false, editorInstanceIdRef.current);
          }
          return { persisted: true, committed };
        }
        clearStaleBodyMark(heldStateKey, editorInstanceIdRef.current, "body");
      }
      let projected = !staged;
      if (staged) {
        const finish = beginApplyingExternalUpdate();
        try {
          if (mutationGate.mayClearDirty(snapshot)) {
            runProgrammaticProjectionUpdate(() => {
              projected = staged.project();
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
      if (staged && !staged.isCurrentScope()) {
        return { persisted: true, committed: false };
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
            sceneBodyBaselineRef.current = result.sceneBodyBaseline;
          }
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
            comparedVersion,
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
      return { persisted: true, committed };
    },
    [
      coreSave,
      beginApplyingExternalUpdate,
      runProgrammaticProjectionUpdate,
      editorInstanceIdRef,
      isDirtyRef,
      editorRef,
      mutationGate,
      sceneBodyBaselineRef,
      savedSnippetDoc,
      runForeshadowRefresh,
      setIsDirtyRef,
      setIsSaving,
      splitLineage,
    ],
  );
  const saveFn = useCallback(
    async (context?: AutoSaveSaveOptions) => {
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
        : (saveContext?: DocumentSaveContext) =>
            saveLatestFn(saveContext, discardCountAtIssue);
      if (!saveKey) {
        const result = await saveLatest(context);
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

  const { schedule, cancel, pause, resume, flush } = useAutoSave(
    saveFn,
    autoSaveDelay,
    {
      onActivate: documentSaveSession.activate,
      onRetire: () => documentSaveSession.retire(loadedDocumentKeyRef.current),
      documentKey: () => loadedDocumentKeyRef.current,
      detachedOwner: () => editorInstanceIdRef.current,
    },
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
  const reloadStagedProse = useCallback((reload: PreparedStagedProseReload) => {
    const key = documentKeyFromBinding(reload.loaded.binding);
    const external = useExternalWriteStore.getState();
    const nonce =
      (external.reloadNonce[externalDocumentStateKey(key)] ?? 0) + 1;
    stagedProseReloadRef.current = { ...reload, nonce };
    external.bumpReloadNonce(key);
  }, []);

  // Register this pane's save function so external callers (tab context menu,
  // agent writes, rename cascade, …) can flush it. dirty ゲート付き:
  // clean な editor への外部 flush は no-op (詳細は dirtyGatedSaveHandler)。
  useEffect(() => {
    if (!activeLoadedDocumentKey) return;
    const editorInstanceId = editorInstanceIdRef.current;
    const saveIfDirty = dirtyGatedSaveHandler(() => isDirtyRef.current, saveFn);
    const saveStateKey = externalDocumentStateKey(activeLoadedDocumentKey);
    const handler = async (canSave?: () => boolean) => {
      if (!canSave) return saveIfDirty();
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
      const editor = editorRef.current;
      if (!isDirtyRef.current || !editor || editor.isDestroyed) return null;
      return {
        plainText: editor.getText(),
        prosemirror: editor.getJSON(),
      };
    };
    registerRecoveryDraftProvider(
      activeLoadedDocumentKey,
      editorInstanceId,
      recoveryProvider,
    );
    const restoredFrom = mutationGate.captureSave()?.binding.restoredFrom;
    if (
      restoredFrom &&
      isDirtyRef.current &&
      schedule() &&
      clearRetainedEditorRecoveryDraft(activeLoadedDocumentKey, restoredFrom)
    ) {
      resolveRetiringEditorSave(activeLoadedDocumentKey, restoredFrom);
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
            const external = useExternalWriteStore.getState();
            // Reload is shared by both panes, so protect drafts in either pane.
            if (
              isDirtyRef.current ||
              useEditorSessionStore.getState().isDocumentDirty(sceneDocumentKey)
            ) {
              external.pushConflict({
                documentKey: sceneDocumentKey,
                sceneId: sceneDocumentKey.id,
                domain: "editor",
                opType: "doc.step",
                entityId: sceneDocumentKey.id,
              });
            } else {
              external.bumpReloadNonce(sceneDocumentKey);
            }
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
            if (binding.kind === "snippet")
              savedSnippetDoc.current = persistedDoc;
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
      // 本文を当てた時だけ、回数表を当てた本文のものにする。
      if (content) {
        splitLineage.adopt(context?.lineage);
        if (binding.kind === "snippet")
          savedSnippetDoc.current = currentEditor.state.doc;
      }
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
      unsubscribeSceneBody?.();
      unsubscribeInlineAi?.();
      clearTimeout(reconcileTimer);
      if (persistedBindingHandlerRef.current === persistedBindingHandler) {
        persistedBindingHandlerRef.current = null;
      }
      deferredPeerPersistRef.current = null;
      const draft = recoveryProvider();
      if (draft) {
        const pendingDiff =
          useInlineAiStore.getState().activeEditor === editorRef.current;
        const binding =
          !pendingDiff &&
          loadedDocumentKeyRef.current === activeLoadedDocumentKey
            ? mutationGate.captureSave()?.binding
            : undefined;
        retainEditorRecoveryDraft(
          activeLoadedDocumentKey,
          editorInstanceId,
          draft,
          binding && { scope: recoveryScope, version: binding.loadedVersion },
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
    savedSnippetDoc,
    runProgrammaticProjectionUpdate,
    saveFn,
    sceneDocumentKey,
    flush,
    schedule,
    runForeshadowRefresh,
    setIsDirtyRef,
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
    const discard = () => {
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
    return () =>
      unregisterDiscardHandler(activeLoadedDocumentKey, instanceId, discard);
  }, [
    activeLoadedDocumentKey,
    cancel,
    editorInstanceIdRef,
    groupIndex,
    setIsDirtyRef,
  ]);

  const keepDraftOnlyRef = useRef<{ needsBodyChoice: boolean } | null>(null);
  const handleKeepExternalEdit = useCallback(async () => {
    const detailKeep = keepDraftOnlyRef.current;
    keepDraftOnlyRef.current = null;
    const snapshot = mutationGate.captureSave();
    if (!snapshot) {
      throw new Error("The editor document is not loaded");
    }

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
      const row = await getSnippet(getCurrentProjectId(), snapshot.binding.id);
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
        !showsStoredBody(shown, storedRow.content)
      ) {
        markStaleBody(stateKey, instance, "body");
        return;
      }
      clearStaleBodyMark(stateKey, instance, "body");
    }
    // 残した本文は外部の版に含まれないので、自分の変更として数える。
    splitLineage.edited();
    // 予約だけにすると、帯を外すまでの間に提案の差分が出て予約が取り消される。
    if (persistedBinding.kind === "tree") {
      setIsDirtyRef.current(true);
      useEditorSessionStore
        .getState()
        .setDocumentDirty(
          documentKeyFromBinding(persistedBinding),
          true,
          editorInstanceIdRef.current,
        );
    }
    schedule();
  }, [
    editorInstanceIdRef,
    editorRef,
    isDirtyRef,
    mutationGate,
    schedule,
    setIsDirtyRef,
    splitLineage,
  ]);

  // 詳細からの押下だけが持つ保存。通常の schedule には照合した版を渡さない。
  const hasSnippetDraft = useCallback(() => {
    const doc = editorRef.current?.state.doc;
    return isDirtyRef.current && !!doc && !savedSnippetDoc.current?.eq(doc);
  }, [editorRef, isDirtyRef, savedSnippetDoc]);
  const saveSnippetChoice = useRef<
    (pass: SnippetKeepPass, basedOn: (raw: string) => boolean) => Promise<void>
  >(async () => {});
  saveSnippetChoice.current = async (pass, basedOn) => {
    const key = activeLoadedDocumentKey;
    if (!pass.allow()) return;
    if (key?.kind !== "snippet")
      throw new Error(i18next.t("snippets.store.editConflict"));
    let wrote = false;
    for (let i = 0; i < MAX_DRAIN_RUNS; i++) {
      const saved = await runCoordinatedDocumentSave(
        key,
        async () => {
          if (!pass.allow()) return false;
          const binding = mutationGate.captureSave()?.binding;
          if (binding?.kind !== "snippet" || binding.id !== key.id)
            throw new AlreadyNotifiedSaveError("Snippet editor closed");
          if (!wrote || !hasSnippetDraft()) {
            const row = await getSnippet(getCurrentProjectId(), key.id);
            if (!pass.allow()) return false;
            if (
              !row ||
              row.version !== pass.version ||
              mutationGate.captureSave()?.binding !== binding
            ) {
              throw new Error(i18next.t("snippets.store.editConflict"));
            }
            if (!hasSnippetDraft()) {
              const shown = editorRef.current;
              if (!shown || shown.isDestroyed)
                throw new AlreadyNotifiedSaveError("Snippet editor closed");
              const stateKey = externalDocumentStateKey(key);
              if (!showsStoredBody(shown, row.content))
                markStaleBody(stateKey, editorInstanceIdRef.current, "body");
              else
                clearStaleBodyMark(
                  stateKey,
                  editorInstanceIdRef.current,
                  "body",
                );
              mutationGate.advancePeerSave({
                ...binding,
                loadedVersion: row.version,
              });
              if (isDirtyRef.current) {
                cancel();
                setIsDirtyRef.current(false);
                splitLineage.markSaved();
                useEditorSessionStore
                  .getState()
                  .setDocumentDirty(key, false, editorInstanceIdRef.current);
                clearRetainedEditorRecoveryDraft(
                  key,
                  editorInstanceIdRef.current,
                );
              }
              return false;
            }
            if (!wrote && !basedOn(row.content))
              throw new Error(i18next.t("snippets.store.editConflict"));
          }
          const result = await saveLatestFn(
            {},
            discardCountRef.current,
            undefined,
            pass,
          );
          if (!result.persisted) return false;
          if (result.committed && !isDirtyRef.current) {
            cancel();
            clearRetainedEditorRecoveryDraft(key, editorInstanceIdRef.current);
          }
          return true;
        },
        { session: documentSaveSession, didPersist: (saved) => saved },
      );
      wrote ||= saved;
      if (!pass.allow() || !isDirtyRef.current) return;
    }
    throw new Error("AutoSave queue did not reach quiescence");
  };

  // Codex パネルの中央（standalone）と Codex・断片・年表のタブは、詳細欄の帯の選択も受ける。
  useLayoutEffect(() => {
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
      activeLoadedDocumentKey.kind === "snippet"
        ? hasSnippetDraft
        : () => isDirtyRef.current,
      activeLoadedDocumentKey.kind === "snippet"
        ? () => {
            let acceptedBody = hasSnippetDraft();
            const editor = editorRef.current;
            const shown = editor?.state.doc;
            return async (pass) => {
              const before = pass.version;
              await saveSnippetChoice.current(
                pass,
                (raw) =>
                  acceptedBody ||
                  (!!editor && !!shown && showsStoredBody(editor, raw, shown)),
              );
              // 間に詳細の題を挟んでも、同じ押下で書けた本文は押下時の旧本文と比べない。
              if (pass.version !== before) acceptedBody = true;
            };
          }
        : undefined,
    );
  }, [
    activeLoadedDocumentKey,
    handleKeepExternalEdit,
    hasSnippetDraft,
    editorRef,
    isDirtyRef,
    phaseIdOverride,
  ]);

  const handleReloadExternalEdit = useCallback(() => {
    cancel();
  }, [cancel]);

  return {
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
