import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
  memo,
  lazy,
  Suspense,
  type ReactNode,
} from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import type { Editor, JSONContent } from "@tiptap/core";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { blankIfEmptyDoc } from "@/features/editor/document/blankIfEmptyDoc";
import {
  previousSceneSave,
  workspaceSwitchSettled,
} from "@/features/editor/document/previousSceneSave";
import { getEditorExtensions } from "@/features/editor/extensions";
import { createEditorProjectionGuardExtension } from "@/features/editor/editorProjectionGuard";
import { resetEditorHistory } from "@/features/editor/editorDocumentLoad";
import {
  getFileBackedEditorExtensions,
  sanitizePastedMarkdown,
} from "@/features/external-mount/fileBackedEditorExtensions";
import { isFileBackedNode } from "@/features/external-mount/externalRootStore";
import {
  handleExternalPaste,
  notePlainPasteKeyDown,
} from "@/features/editor/markdownPaste";
import { useTreeStore } from "@/features/tree/treeStore";
import { fillPlacedBeatPreview } from "@/features/editor/placedBeatPreviewBackfill";
import { getSceneVersion, loadSceneFull } from "@/features/tree/api";
import { persistSceneBody } from "@/features/editor/persistSceneBody";
import {
  handOffBaseline,
  isHandedOffFrom,
  type SceneBodyBaseline,
} from "./sceneBodySaveRetry";
import {
  carryRemovedForeshadowMarks,
  forgetRemovedForeshadowMarks,
  recordShownForeshadowMarks,
  removedForeshadowMarks,
} from "./document/shownForeshadowMarks";
import {
  applyPendingForeshadowRefresh,
  applyPendingForeshadowRefreshForFlush,
  deferForeshadowRefresh,
  discardPendingForeshadowRefresh,
  hasPendingForeshadowRefresh,
  installCompositionIdleListener,
  isEditorComposing,
} from "@/features/editor/pendingForeshadowRefresh";
import { useEditorViewReady } from "@/features/editor/useEditorViewReady";
import {
  registerDiscardHandler,
  registerRecoveryDraftProvider,
  registerSaveHandler,
  draftScope,
  retainedDraftFor,
  type RetainedDraft,
  retainEditorRecoveryDraft,
  clearRetainedEditorRecoveryDraft,
  unregisterDiscardHandler,
  unregisterRecoveryDraftProvider,
  unregisterSaveHandler,
  dirtyGatedSaveHandler,
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
  announcePersistedBinding,
  type PersistedPeerContext,
} from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { subscribeLiveContentRafCoalesced } from "@/features/editor/sceneContentStore";
import { onSceneVersionHandoff } from "@/features/editor/sceneVersionHandoff";
import { subscribeSceneBodyHandoff } from "./useEditorPaneSceneVersionHandoff";
import {
  externalDocumentStateKey,
  useExternalReloadNonce,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import { holdConflict } from "@/features/concurrency/keepConflictHold";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { ExternalEditConflictBanner } from "@/features/editor/ExternalEditConflictBanner";
import {
  allowBeatDiscard,
  revokeBeatDiscard,
  useUnplacedBeatsStore,
  type UnplacedBeat,
} from "@/features/editor/beat/unplacedBeatsStore";
import { isGridBeatMutationRunning } from "@/features/editor/beat/gridBeatMutationQueue";
import { discardBeatEditsOnClose } from "@/features/editor/beat/discardBeatEdits";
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
import {
  beatsForBodySave,
  getUnplacedBeatBasis,
  getUnreadableBeatBasis,
  retainedBeatsOf,
} from "./beat/unplacedBeatBasis";
import {
  hasRetiringSave,
  resolveRetiringEditorSave,
  useAutoSave,
  type AutoSave,
  type AutoSaveSaveOptions,
} from "@/hooks/useAutoSave";
import { hasExternalEditConflictForStateKey } from "@/lib/externalEditConflictRegistry";
import { useCodexHighlight } from "@/features/editor/useCodexHighlight";
import { useCursorOverlay } from "@/features/editor/useCursorOverlay";
import { useImeDiagnostics } from "@/features/editor/useImeDiagnostics";
import { useAttribution } from "@/features/attribution/useAttribution";
import { useCharacterFade } from "@/features/editor/useCharacterFade";
import { useTateChuYoko } from "@/features/editor/useTateChuYoko";
import { useShowInvisibles } from "@/features/editor/useShowInvisibles";
import { useCodexCompletion } from "@/features/editor/codexCompletion/useCodexCompletion";
import { useAutoRuby } from "@/features/editor/autoRuby/useAutoRuby";
import { handleZenEscapeKeyDown } from "@/features/editor/zenEscape";
import { loadAuthorshipSpans } from "@/features/attribution/api";
import { prepareAuthorshipFallback } from "./anchorLoads";
import { useEditorSettings } from "@/features/settings/hooks/useEditorSettings";
import {
  useCurrentProject,
  useCurrentProjectId,
} from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { buildEditorContentStyle } from "@/features/editor/editorLayout";
import { useAttributionStore } from "@/features/attribution/attributionStore";
import { getDocText } from "@/features/editor/RubyNode";
import {
  countSceneBodyCharsForDisplay,
  getSceneBodyTextForDisplay,
} from "@/features/editor/charCountForBody";
import {
  countUnitLabelKey,
  countWords,
  primaryCountUnit,
} from "@/features/editor/charCountStats";
import { shouldAutoDraftTransition } from "@/features/editor/autoStatusTransition";
import { debugLog, errorDetail, rootCause } from "@/lib/debugLog";
import { summarizeTransactionSteps } from "@/features/editor/transactionLogSummary";
import { EditorContentSkeleton } from "@/features/editor/EditorContentSkeleton";
import i18next from "@/lib/i18n";
import { useTranslation } from "react-i18next";
import type { SceneStatus, TreeNodeData } from "@/features/tree/treeStore";
import { useLinearEditorStore } from "./linearEditorStore";
import { useLinearInlineAi } from "./useLinearInlineAi";
import {
  hasNoInlineAiPreview,
  useInlineAiStore,
} from "@/features/editor/inlineAi/inlineAiStore";
import { InlineAIToolbar } from "@/features/editor/inlineAi/InlineAIToolbar";
import { useLicenseEditableSync } from "@/features/license/useLicenseEditableSync";
import {
  isInlineAiSaveBlocked,
  shouldHandleEditorUpdate,
} from "@/features/editor/editorEventPolicy";
import { guardInlineAiPending } from "@/features/editor/inlineAi/pendingGuard";
import {
  AlreadyNotifiedSaveError,
  SaveDeferredError,
  INLINE_AI_SAVE_BLOCKED_MESSAGE,
} from "@/features/editor/document/saveErrors";
import type { LoadedEditorBinding } from "@/features/editor/document/types";
import {
  shouldClearRetainedEditorRecoveryDraft,
  type EditorSaveAttemptResult,
} from "@/features/editor/document/editorSaveResult";
import {
  createEditorInstanceId,
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import {
  createEditorInputScopeKey,
  markEditorInputReady,
} from "@/features/editor/editorInputReady";
import { getTreeIndex } from "@/features/tree/treeIndex";
import {
  createDocumentSaveSession,
  hasPendingCoordinatedDocumentMutation,
  awaitExclusiveDocumentLeaseReleased,
  isExclusiveDocumentLeaseActive,
  runCoordinatedDocumentSave,
  type DocumentSaveContext,
} from "@/features/editor/document/documentSaveCoordinator";
import {
  createLoadedTimelapseDescriptor,
  handleSceneEditorTransaction,
  type LoadedTimelapseDescriptor,
  type SceneBeatIndexState,
} from "@/features/editor/sceneEditorTransactionPipeline";
import { EditorStickySurface } from "@/features/editor/stickies/EditorStickySurface";

const InlineAIPalette = lazy(async () => {
  const module = await import("@/features/editor/inlineAi/InlineAIPalette");
  return { default: module.InlineAIPalette };
});

// sceneContentStore の source-group sentinel。EditorPane の 0/1、agent resync
// (autoApplyProse / renameEngine) の -1 と衝突しない値であること — 一致すると
// subscribeLiveContentRafCoalesced が「自分の broadcast」とみなして捨てる。
const LINEAR_LIVE_GROUP = 2;

interface LinearSceneBlockProps {
  sceneId: string;
  /** Parent-derived metadata avoids a nodes.find() selector in every block. */
  scene?: TreeNodeData;
  isMounted: boolean;
  isActive: boolean;
  placeholderHeight: number;
  onHeightChange: (sceneId: string, height: number) => void;
  onFocus: (sceneId: string, editor: Editor) => void;
}

function LinearSceneBlockImpl({
  sceneId,
  scene,
  isMounted,
  isActive,
  placeholderHeight,
  onHeightChange,
  onFocus,
}: LinearSceneBlockProps) {
  // Stable outer div so IntersectionObserver never loses track when mount state flips
  return (
    <div data-scene-id={sceneId} className="shrink-0">
      {isMounted ? (
        <MountedSceneBlock
          sceneId={sceneId}
          scene={scene}
          isActive={isActive}
          placeholderHeight={placeholderHeight}
          onHeightChange={onHeightChange}
          onFocus={onFocus}
        />
      ) : (
        <div style={{ blockSize: placeholderHeight }} />
      )}
    </div>
  );
}

export const LinearSceneBlock = memo(LinearSceneBlockImpl);

interface MountedSceneBlockProps {
  sceneId: string;
  scene?: TreeNodeData;
  isActive: boolean;
  /** ロード中に skeleton を placeholder と同寸で出すための推定 block size。 */
  placeholderHeight: number;
  onHeightChange: (sceneId: string, height: number) => void;
  onFocus: (sceneId: string, editor: Editor) => void;
}

function MountedSceneBlock({
  sceneId,
  scene,
  isActive,
  placeholderHeight,
  onHeightChange,
  onFocus,
}: MountedSceneBlockProps) {
  const editorSettings = useEditorSettings();
  const currentProject = useCurrentProject();
  const currentProjectId = useCurrentProjectId();
  const lang = currentProject?.language;
  const workspacePath = useWorkspaceStore((state) => state.activeWorkspacePath);
  const workspaceOpenRevision = useWorkspaceStore(
    (state) => state.workspaceOpenRevision,
  );
  const inputScopeKey = createEditorInputScopeKey({
    projectId: currentProjectId,
    workspacePath,
    workspaceOpenRevision,
  });
  const isEnglish = lang === "en";
  const filterSource = useAttributionStore((s) => s.filterSource);
  const fallbackNode = useTreeStore((s) =>
    scene ? null : (getTreeIndex(s.nodes).nodeById.get(sceneId) ?? null),
  );
  const activeNode = scene ?? fallbackNode;
  const treeNodeType = activeNode?.nodeType === "note" ? "note" : "scene";
  const nodeStatusRef = useRef<SceneStatus | null>(
    (activeNode?.status as SceneStatus | null | undefined) ?? null,
  );
  nodeStatusRef.current =
    (activeNode?.status as SceneStatus | null | undefined) ?? null;
  const title = activeNode?.title ?? "";
  const isFileBacked = isFileBackedNode(activeNode?.sourceUri);
  const documentKey = useMemo<DocumentKey>(
    () => ({
      kind: "tree",
      id: sceneId,
      storage: isFileBacked ? "file" : "database",
    }),
    [isFileBacked, sceneId],
  );
  const documentKeyRef = useRef(documentKey);
  documentKeyRef.current = documentKey;
  const editorInstanceIdRef = useRef(createEditorInstanceId("linear"));
  const [documentSaveSession] = useState(createDocumentSaveSession);
  const isDirtyRef = useRef(false);
  // この場面の購読（mount）ごとの印。画面を外れると後始末で替わる。
  const mountTokenRef = useRef<object | null>(null);
  // 外部 write feed (別プロセスの MCP 等) が「dirty でない scene の外部更新」
  // を検知すると nonce を進める。dep に入れて DB から再ロードする
  // (EditorPane の externalReloadNonce と同じ契約)。conflict バナーの
  // "Reload" もこの nonce 経由で再ロードに到達する。
  const externalReloadNonce = useExternalReloadNonce(documentKey);
  const inputTargetProjectionKey = JSON.stringify([
    inputScopeKey,
    encodeDocumentKey(documentKey),
    externalReloadNonce,
  ]);
  const hasExternalConflict = useExternalWriteStore((state) =>
    state.conflicts.some(
      (conflict) =>
        externalDocumentStateKey(conflict.documentKey ?? conflict.sceneId) ===
        externalDocumentStateKey(documentKey),
    ),
  );

  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<ReturnType<typeof useEditor>>(null);
  const loadedTimelapseDescriptorRef = useRef<LoadedTimelapseDescriptor | null>(
    null,
  );
  const isApplyingExternalUpdate = useRef(false);
  const isApplyingProgrammaticProjectionUpdate = useRef(false);
  const externalUpdateDepthRef = useRef(0);
  const beginApplyingExternalUpdate = useCallback(() => {
    externalUpdateDepthRef.current += 1;
    isApplyingExternalUpdate.current = true;
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      externalUpdateDepthRef.current = Math.max(
        0,
        externalUpdateDepthRef.current - 1,
      );
      isApplyingExternalUpdate.current = externalUpdateDepthRef.current > 0;
    };
  }, []);
  const runProgrammaticProjectionUpdate = useCallback((fn: () => void) => {
    isApplyingProgrammaticProjectionUpdate.current = true;
    try {
      fn();
    } finally {
      isApplyingProgrammaticProjectionUpdate.current = false;
    }
  }, []);
  const sceneBeatIndexRef = useRef<SceneBeatIndexState | null>(null);
  const wasEmptyRef = useRef(false);
  // 「ロードに成功した本物の doc」以外は保存禁止 — 空/欠損 doc の autosave が
  // DB の本文を上書きする本文消失の最終防衛線。**初期値は true**: mount 直後は
  // content:"" の空 doc で、ロード完了前に scroll-out で unmount されると
  // useAutoSave の cleanup flush が走る。pending が arm されていた場合、
  // false 始まりだと空 doc がそのまま DB に書き込まれる。
  const loadFailedRef = useRef(true);
  // 読込みが成功した文書の鍵。同じ文書の読み直しでは、選ぶ帯を出さない（タブと同じ）。
  const loadedDocumentKeyRef = useRef<string | null>(null);
  // 戻しの時点の版（帯の間に他の面の保存で進めば、その版）。戻した下書きの版と違えば競合の帯を出す。
  const restoreVersionRef = useRef<number | null>(null);
  // 編集世代カウンタ (EditorPane と同じ Fix)。onUpdate で dirty を立てるたび
  // ++ し、coreSave は「save 開始時と同世代のときのみ」dirty を解除する。
  // 無条件解除だと保存 (await) 中に入った編集の dirty=true をクロバーし、
  // 外部 flush の dirty ゲート (dirtyGatedSaveHandler) が clean 誤判定 →
  // headless 適用の resync がその編集を上書き消失させる。
  const editGenerationRef = useRef(0);
  const sceneVersionRef = useRef(0);
  const retainScopeRef = useRef("");
  const loadGenerationRef = useRef(0);
  const sceneBodyBaselineRef = useRef<SceneBodyBaseline | null>(null);
  // 変換中に届いた peer の保存の通知（変換が終わったら処理し直す）。
  const deferredPeerPersistRef = useRef<{
    binding: LoadedEditorBinding;
    persistedContent: object;
  } | null>(null);
  const persistedBindingHandlerRef = useRef<
    ((binding: LoadedEditorBinding, persistedContent?: object) => void) | null
  >(null);
  const [charCount, setCharCount] = useState(0);
  // タイピング中の文字数同期 debounce タイマー (EditorStatsFooter と同じ
  // 200ms trailing)。
  const statTimerRef = useRef<number | null>(null);
  // ロード完了まで skeleton を placeholder と同寸で表示する (空エディタ +
  // 「0 chars」の一瞬の表示と、高さ崩壊によるスクロールのガタつきを防ぐ)。
  const [isLoading, setIsLoading] = useState(true);
  const [loadReady, setLoadReady] = useState(false);
  // 前の画面の保存が上限より遅れて終わった時に進め、読み直す。
  const [saveFinishedNonce, setSaveFinishedNonce] = useState(0);
  // Keep the authority that actually produced the loaded body.  The current
  // Project store can advance before React rerenders this block during a
  // workspace switch, so fence admission must not derive it from props/store.
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  // 保存できなかった本文があるときの「戻す／保存済みを開く」の帯（タブ・中央と同じ選択）。
  const [draftChoice, setDraftChoice] = useState<ReactNode>(null);
  const [loadedInputProjectionKey, setLoadedInputProjectionKey] = useState("");
  const loadReadyRef = useRef(false);
  const inputProjectionReadyRef = useRef(false);
  const editorWritableRef = useRef(false);
  const inputProjectionKeyRef = useRef("");
  const inlineAiProjection = useMemo(
    () => ({
      keyRef: inputProjectionKeyRef,
      readyRef: inputProjectionReadyRef,
      writableRef: editorWritableRef,
      documentKeyRef: { current: documentKey },
    }),
    [documentKey],
  );
  const publishLoadReady = useCallback((ready: boolean) => {
    if (!ready) loadGenerationRef.current++;
    loadReadyRef.current = ready;
    setLoadReady(ready);
  }, []);

  const inputProjectionReady =
    loadReady && loadedInputProjectionKey === inputTargetProjectionKey;
  inputProjectionReadyRef.current = inputProjectionReady;
  inputProjectionKeyRef.current = inputTargetProjectionKey;

  // EditorPane と同じスキーマ選択。file-backed scene に full schema を使うと
  // (逆方向も同様に) 未知ノードで setContent が空 doc に化ける。
  const editorExtensions = useMemo(() => {
    const extensions = isFileBacked
      ? getFileBackedEditorExtensions()
      : getEditorExtensions({ getTreeNodeId: () => sceneId });
    extensions.push(
      createEditorProjectionGuardExtension(
        inputProjectionReadyRef,
        isApplyingProgrammaticProjectionUpdate,
        editorWritableRef,
      ),
    );
    return extensions;
  }, [isFileBacked, sceneId]);

  // 伏線 mark の baseVersion の更新（pending）を適用する囲み。
  const runForeshadowRefresh = useCallback(
    (apply: () => void) => runProgrammaticProjectionUpdate(apply),
    [runProgrammaticProjectionUpdate],
  );

  const coreSave = useCallback(
    async (
      context: DocumentSaveContext = {},
      direct?: AutoSave["captureReservation"],
    ): Promise<EditorSaveAttemptResult> => {
      const ed = editorRef.current;
      if (!ed) return { persisted: false, committed: false };
      if (loadFailedRef.current) {
        debugLog.warn(
          "LinearSceneBlock",
          `save skipped: load failed ${sceneId.slice(0, 8)}`,
        );
        return { persisted: false, committed: false };
      }
      const inlineAi = useInlineAiStore.getState();
      if (
        isInlineAiSaveBlocked({
          inlineAiStatus: inlineAi.status,
          activeEditor: inlineAi.activeEditor,
          editor: ed,
        })
      ) {
        guardInlineAiPending();
        throw new AlreadyNotifiedSaveError(INLINE_AI_SAVE_BLOCKED_MESSAGE);
      }
      // T0 の直前（editGenAtStart と doc の捕捉より前）：前の保存で未適用の伏線 mark の
      // baseVersion を適用する。適用が編集世代を進めても、この保存の committed 判定
      // （editGenAtStart との比較）には数えない。変換中で適用できない背景の保存は、
      // doc の捕捉・hold・native の呼び出しより前に延期する（EAR-7）。flush は延期せず、
      // 変換を確定させて適用する。
      if (hasPendingForeshadowRefresh(ed)) {
        if (context.background === true) {
          if (!applyPendingForeshadowRefresh(ed, runForeshadowRefresh)) {
            throw new SaveDeferredError();
          }
        } else {
          applyPendingForeshadowRefreshForFlush(ed, runForeshadowRefresh);
        }
      }
      debugLog.info(
        "LinearSceneBlock",
        `save ${sceneId.slice(0, 8)}`,
        JSON.stringify({ docLen: getDocText(ed.state.doc).length }),
      );
      // save 開始時の編集世代 (doc 捕捉と同期区間なので取りこぼし無し)。
      const editGenAtStart = editGenerationRef.current;
      // 本文保存の全副作用カスケード (file-backed writeBack / foreshadow・
      // annotation anchor / beat キャッシュ / 帰属 / semantic index) は
      // persistSceneBody が正本。タブエディタ (EditorPane) と同一経路。
      const docAtStart = ed.state.doc;
      const removedMarks = removedForeshadowMarks(ed, docAtStart);
      const loadGenAtStart = loadGenerationRef.current;
      const confirm = direct?.();
      const persistedContent = docAtStart.toJSON();
      const timelapseDescriptor = loadedTimelapseDescriptorRef.current;
      const baselineAtStart = sceneBodyBaselineRef.current;
      const unplacedBeatsDoc = beatsForBodySave(
        sceneId,
        JSON.stringify(useUnplacedBeatsStore.getState().getBeats(sceneId)),
        baselineAtStart,
      );
      const persisted = await persistSceneBody(sceneId, docAtStart, {
        baseVersion: sceneVersionRef.current,
        ...(baselineAtStart && { sceneBodyBaseline: baselineAtStart }),
        ...(timelapseDescriptor?.document
          ? { timelapseDocument: timelapseDescriptor.document }
          : {}),
        ...(timelapseDescriptor
          ? { timelapseDocumentIdentity: timelapseDescriptor.documentIdentity }
          : {}),
        ...(context.preexistingDraft ? { preexistingDraft: true } : {}),
        writer: "editor-autosave",
        removedForeshadowMarks: removedMarks,
        unplacedBeatsDoc,
      });
      if (persisted.foreshadowRows.length > 0 && !ed.isDestroyed) {
        // 変換中でなければ従来どおり直ちに適用する。変換中なら pending に残し、
        // compositionend／blur／次の保存の T0 で必ず適用する（§3.3a）。
        deferForeshadowRefresh(ed, persisted.foreshadowRows);
        applyPendingForeshadowRefresh(ed, runForeshadowRefresh);
      }
      if (persisted?.contentVersion !== undefined) {
        sceneVersionRef.current = persisted.contentVersion;
        if (loadGenAtStart === loadGenerationRef.current)
          forgetRemovedForeshadowMarks(ed, persisted.removedForeshadowMarks);
        // 土台は、保存の開始から変わらないか、版の引き継ぎだけで進んだ時に置き換える。
        const baseline = sceneBodyBaselineRef.current;
        if (
          !isFileBacked &&
          treeNodeType === "scene" &&
          (baseline === baselineAtStart ||
            isHandedOffFrom(baseline, baselineAtStart))
        ) {
          sceneBodyBaselineRef.current = {
            version: persisted.contentVersion,
            contentJson: persisted.contentJson,
            unplacedBeatsDoc,
            shownDoc: docAtStart,
          };
        }
        announcePersistedBinding(
          documentKey,
          editorInstanceIdRef.current,
          {
            kind: "tree",
            id: sceneId,
            nodeType: treeNodeType,
            storage: isFileBacked ? "file" : "database",
            loadedVersion: persisted.contentVersion,
          },
          persistedContent,
        );
      }
      // 保存成功時のみ dirty 解除 (失敗時は saveFn の catch 側に飛ぶので残る)。
      // かつ保存 (await) 中に編集が入っていた場合は世代不一致 → dirty 維持
      // (editGenerationRef のコメント参照)。
      const committed = editGenerationRef.current === editGenAtStart;
      if (committed) {
        isDirtyRef.current = false;
        useEditorSessionStore
          .getState()
          .setDocumentDirty(documentKey, false, editorInstanceIdRef.current);
        confirm?.(
          () =>
            loadGenerationRef.current === loadGenAtStart &&
            !isDirtyRef.current &&
            ed.state.doc === docAtStart &&
            editGenerationRef.current === editGenAtStart,
        );
      }
      return { persisted: true, committed };
    },
    [documentKey, isFileBacked, runForeshadowRefresh, sceneId, treeNodeType],
  );

  const saveFn = useCallback(
    async (
      context?: AutoSaveSaveOptions,
      direct?: AutoSave["captureReservation"],
    ) => {
      // 閉じた画面の失敗分がビートだけで、その編集も取り消されたら古い本文を再送しない。
      const baseline = sceneBodyBaselineRef.current;
      const retired = !mountTokenRef.current && getUnreadableBeatBasis(sceneId);
      if (
        retired &&
        baseline?.shownDoc &&
        baseline.shownDoc === editorRef.current?.state.doc &&
        baseline.version === sceneVersionRef.current &&
        baseline.unplacedBeatsDoc === retired.raw &&
        retired.shown ===
          JSON.stringify(useUnplacedBeatsStore.getState().getBeats(sceneId))
      ) {
        clearRetainedEditorRecoveryDraft(
          documentKey,
          editorInstanceIdRef.current,
        );
        return;
      }
      const canSave = context?.canSaveBeforeInlineAi;
      const saveLatest = (saveContext?: DocumentSaveContext) => {
        if (canSave && !canSave()) throw new SaveDeferredError();
        return coreSave(saveContext, direct);
      };
      const result = await runCoordinatedDocumentSave(documentKey, saveLatest, {
        session: documentSaveSession,
        didPersist: (attempt) => attempt.persisted,
        ...(context?.preexistingDraft ? { preexistingDraft: true } : {}),
        ...(canSave || context?.background ? { background: true } : {}),
      });
      if (shouldClearRetainedEditorRecoveryDraft(result)) {
        clearRetainedEditorRecoveryDraft(
          documentKey,
          editorInstanceIdRef.current,
        );
      }
    },
    [coreSave, documentKey, documentSaveSession, sceneId],
  );

  const autoSave = useAutoSave(saveFn, editorSettings.autoSaveDelay, {
    onActivate: documentSaveSession.activate,
    onRetire: () => documentSaveSession.retire(documentKey),
    documentKey: () => documentKey,
    detachedOwner: () => editorInstanceIdRef.current,
  });
  const { schedule, cancel, pause, resume } = autoSave;
  // 読込みの処理（効果）から保存を予約する。schedule は描画のたびに作り直されるので、ref で持つ。
  const scheduleRef = useRef(schedule);
  scheduleRef.current = schedule;
  const { prepare, captureReservation, status } = autoSave;
  const prepareSave = useCallback(
    (canSave?: () => boolean) => {
      const load = loadGenerationRef.current;
      const edit = editGenerationRef.current;
      return prepare(
        () => isDirtyRef.current,
        () =>
          documentKeyRef.current === documentKey &&
          loadGenerationRef.current === load &&
          editGenerationRef.current === edit &&
          !loadFailedRef.current &&
          inputProjectionReadyRef.current &&
          editorWritableRef.current &&
          !hasExternalEditConflictForStateKey(
            externalDocumentStateKey(documentKey),
          ) &&
          !(status() === "saving"
            ? isExclusiveDocumentLeaseActive(documentKey)
            : hasPendingCoordinatedDocumentMutation(documentKey)) &&
          canSave?.() !== false,
      );
    },
    [documentKey, prepare, status],
  );

  useEffect(() => {
    if (hasExternalConflict) pause();
    else resume();
  }, [hasExternalConflict, pause, resume]);

  const handleKeepExternalEdit = useCallback(async () => {
    const token = mountTokenRef.current;
    revokeBeatDiscard(sceneId);
    const held = holdConflict(documentKey);
    const version = await getSceneVersion(sceneId);
    await held.confirmRead();
    // 待つ間に画面を外れていたら、書かずに取りやめる。帯は外さず残す。
    if (mountTokenRef.current !== token) {
      throw new AlreadyNotifiedSaveError("scene left while being kept");
    }
    sceneVersionRef.current = version;
    schedule("keep");
  }, [documentKey, schedule, sceneId]);

  const handleReloadExternalEdit = useCallback(() => {
    allowBeatDiscard(sceneId);
    cancel();
  }, [cancel, sceneId]);

  /** 保存の予約と未保存の印。本文の編集と未配置ビートの変更が同じものを立てる。 */
  const markUnsaved = useCallback(
    (reason?: "keep") => {
      schedule(reason);
      editGenerationRef.current += 1;
      isDirtyRef.current = true;
      useEditorSessionStore
        .getState()
        .setDocumentDirty(documentKey, true, editorInstanceIdRef.current);
    },
    [documentKey, schedule],
  );

  const editor = useEditor(
    {
      extensions: editorExtensions,
      content: "",
      editorProps: {
        attributes: {
          role: "textbox",
          "aria-multiline": "true",
        },
        handlePaste(_view, event) {
          // 外部テキストの Markdown 変換は共有ハンドラに委譲 (EditorPane と同経路)。
          // file-backed シーンは ruby 記法を除去してから変換する。
          return handleExternalPaste(
            editorRef.current,
            event,
            isFileBacked ? { sanitize: sanitizePastedMarkdown } : {},
          );
        },
        handleKeyDown(view, event) {
          if (handleZenEscapeKeyDown(view, event)) return true;
          notePlainPasteKeyDown(event);
          return false;
        },
      },
      onDestroy() {
        // このシーンがフォーカスを持っていた場合、破棄時に参照をリセットする
        const state = useLinearEditorStore.getState();
        if (state.focusedSceneId === sceneId) {
          state.setFocusedEditor(null, null);
        }
      },
      onUpdate({ editor: e, transaction }) {
        const aiState = useInlineAiStore.getState();
        if (
          !inputProjectionReadyRef.current ||
          (!editorWritableRef.current && !isApplyingExternalUpdate.current)
        ) {
          return;
        }
        // setEditable 等の doc 未変更 'update' を保存に流さない
        // (EditorPane.onUpdate と同じガード — 詳細はそちらのコメント参照)。
        if (
          !shouldHandleEditorUpdate({
            docChanged: transaction.docChanged,
            isApplyingExternalUpdate: isApplyingExternalUpdate.current,
            isInlineAiRollback:
              transaction.getMeta("inlineAiRollback") === true,
            inlineAiStatus: aiState.status,
            activeEditor: aiState.activeEditor,
            editor: e,
          })
        ) {
          return;
        }
        // インライン AI の生成中・diff 表示中は "このエディタ" の編集をオート
        // セーブしない (EditorPane.onUpdate と同じ契約)。未 accept の生成テキスト
        // が autosave で焼き込まれる (= 未帰属保存・本文消失) のを防ぐ。Accept/
        // Reject が idle に戻した時点の reset+dispatch の onUpdate が改めて
        // schedule する。owner 判定 (activeEditor === e) なので、別シーンで AI
        // 実行中でも当シーンの通常編集は通常どおり保存される (リニアは複数
        // エディタがグローバル単一 store を共有するため status だけでは不可)。
        if (loadFailedRef.current) {
          // The shared editable gate and registry projection exclude this
          // surface while loading/failed. Reject any programmatic bystander
          // that still reaches onUpdate instead of arming an unsaveable draft.
          debugLog.warn(
            "LinearSceneBlock",
            `doc changed while unloaded ${sceneId.slice(0, 8)}`,
            {
              sensitivity: "content-derived",
              fields: {
                steps: summarizeTransactionSteps(transaction.steps),
              },
            },
          );
          return;
        }
        // 未保存編集の検出は dirtyTabIds が正本 (external-mount の conflict
        // 検出・post-effect/チャットの flush 列挙が参照する)。リニアはタブを
        // 持たないが、この Set に乗らないと外部変更が未保存編集をサイレントに
        // 上書きする。解除は coreSave 成功時と unmount cleanup。
        // 世代カウンタは dirty 立てと同時に ++ (coreSave の条件付き解除用)。
        markUnsaved();

        // Auto-transition outline → draft: wasEmptyRef が true の間だけ
        // 全文 walk する (EditorPane.onUpdate と同じ制限 — 一度本文を観測
        // したらこの分岐は恒久 skip)。
        if (wasEmptyRef.current) {
          const count = getDocText(e.state.doc).length;
          if (count > 0) {
            wasEmptyRef.current = false;
            if (shouldAutoDraftTransition(count, true, nodeStatusRef.current)) {
              useTreeStore
                .getState()
                .setStatus(sceneId, "draft")
                .catch(() => {});
            }
          }
        }

        // 文字数表示と tree store の charCount 同期は 200ms trailing debounce
        // で 1 回だけ full-doc walk + setState する (EditorStatsFooter と同じ
        // perf 契約)。毎打鍵で getDocText の O(doc) 走査と setCharCount による
        // ブロック全体の再レンダーを払わない。
        if (statTimerRef.current != null) {
          window.clearTimeout(statTimerRef.current);
        }
        statTimerRef.current = window.setTimeout(() => {
          statTimerRef.current = null;
          if (e.isDestroyed) return;
          const count = countSceneBodyCharsForDisplay(e.state.doc);
          setCharCount(count);
          useTreeStore.getState().setCharCount(sceneId, count);
        }, 200);
      },
      onTransaction({ transaction }) {
        handleSceneEditorTransaction({
          transaction,
          timelapseDescriptor: loadedTimelapseDescriptorRef.current,
          beatSceneId: sceneId,
          isApplyingExternalUpdate: isApplyingExternalUpdate.current,
          beatIndexRef: sceneBeatIndexRef,
        });
      },
      onFocus() {
        const ed = editorRef.current;
        // useEditor callback configuration is stable across renders, so avoid
        // capturing the initial `loadReady=false` state forever.
        if (
          ed &&
          inputProjectionReadyRef.current &&
          editorWritableRef.current
        ) {
          onFocus(sceneId, ed);
        }
      },
    },
    [editorExtensions],
  );

  editorRef.current = editor;
  const editorViewReady = useEditorViewReady(editor);

  // 未配置ビートの追加などは共有の置き場だけを変え、editor の update は起きない。
  // 自分の場面の変更を購読して onUpdate と同じ条件で保存を予約する（EditorPane と
  // 同じ）。購読先は project の入れ替えで消えるので、読込み完了ごとに張り直す。
  useEffect(() => {
    if (!inputProjectionReady) return;
    return useUnplacedBeatsStore.getState().subscribe(sceneId, () => {
      const currentEditor = editorRef.current;
      const aiState = useInlineAiStore.getState();
      if (
        !currentEditor ||
        !editorWritableRef.current ||
        loadFailedRef.current ||
        // Grid は自分で DB に書く。ここで予約すると、古い版の保存が失敗する。
        isGridBeatMutationRunning(sceneId) ||
        // 未採用の AI の文を持つ間は保存しない。
        isInlineAiSaveBlocked({
          inlineAiStatus: aiState.status,
          activeEditor: aiState.activeEditor,
          editor: currentEditor,
        })
      ) {
        return;
      }
      markUnsaved();
    });
  }, [inputProjectionReady, markUnsaved, sceneId]);

  // Grid の本文を変えない書込みは、書き手の基点と同じ版を持つ時に引き継ぐ。
  useEffect(() => {
    if (!inputProjectionReady) return;
    return onSceneVersionHandoff(sceneId, (handoff) => {
      const { from, to, contentJson, unplacedBeatsDoc } = handoff;
      if (
        contentJson !== undefined ||
        loadFailedRef.current ||
        sceneVersionRef.current !== from
      )
        return;
      if (sceneBodyBaselineRef.current?.version === from) {
        sceneBodyBaselineRef.current = handOffBaseline(
          sceneBodyBaselineRef.current,
          to,
          unplacedBeatsDoc,
        );
      }
      sceneVersionRef.current = to;
    });
  }, [inputProjectionReady, sceneId]);

  useEffect(() => {
    if (!inputProjectionReady || isFileBacked) return;
    return subscribeSceneBodyHandoff(
      documentKey,
      () => {
        const editor = editorRef.current;
        if (
          !editor ||
          !inputProjectionReadyRef.current ||
          loadFailedRef.current
        ) {
          return null;
        }
        return {
          editor,
          version: sceneVersionRef.current,
          generation: loadGenerationRef.current,
          dirty: isDirtyRef.current,
          commit: (baseline) => {
            sceneVersionRef.current = baseline.version;
            sceneBodyBaselineRef.current = baseline;
            const count = countSceneBodyCharsForDisplay(editor.state.doc);
            setCharCount(count);
            useTreeStore.getState().setCharCount(sceneId, count);
          },
        };
      },
      beginApplyingExternalUpdate,
      runProgrammaticProjectionUpdate,
    );
  }, [
    beginApplyingExternalUpdate,
    documentKey,
    inputProjectionReady,
    isFileBacked,
    runProgrammaticProjectionUpdate,
    sceneId,
  ]);

  const loadedFenceDocumentKey = inputProjectionReady ? documentKey : null;
  const loadedFenceProjectId = inputProjectionReady ? loadedProjectId : null;
  const editorReadOnly = useLicenseEditableSync(
    editor,
    !inputProjectionReady,
    loadedFenceDocumentKey,
    loadedFenceProjectId,
  );
  const editorWritable = inputProjectionReady && !editorReadOnly;
  editorWritableRef.current = editorWritable;
  useLayoutEffect(() => {
    const state = useLinearEditorStore.getState();
    if (!editorWritable && state.focusedSceneId === sceneId) {
      state.setFocusedEditor(null, null);
    }
  }, [editorWritable, sceneId]);

  // 生成文の挿入前に終了し、未保存の編集がある場合だけ再予約する。
  const inlineAiStatus = useInlineAiStore((s) => s.status);
  const inlineAiOwnerEditor = useInlineAiStore((s) => s.activeEditor);
  useLayoutEffect(() => {
    if (inlineAiStatus !== "idle" && inlineAiOwnerEditor === editor) {
      return useInlineAiStore.subscribe((ai, previous) => {
        if (
          ai.status === "idle" &&
          previous.activeEditor === editor &&
          isDirtyRef.current &&
          hasNoInlineAiPreview(previous)
        )
          schedule();
      });
    }
  }, [inlineAiStatus, inlineAiOwnerEditor, editor, schedule]);

  // contenteditable の accessible name。editorProps.attributes は生成時に固定
  // されるため、リネームに追従できるよう view.dom へ動的に付与する
  // (EditorPane と同じ契約)。
  const { t } = useTranslation();
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.view.dom.setAttribute(
      "aria-label",
      title
        ? t("editor.a11y.editorBody", { title })
        : t("editor.a11y.editorBodyUntitled"),
    );
  }, [editor, title, t]);

  // SlashCommandExtension が dispatch する inlineai:slash-command の実行配線
  // (構造挿入 sceneBeat + AI 生成系の generate/palette/toolbar)。グローバル単一
  // store と複数ブロックの両立 (owner ルーティング / 1 セッション / 中止) は
  // useLinearInlineAi に集約する。file-backed は Inline AI 非対象なので null を渡す。
  const inlineAi = useLinearInlineAi({
    sceneId,
    editor,
    inlineAiEditor: isFileBacked ? null : editor,
    projection: inlineAiProjection,
    projectionKey: inputTargetProjectionKey,
    projectionReady: inputProjectionReady,
    projectionWritable: editorWritable,
    prepareSave,
  });

  // saveScene(sceneId) で外部から flush 可能にする (EditorPane と同じ契約)。
  // これが無いと agent 書き込み (autoApplyProse) / Codex 改名波及 /
  // post-effect・チャット送信前 flush がリニアの未保存編集を flush できず、
  // stale な DB 本文を read-modify-write して直近編集を消す。
  // dirty ゲート付き: clean な editor への外部 flush は no-op (詳細は
  // dirtyGatedSaveHandler)。リニアの dirty 正本は dirtyTabIds
  // (onUpdate で同期セット / coreSave 成功時とunmount で解除)。
  useLayoutEffect(() => {
    const instanceId = editorInstanceIdRef.current;
    const handler = dirtyGatedSaveHandler(
      () => isDirtyRef.current,
      () => saveFn(undefined, captureReservation),
    );
    const recoveryProvider = () => {
      const currentEditor = editorRef.current;
      if (!isDirtyRef.current || !currentEditor || currentEditor.isDestroyed) {
        return null;
      }
      const unplacedBeats = useUnplacedBeatsStore.getState().getBeats(sceneId);
      return {
        plainText: currentEditor.getText(),
        prosemirror: currentEditor.getJSON(),
        ...(unplacedBeats.length > 0 && { unplacedBeats }),
      };
    };
    registerSaveHandler(documentKey, instanceId, handler);
    registerRecoveryDraftProvider(
      documentKey,
      instanceId,
      recoveryProvider,
      () => editGenerationRef.current,
    );
    return () => {
      const draft = recoveryProvider();
      const currentEditor = editorRef.current;
      if (draft && currentEditor) {
        // 中央の保持と同じ条件。AI の差分が保留中（未採用の文が本文にある）の時、
        // 読み直しの間（基点が読めていない）の時は、基点を付けない。
        // 基点が無い下書きは中央の選択に出ず、保存済みの本文も変わらない。
        const pendingDiff =
          useInlineAiStore.getState().activeEditor === currentEditor;
        const base =
          !pendingDiff && !loadFailedRef.current
            ? {
                scope: retainScopeRef.current,
                version: sceneVersionRef.current,
                removedForeshadowMarks: removedForeshadowMarks(
                  currentEditor,
                  currentEditor.state.doc,
                ),
                beats: retainedBeatsOf(
                  sceneId,
                  useUnplacedBeatsStore.getState().getBeats(sceneId),
                ),
              }
            : undefined;
        retainEditorRecoveryDraft(documentKey, instanceId, draft, base);
      }
      unregisterSaveHandler(documentKey, instanceId, handler);
      unregisterRecoveryDraftProvider(
        documentKey,
        instanceId,
        recoveryProvider,
      );
    };
  }, [captureReservation, documentKey, saveFn, sceneId]);

  // A split tab editor can persist the same scene while this linear block is
  // mounted. Adopt its returned OCC version before the next linear save.
  useEffect(() => {
    const instanceId = editorInstanceIdRef.current;
    const persistedBindingHandler = (
      binding: LoadedEditorBinding,
      persistedContent?: object,
      context?: PersistedPeerContext,
    ) => {
      if (binding.kind !== "tree" || binding.id !== sceneId) return;
      if (isDirtyRef.current || restoreVersionRef.current !== null) {
        // 戻した本文を入れてから保存の予約が入るまでは、本文を替えず、他の面が保存した版だけを覚える。
        const restoring = restoreVersionRef.current;
        if (restoring !== null && binding.loadedVersion > restoring)
          restoreVersionRef.current = binding.loadedVersion;
        return;
      }
      if (binding.loadedVersion < sceneVersionRef.current) return;
      // 本文の無い通知でも、context があれば本文を書いた保存。古い本文のまま版だけ進めると
      // 次の保存が相手の保存済みの文を消すので、版を進めない（次の保存は拒まれて知らせる）。
      // context の無い通知（読込み時の埋め戻し、改名など）は版を進める。
      if (!persistedContent && context) return;
      const currentEditor = editorRef.current;
      if (persistedContent && currentEditor && !currentEditor.isDestroyed) {
        // 変換中の setContent は入力を乱すので、変換が終わった後に同じ通知を処理し直す
        // （版は進めない。EditorPane と同じ）。
        if (isEditorComposing(currentEditor)) {
          deferredPeerPersistRef.current = { binding, persistedContent };
          return;
        }
        const finishExternalUpdate = beginApplyingExternalUpdate();
        try {
          runProgrammaticProjectionUpdate(() => {
            currentEditor.commands.setContent(persistedContent, {
              emitUpdate: false,
              errorOnInvalidContent: true,
            });
          });
          recordShownForeshadowMarks(currentEditor);
          sceneBodyBaselineRef.current = null;
          discardPendingForeshadowRefresh(currentEditor);
        } catch (error) {
          debugLog.error(
            "LinearSceneBlock",
            `peer snapshot failed ${sceneId.slice(0, 8)}`,
            errorDetail(error),
          );
          return;
        } finally {
          finishExternalUpdate();
        }
        const count = countSceneBodyCharsForDisplay(currentEditor.state.doc);
        setCharCount(count);
        useTreeStore.getState().setCharCount(sceneId, count);
      }
      sceneVersionRef.current = binding.loadedVersion;
    };
    registerPersistedBindingHandler(
      documentKey,
      instanceId,
      persistedBindingHandler,
    );
    persistedBindingHandlerRef.current = persistedBindingHandler;
    return () => {
      if (persistedBindingHandlerRef.current === persistedBindingHandler) {
        persistedBindingHandlerRef.current = null;
      }
      deferredPeerPersistRef.current = null;
      unregisterPersistedBindingHandler(
        documentKey,
        instanceId,
        persistedBindingHandler,
      );
    };
  }, [
    beginApplyingExternalUpdate,
    documentKey,
    runProgrammaticProjectionUpdate,
    sceneId,
  ]);

  useEffect(() => {
    const instanceId = editorInstanceIdRef.current;
    let discarded = false;
    const discard = () => {
      discarded = true;
      cancel();
      isDirtyRef.current = false;
      useEditorSessionStore
        .getState()
        .setDocumentDirty(documentKey, false, instanceId);
      useExternalWriteStore.getState().shiftConflict(documentKey);
    };
    registerDiscardHandler(documentKey, instanceId, discard);
    return () => {
      unregisterDiscardHandler(documentKey, instanceId, discard);
      // 捨てた後も画面が開いたまま（切り替えの失敗）なら、列は画面の本文と組で持つ。外れる時に列の編集も捨てる。
      if (discarded && !isDirtyRef.current)
        discardBeatEditsOnClose(documentKey, instanceId);
    };
  }, [cancel, documentKey]);

  // unmount 時に dirty を確実に解除する (EditorPane の cleanup と同じ)。
  // unmount flush (useAutoSave cleanup) が保存を引き受けるため、残った
  // dirty フラグは「閉じたエディタの幽霊 dirty」になる。
  useEffect(() => {
    const token = {};
    mountTokenRef.current = token;
    const instanceId = editorInstanceIdRef.current;
    return () => {
      if (mountTokenRef.current === token) mountTokenRef.current = null;
      isDirtyRef.current = false;
      useEditorSessionStore
        .getState()
        .setDocumentDirty(documentKey, false, instanceId);
    };
  }, [documentKey]);

  // 打鍵 debounce タイマーの後始末 (unmount 後の setState を防ぐ)。
  useEffect(() => {
    return () => {
      if (statTimerRef.current != null) {
        window.clearTimeout(statTimerRef.current);
        statTimerRef.current = null;
      }
    };
  }, []);

  // Codex 改名波及などの resync (setLiveContent) を受信して
  // editor doc を追従させる。受信しないと editor が古い doc を保持し続け、
  // 次の autosave が agent/改名の書き込みを上書きして消す (lost update)。
  useEffect(() => {
    if (!editor) return;
    const subscribedProjectionKey = inputProjectionKeyRef.current;
    return subscribeLiveContentRafCoalesced(
      documentKey,
      LINEAR_LIVE_GROUP,
      (next) => {
        if (
          !inputProjectionReadyRef.current ||
          inputProjectionKeyRef.current !== subscribedProjectionKey
        ) {
          return;
        }
        // Do not replace a local draft with a queued full-document mirror
        // update. The dirty editor remains the writer and must rebase or
        // surface an OCC conflict instead of adopting the peer version.
        if (isDirtyRef.current) return;
        const ai = useInlineAiStore.getState();
        if (
          isInlineAiSaveBlocked({
            inlineAiStatus: ai.status,
            activeEditor: ai.activeEditor,
            editor,
          })
        )
          return;
        const finishExternalUpdate = beginApplyingExternalUpdate();
        try {
          editor.commands.setContent(
            next as Parameters<typeof editor.commands.setContent>[0],
            { emitUpdate: false },
          );
          recordShownForeshadowMarks(editor);
          sceneBodyBaselineRef.current = null;
        } finally {
          finishExternalUpdate();
        }
        const count = countSceneBodyCharsForDisplay(editor.state.doc);
        setCharCount(count);
        useTreeStore.getState().setCharCount(sceneId, count);
      },
    );
  }, [
    beginApplyingExternalUpdate,
    documentKey,
    editor,
    inputTargetProjectionKey,
    sceneId,
  ]);

  // CodexQuick: only update matchedIds for the active scene
  useCodexHighlight(editor, isActive ? undefined : { skipMatchedIds: true });
  // EditorPane と同じく帰属系は DB-native 限定 (file-backed schema に
  // authorship mark が無い)。
  useAttribution(isFileBacked ? null : editor);
  // active シーンの editor を Toolbar / SceneMetaPanel がフォーカス無しで
  // 参照できるよう registry へ登録する (linearEditorStore.editorsById)。
  useEffect(() => {
    if (!editor || !inputProjectionReady || !editorWritable) return;
    useLinearEditorStore.getState().registerEditor(sceneId, editor);
    return () => {
      useLinearEditorStore.getState().unregisterEditor(sceneId, editor);
    };
  }, [sceneId, editor, editorWritable, inputProjectionReady]);
  const inputReadyMarkedRef = useRef(false);
  useEffect(() => {
    if (
      !isActive ||
      !loadReady ||
      loadedInputProjectionKey !== inputTargetProjectionKey ||
      !editor ||
      editorReadOnly
    ) {
      if (
        !isActive ||
        !loadReady ||
        loadedInputProjectionKey !== inputTargetProjectionKey
      ) {
        inputReadyMarkedRef.current = false;
      }
      return;
    }
    if (inputReadyMarkedRef.current) return;
    const frame = requestAnimationFrame(() => {
      if (
        editor.isDestroyed ||
        inputReadyMarkedRef.current ||
        !editor.isEditable
      ) {
        return;
      }
      if (
        markEditorInputReady(documentKey, editor.view.dom, editor.isEditable, {
          authority: "linear",
          groupIndex: null,
          foreground: isActive,
          scopeKey: inputScopeKey,
        })
      ) {
        inputReadyMarkedRef.current = true;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [
    documentKey,
    editor,
    editorReadOnly,
    inputScopeKey,
    inputTargetProjectionKey,
    isActive,
    loadedInputProjectionKey,
    loadReady,
  ]);
  useCharacterFade(editor);
  // スムースキャレット (EditorPane と同じ overlay)。focus 中の block でのみ
  // 表示される (overlay は view.hasFocus() でゲートされる)。
  useCursorOverlay(editor);
  useImeDiagnostics(editor);
  useTateChuYoko(editor);
  useShowInvisibles(editor);
  useCodexCompletion(editor);
  useAutoRuby(editor, sceneId, treeNodeType === "scene" && !editorReadOnly);

  // 変換（IME）が終わったとき・editor が blur したときに、変換中で遅らせた伏線 mark の
  // baseVersion の更新と peer の保存の通知を適用する（EAR-7）。
  useEffect(() => {
    if (!editor || !editorViewReady) return;
    return installCompositionIdleListener(editor, () => {
      applyPendingForeshadowRefresh(editor, runForeshadowRefresh);
      const deferred = deferredPeerPersistRef.current;
      if (deferred) {
        deferredPeerPersistRef.current = null;
        persistedBindingHandlerRef.current?.(
          deferred.binding,
          deferred.persistedContent,
        );
      }
    });
  }, [editor, editorViewReady, runForeshadowRefresh]);

  const beginBeatLoad = useBeginUnplacedBeatLoad();
  // Load content
  useEffect(() => {
    if (!editor) return;
    const beatLoad = treeNodeType === "scene" ? beginBeatLoad(sceneId) : null;
    let cancelled = false;
    const abandoned = new AbortController();
    // 保存を待った後や、読んだ後に置き場が変わった時に、読込みをもう一度走らせる入口。
    const retryLoad = () => {
      beatLoad?.retry();
      setSaveFinishedNonce((n) => n + 1);
    };

    async function load() {
      cancel();
      const loadProjectId = currentProjectId;
      // 読込みが成功した同じ文書の読み直しか（読込み中の読み直しも含む）。
      // 開いている本文の読み直しには、選ぶ帯を出さない。違う文書へ移った時と、読込みが失敗した時は外す。
      const reloadingLoadedDocument =
        loadedDocumentKeyRef.current === encodeDocumentKey(documentKey);
      if (!reloadingLoadedDocument) loadedDocumentKeyRef.current = null;
      restoreVersionRef.current = null;
      // 再走 (reloadNonce bump) 中の in-flight 窓でも保存を禁止する。
      // 初回 mount は初期値 true なので no-op。ロード成功時のみ false に戻る。
      // 「未ロード/再ロード窓の保存禁止」は本文消失の最終防衛線 (59ab7c94)。
      loadFailedRef.current = true;
      // 読込みの間は、前の読込みの作業場の範囲を持ち越さない（基点は読込みの成功で取り直す）。
      retainScopeRef.current = "";
      // 再ロードする doc は DB の現在の version を持つ。古い pending の baseVersion で巻き戻さない。
      discardPendingForeshadowRefresh(editor!);
      deferredPeerPersistRef.current = null;
      loadedTimelapseDescriptorRef.current = null;
      setLoadedProjectId(null);
      publishLoadReady(false);
      setLoadedInputProjectionKey("");
      // State/effect propagation is asynchronous. Close the native input
      // window synchronously before the first await on both initial load and
      // external reload; only the shared hook may re-enable after success.
      editor.setEditable(false, false);
      let finishExternalUpdate = () => {};
      let heldBeforeRead: ReturnType<typeof holdConflict> | undefined;
      // 残っていた下書きを、選んで戻した時だけ入る（本文の読込みの後の処理でも見る）。
      let restoredDraft: RetainedDraft | undefined;
      // 戻した下書きの列（本文が入った後に置く）。
      let restoredBeats: UnplacedBeat[] | undefined;
      // 選んでいる間に読み直した版（戻す時の比べ先）。
      let choiceVersion: number | undefined;
      try {
        // 閉じた画面の保存を待つのは、反映中の目印を持つ前（pane と同じ形）。
        const previous = isFileBacked
          ? null
          : previousSceneSave(documentKey, abandoned.signal, retryLoad);
        if (previous) {
          await previous;
          if (cancelled) return;
        }
        // 待った読込みは、切替の最中にずれ込むことがある（上限の後の読み直しを含む）。
        if (previous || saveFinishedNonce > 0) {
          await workspaceSwitchSettled(abandoned.signal);
          if (cancelled) return;
        }
        finishExternalUpdate = beginApplyingExternalUpdate();
        // 読む前の置き場の印。読んでいる間に置き場が変わったら、読んだ列と基点は採らない（W10r-1）。
        const beatReadStart = startUnplacedBeatRead(sceneId);
        // 読む前からある帯。読込みの終わりに外すのはこれだけで、列の読み直しが出した帯は残す。
        heldBeforeRead = holdConflict(documentKey);
        const full = await loadSceneFull(sceneId);
        if (cancelled) return;
        sceneVersionRef.current = full.version ?? 0;
        sceneBodyBaselineRef.current =
          !isFileBacked && treeNodeType === "scene" && full.projectId
            ? {
                version: full.version,
                contentJson: full.content,
                unplacedBeatsDoc: full.unplacedBeatsDoc,
              }
            : null;
        const content = full.content;
        const retainedDraft = retainedDraftForLoad(
          documentKey,
          draftScope(currentProjectId),
        );
        const collate = prepareBeatCollation(
          documentKey,
          beatReadStart,
          full.unplacedBeatsDoc,
          retainedDraft,
          () => JSON.parse(content || "{}"),
        );
        let pendingBeatReread: Promise<unknown> | null = null;
        // 列が採られなかった（読み直しの失敗・競合の帯・読めない列）時は、「戻す」を出さない（タブと同じ）。
        let beatListUnread = false;
        if (collate) {
          // 読んでいる間に置き場が変わった（書込みなど）か、未保存の編集がある。読んだ列と基点は採らず、
          // 書込みが終わってから列と基点だけを読み直して照合する（W10r-1）。読み直すまで読込みの保留を持つ。本文と版はこの読込みのまま。
          beatLoad?.reread();
          pendingBeatReread = rereadUnplacedBeatList(
            sceneId,
            abandoned.signal,
            () => loadSceneFull(sceneId),
            undefined,
            collate,
          )
            .then((adopted) => {
              if (!adopted) beatListUnread = true;
            })
            .catch((error: unknown) => {
              beatListUnread = true;
              debugLog.error(
                "LinearSceneBlock",
                `reread beats failed ${sceneId.slice(0, 8)}`,
                errorDetail(error),
              );
            })
            .finally(() => beatLoad?.settle());
        } else {
          beatListUnread = !loadUnplacedBeatDoc(
            sceneId,
            full.version,
            full.unplacedBeatsDoc,
          );
        }
        // 保存できなかった本文（下書き）が残っていれば、選ぶ帯を出す（タブ・中央と同じ）。
        // 選ぶまで本文は入れない。「戻す」は下書きの本文と、その後に変わった列を今の版で残す。
        // 「保存済みを開く」は下書きを止めたまま残す（次に開いた時も選べる）。
        if (retainedDraft && !reloadingLoadedDocument) {
          if (pendingBeatReread) {
            await pendingBeatReread;
            if (cancelled) return;
          }
          const { chooseDraft, mergeRestoredBeats } =
            await import("@/features/editor/retainedEditorDraft");
          if (cancelled || abandoned.signal.aborted) return;
          const restorable = () =>
            !beatLoad ||
            (!beatListUnread &&
              retainedDraft.base.beats != null &&
              getUnplacedBeatBasis(sceneId)?.doc ===
                retainedDraft.base.beats.readDoc);
          const shownBeats = beatsBeforeTyping(sceneId);
          const restore = await chooseDraft(
            abandoned.signal,
            (choice) => setDraftChoice(choice),
            restorable(),
          );
          setDraftChoice(null);
          if (cancelled || abandoned.signal.aborted) return;
          if (
            hasRetiringSave(documentKey) ||
            retainedDraftFor(documentKey, draftScope(currentProjectId)) !==
              retainedDraft
          )
            return retryLoad();
          if (restore && !restorable()) return retryLoad();
          // 取り込みの書込みの間は、下書きを戻さない（タブと同じ）。書込みが終わってから選び直させる。
          if (
            restore &&
            isExclusiveDocumentLeaseActive({
              kind: "tree",
              id: sceneId,
              storage: "file",
            })
          ) {
            await awaitExclusiveDocumentLeaseReleased(
              { kind: "tree", id: sceneId, storage: "file" },
              abandoned.signal,
            );
            if (cancelled || abandoned.signal.aborted) return;
            return retryLoad();
          }
          // 選んでいる間に、他の面が版を進めていないか（通知の無い書込みも含め、今の版を読み直して確かめる）。
          // 保存済みを開くは、読んだ本文のままでは古いので読み直す。戻すは、今の版を下書きの版と比べる。
          const currentVersion = (await loadSceneFull(sceneId)).version ?? 0;
          if (cancelled || abandoned.signal.aborted) return;
          if (!restore && currentVersion !== (full.version ?? 0))
            return retryLoad();
          if (restore) {
            choiceVersion = currentVersion;
            const draftBeats = retainedDraft.base.beats;
            if (draftBeats) {
              // 列は本文が入った後に置く（本文が入らなければ、列だけ替わらないように）。
              restoredBeats = mergeRestoredBeats(
                draftBeats.list,
                draftBeats.readDoc,
                shownBeats,
                useUnplacedBeatsStore.getState().getBeats(sceneId),
              );
            }
            // 下書きと止めた保存は、保存の予約が入った後に外す（途中で外れても下書きが残るように）。
            restoredDraft = retainedDraft;
          } else {
            resolveRetiringEditorSave(
              documentKey,
              retainedDraft.instanceId,
              true,
            );
          }
        }
        const parsed: JSONContent = restoredDraft
          ? (restoredDraft.prosemirror as JSONContent)
          : blankIfEmptyDoc(
              content && content !== "{}" ? JSON.parse(content) : "",
            );
        // errorOnInvalidContent: スキーマ未知ノードを TipTap の silent
        // fallback (console.warn + 空 doc) に流さず throw させる。silent に
        // 流すと次の autosave が空 doc を DB に書き戻して本文が消える。
        editor!.commands.setContent(parsed, {
          emitUpdate: false,
          errorOnInvalidContent: true,
        });
        if (restoredDraft) {
          // 戻した本文を入れてから保存の予約が入るまでは、本文を替える外からの保存を受けない（下の受け口）。
          restoreVersionRef.current = choiceVersion ?? sceneVersionRef.current;
          sceneVersionRef.current = restoredDraft.base.version;
          if (restoredBeats) {
            useUnplacedBeatsStore
              .getState()
              .setBeats(sceneId, restoredBeats, "load");
          }
        }
        recordShownForeshadowMarks(editor!);
        // 戻した下書きで、保存の前に消した印は次の保存で伝える（タブの戻しと同じ）。
        if (restoredDraft?.base.removedForeshadowMarks)
          carryRemovedForeshadowMarks(
            editor!,
            restoredDraft.base.removedForeshadowMarks,
          );
        fillPlacedBeatPreview(sceneId, parsed);
        debugLog.info(
          "LinearSceneBlock",
          `load ${sceneId.slice(0, 8)}`,
          JSON.stringify({
            dbLen: content.length,
            docLen: getDocText(editor!.state.doc).length,
            fileBacked: isFileBacked,
          }),
        );
      } catch (e) {
        if (!cancelled) {
          loadedDocumentKeyRef.current = null;
          loadFailedRef.current = true;
          sceneBodyBaselineRef.current = null;
          publishLoadReady(false);
          setIsLoading(false);
          debugLog.error(
            "LinearSceneBlock",
            `load failed ${sceneId.slice(0, 8)}`,
            errorDetail(e),
          );
          toast.error(i18next.t("sceneLoad.failed", { reason: rootCause(e) }));
        }
        return;
      } finally {
        finishExternalUpdate();
      }

      const count = countSceneBodyCharsForDisplay(editor!.state.doc);
      setCharCount(count);
      setIsLoading(false);
      wasEmptyRef.current = getDocText(editor!.state.doc).length === 0;
      useTreeStore.getState().setCharCount(sceneId, count);

      // Load authorship spans. This sidecar is optional: failure must not leave
      // a successfully loaded body permanently read-only.
      try {
        const spans = await loadAuthorshipSpans(sceneId);
        const applyAuthorship =
          !cancelled &&
          // 戻した下書きには、保存済み本文の帰属の位置を当てない（下書きの字は、下書きのまま）。
          !restoredDraft &&
          prepareAuthorshipFallback(editor!.state.doc, spans);
        if (applyAuthorship) {
          const finishExternalUpdate = beginApplyingExternalUpdate();
          try {
            runProgrammaticProjectionUpdate(() => {
              editor!.commands.command(({ tr }) => {
                tr.setMeta("programmaticInsert", true);
                applyAuthorship(tr);
                return true;
              });
            });
          } finally {
            finishExternalUpdate();
          }
        }
      } catch (error) {
        if (!cancelled) {
          debugLog.error(
            "LinearSceneBlock",
            `load authorship failed ${sceneId.slice(0, 8)}`,
            errorDetail(error),
          );
        }
      }

      if (!cancelled) {
        resetEditorHistory(editor!.view);
        // 再表示の前の未保存のビートは、共有の置き場が持っている。
        const unreadable = getUnreadableBeatBasis(sceneId);
        if (unreadable && sceneBodyBaselineRef.current) {
          sceneBodyBaselineRef.current.shownDoc = editor!.state.doc;
        }
        isDirtyRef.current =
          !!restoredDraft || hasUnsavedUnreadableBeats(sceneId);
        useEditorSessionStore
          .getState()
          .setDocumentDirty(
            documentKey,
            isDirtyRef.current,
            editorInstanceIdRef.current,
          );
        if (restoredDraft) {
          // 戻した本文は、保存されるまで未保存のまま。保存の予約が入った時だけ、下書きと止めた保存を外す。
          if (scheduleRef.current()) {
            clearRetainedEditorRecoveryDraft(
              documentKey,
              restoredDraft.instanceId,
            );
            resolveRetiringEditorSave(documentKey, restoredDraft.instanceId);
          }
          // 読んだ版が下書きの版と違えば、戻した本文は保存できない。タブと同じく、競合の帯で選ばせる。
          const liveVersion = restoreVersionRef.current;
          restoreVersionRef.current = null;
          if (
            liveVersion !== null &&
            restoredDraft.base.version !== liveVersion
          ) {
            notifySameRendererDocumentWrite(documentKey, {
              domain: documentKey.kind,
              opType: `${documentKey.kind}.update`,
            });
          }
        } else {
          heldBeforeRead?.release();
        }
        // Re-enable input only after authorship application and history/dirty
        // reset. Earlier publication creates a window where user edits are
        // later cleared as if they belonged to document hydration.
        retainScopeRef.current = draftScope(currentProjectId);
        loadFailedRef.current = false;
        loadedDocumentKeyRef.current = encodeDocumentKey(documentKey);
        loadedTimelapseDescriptorRef.current = createLoadedTimelapseDescriptor(
          loadProjectId,
          {
            kind: "tree",
            id: sceneId,
            nodeType: treeNodeType,
            storage: isFileBacked ? "file" : "database",
            loadedVersion: sceneVersionRef.current,
          },
        );
        setLoadedProjectId(loadProjectId);
        setLoadedInputProjectionKey(inputTargetProjectionKey);
        publishLoadReady(true);
        beatLoad?.onUnsaved(() => markUnsaved("keep"));
      }
    }

    void load().finally(() => {
      if (!cancelled) beatLoad?.finish();
    });
    return () => {
      cancelled = true;
      abandoned.abort();
      beatLoad?.cancel();
    };
  }, [
    beginBeatLoad,
    sceneId,
    editor,
    cancel,
    markUnsaved,
    isFileBacked,
    externalReloadNonce,
    saveFinishedNonce,
    documentKey,
    inputTargetProjectionKey,
    publishLoadReady,
    beginApplyingExternalUpdate,
    runProgrammaticProjectionUpdate,
    currentProjectId,
    treeNodeType,
  ]);

  // Report block-axis size changes. contentBoxSize is logical (resolved
  // against the element's writing-mode), so the same code measures height
  // when horizontal and width when vertical — matching the placeholder's
  // blockSize style.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const size = entry.contentBoxSize?.[0];
        onHeightChange(
          sceneId,
          size ? size.blockSize : entry.contentRect.height,
        );
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [sceneId, onHeightChange]);

  // 一次メトリクスは PROJECT 言語で決める (en=語数 / それ以外=文字数)。
  // tree 同期する charCount は常に文字数のまま。語数は表示時に live doc から導出
  // (charCount を本文変化の proxy として再計算; ja では算出しない)。
  const primaryUnit = primaryCountUnit(lang);
  // charCount (debounce で更新される文字数) を本文変化の proxy 兼空判定に使う:
  // 空 doc は語数 0 で countWords をスキップでき、charCount 変化で再計算が走る。
  const wordCount = useMemo(
    () =>
      primaryUnit === "word" && editor && charCount > 0
        ? countWords(getSceneBodyTextForDisplay(editor.state.doc), lang)
        : 0,
    [primaryUnit, lang, editor, charCount],
  );
  const primaryCount = primaryUnit === "word" ? wordCount : charCount;
  const primaryUnitLabel = i18next.t(countUnitLabelKey(primaryUnit));

  return (
    <div
      ref={containerRef}
      data-editor-target-document-id={sceneId}
      data-editor-target-document-kind="tree"
      data-editor-target-document-key={encodeDocumentKey(documentKey)}
      data-editor-target-projection-key={inputTargetProjectionKey}
      data-editor-loaded-document-id={loadReady ? sceneId : ""}
      data-editor-loaded-document-key={
        loadReady ? encodeDocumentKey(documentKey) : ""
      }
      data-editor-loaded-document-kind={loadReady ? "tree" : ""}
      data-editor-loaded-projection-key={loadedInputProjectionKey}
      data-editor-document-loading={isLoading ? "true" : "false"}
      data-editor-input-authority="linear"
      data-editor-input-group="none"
      data-editor-input-scope-key={inputScopeKey}
      data-editor-loaded-scope-key={
        loadReady && loadedInputProjectionKey === inputTargetProjectionKey
          ? inputScopeKey
          : ""
      }
      data-editor-input-foreground={isActive ? "true" : "false"}
    >
      {draftChoice}
      {/* 外部 write conflict の解決 UI (タブモードは EditorPane が表示)。
          conflict が無ければ null を返すだけ。Reload は reloadNonce 経由で
          上の load effect に届く。 */}
      <ExternalEditConflictBanner
        nodeId={sceneId}
        documentKey={documentKey}
        editorInstanceId={editorInstanceIdRef.current}
        isScene={treeNodeType === "scene"}
        onKeepMine={handleKeepExternalEdit}
        onReload={handleReloadExternalEdit}
      />
      <div
        className={cn(
          editorSettings.showLineNumbers && "editor-line-numbers",
          editorSettings.showInvisibles && "editor-show-invisibles",
          isEnglish && "editor-en-typography",
        )}
        style={buildEditorContentStyle(editorSettings)}
        // contenteditable は spellcheck 属性を祖先から継承する
        spellCheck={editorSettings.spellCheck}
      >
        {title && (
          <div
            className="mb-4 border-b border-border/40 pb-3"
            style={{
              fontSize: `${Math.round(editorSettings.fontSize * 1.4)}px`,
            }}
          >
            <div className="select-none font-semibold text-content-foreground/60">
              {title}
            </div>
          </div>
        )}
        <div
          className="relative"
          style={isLoading ? { blockSize: placeholderHeight } : undefined}
        >
          {isLoading && (
            <div className="absolute inset-0 z-10 overflow-hidden bg-content-background">
              <EditorContentSkeleton />
            </div>
          )}
          <div className={cn(isLoading && "invisible")}>
            <div
              data-linear-beat-display={editorSettings.linearBeatDisplay}
              className={
                filterSource ? `attribution-filter-${filterSource}` : ""
              }
            >
              <EditorStickySurface
                editor={editor}
                documentKey={documentKey}
                projectId={currentProjectId}
                fontSize={editorSettings.fontSize}
                verticalMode={editorSettings.verticalMode}
                visible={editorSettings.showStickies}
              >
                <EditorContent editor={editor} />
              </EditorStickySurface>
            </div>
            <div className="mt-2 text-right text-xs text-muted-foreground/50">
              {primaryCount.toLocaleString()} {primaryUnitLabel}
            </div>
          </div>
        </div>
      </div>
      {/* 引数入力パレットは fixed overlay。開いている owner ブロックだけが
          マウントする (画面内で 1 個)。isActive ではなく paletteOpen でゲート
          するのは、モーダル表示中のスクロールで active が切り替わっても
          入力中のパレットが消えないようにするため。 */}
      {editor && inlineAi.paletteOpen && (
        <Suspense fallback={null}>
          <InlineAIPalette
            editor={editor}
            open
            preselectedCommand={inlineAi.paletteCommand}
            onClose={inlineAi.closePalette}
            onSubmit={inlineAi.submitPalette}
          />
        </Suspense>
      )}
      {/* diff の Accept/Reject/Retry ツールバー。owner ブロックだけがマウント
          する (画面に 1 個・keydown も 1 本)。可視性は status で自前にゲートする。 */}
      {inlineAi.isOwner && (
        <InlineAIToolbar
          onAccept={inlineAi.onAccept}
          onReject={inlineAi.onReject}
          onRetry={inlineAi.onRetry}
          anchorRef={containerRef}
          isOwner={inlineAi.isOwner}
        />
      )}
    </div>
  );
}
