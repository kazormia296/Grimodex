import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
} from "react";
import { useTranslation } from "react-i18next";
import type { useEditor } from "@tiptap/react";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { isFileBackedNode } from "@/features/external-mount/externalRootStore";
import { Toolbar } from "@/features/editor/Toolbar";
import type { ToolbarActions } from "@/features/editor/Toolbar";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  applyPendingForeshadowRefresh,
  installCompositionIdleListener,
} from "@/features/editor/pendingForeshadowRefresh";
import type {
  CodexMentionPopupState,
  MentionItem,
  MentionRole,
} from "@/features/codex/CodexMentionExtension";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { useCodexHighlightStore } from "@/features/editor/codexHighlightStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { buildInlineAiContextForSend } from "@/features/editor/inlineAi/inlineAiContext";
import {
  captureEditorSendSnapshot,
  isEditorSendSnapshotCurrent,
  requestAttentionIfInlineAiBusy,
  requestInlineAiAttention,
  sendWhenFresh,
} from "@/features/editor/inlineAi/sendWhenFresh";
import {
  getCurrentProjectId,
  getCurrentProjectLanguage,
} from "@/features/project/projectStore";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import { useEditorDocumentSession } from "@/features/editor/document/useEditorDocumentSession";
import { registerStandaloneKeepMine } from "@/features/editor/standaloneKeepMine";
import {
  createEditorInstanceId,
  documentKeyForEditor,
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import {
  createEditorInputScopeKey,
  markEditorInputReady,
  type EditorInputAuthority,
  type EditorInputScopeKey,
} from "@/features/editor/editorInputReady";
import { createRevision } from "@/features/revision/api";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import { useRevisionStore } from "@/features/revision/revisionStore";
import { useEditorStore } from "@/features/editor/editorStore";
import { useInsertHighlight } from "@/features/editor/InsertHighlight";
import { useGhostPreview } from "@/features/editor/useGhostPreview";
import { useCodexHighlight } from "@/features/editor/useCodexHighlight";
import { useAttribution } from "@/features/attribution/useAttribution";
import { useAttributionStore } from "@/features/attribution/attributionStore";
import { useLayoutStore } from "@/features/layout/layoutStore";
import { useCursorOverlay } from "@/features/editor/useCursorOverlay";
import { useImeDiagnostics } from "@/features/editor/useImeDiagnostics";
import { useCharacterFade } from "@/features/editor/useCharacterFade";
import { useTateChuYoko } from "@/features/editor/useTateChuYoko";
import { useShowInvisibles } from "@/features/editor/useShowInvisibles";
import { useCodexCompletion } from "@/features/editor/codexCompletion/useCodexCompletion";
import { useEditorViewReady } from "@/features/editor/useEditorViewReady";
import { isEditorViewReady } from "@/features/editor/isEditorViewReady";
import { isInlineAiSaveBlocked } from "@/features/editor/editorEventPolicy";
import { type LoadedTimelapseDescriptor } from "@/features/editor/sceneEditorTransactionPipeline";
import { useCursorSettingsStore } from "@/features/editor/cursorSettingsStore";
import { useEditorSettings } from "@/features/settings/hooks/useEditorSettings";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useAnnotationStore } from "@/features/post-effect/annotationStore";
import { isLiveReaderAnnotation } from "@/features/post-effect/liveReaderAnnotation";
import { useFocusMode } from "@/features/editor/useFocusMode";
import { gutterReserveInlineSize } from "@/features/editor/GutterMarksPlugin";
import {
  useTypewriterScroll,
  computeTypewriterScrollTop,
  computeTypewriterScrollLeft,
  verticalColumnCenterX,
} from "@/features/editor/useTypewriterScroll";
import {
  rollbackInlineAiSession,
  useInlineAiDiff,
} from "@/features/editor/inlineAi/useInlineAiDiff";
import { useAgentProseStaging } from "@/features/editor/inlineAi/useAgentProseStaging";
import {
  buildSystemPrompt as buildInlineSystemPrompt,
  buildUserPrompt as buildInlineUserPrompt,
} from "@/features/editor/inlineAi/inlineAiApi";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import {
  isSceneDisplayedInGroup,
  registerEditorDocument,
} from "@/features/editor/inlineAi/editorDocumentRegistry";
import {
  areSplitInlineAiDocumentsEqual,
  needsSplitInlineAiPreparation,
  notifySplitInlineAiFailure,
} from "@/features/editor/inlineAi/prepareSplitInlineAi";
import { isInlineAiPeerLocked } from "@/features/editor/inlineAi/inlineAiPeerGuard";
import type { InlineAiCommand } from "@/features/editor/inlineAi/inlineAiTypes";
import { resolvePhoneEditorGroup } from "@/features/editor/phoneEditorGroup";
import { useTabStore } from "@/features/editor/tabStore";
import { useRequestedEditorFocus } from "@/features/editor/useRequestedEditorFocus";
import { createSplitLineage } from "./document/splitLineage";
import { shouldPromptSynopsis } from "@/features/editor/synopsisSuggestion";
import { useSynopsisSuggestionStore } from "@/features/editor/synopsisSuggestionStore";
import { useLinter } from "@/features/lint/useLinter";
import { useForeshadowNavStore } from "@/features/foreshadow/foreshadowNavStore";
import { findChunkInDoc } from "@/features/semantic-search/findChunkInDoc";
import { usePendingSemanticJump } from "@/features/semantic-search/usePendingSemanticJump";
import { markStart, markEnd, recordMark } from "@/lib/perfLog";
import type { SceneStatus } from "@/features/tree/treeStore";
import type { GroupIndex, TabContentType } from "@/features/editor/tabStore";
import { useParagraphReorderOverlay } from "@/features/editor/reorder/useParagraphReorderOverlay";
import { useBeatDragDrop } from "@/features/editor/useBeatDragDrop";
import { useEditorKeyboard } from "@/features/editor/useEditorKeyboard";
import { useTrashBinCapture } from "@/features/editor/useTrashBinCapture";
import { useDropTarget } from "@/features/trash-bin/useDropTarget";
import {
  getFocusedEditor,
  useFocusedContentEditorStore,
} from "@/store/focusedContentEditorStore";
import type { TrashOrigin } from "@/features/trash-bin/types";
import { useLicenseEditableSync } from "@/features/license/useLicenseEditableSync";
import { EditorPaneRibbon } from "@/features/editor/EditorPaneRibbon";
import { EditorPaneViewport } from "@/features/editor/EditorPaneViewport";
import { EditorPaneStatusBar } from "@/features/editor/EditorPaneStatusBar";
import { SceneMetaPanel } from "@/features/editor/SceneMetaPanel";
import { PhoneSceneMetaSheet } from "@/features/editor/PhoneSceneMetaSheet";
import {
  EditorPaneOverlays,
  type AbInlineState,
} from "@/features/editor/EditorPaneOverlays";
import { useWorkspaceViewportProfile } from "@/runtime/workspaceViewportContext";
import { useCompactNavigationStore } from "@/features/layout/adaptive/compactNavigationStore";
import { guardInlineAiPending } from "@/features/editor/inlineAi/pendingGuard";
import { useNir1EvidenceNavigation } from "@/features/related-scenes/useNir1EvidenceNavigation";
import {
  AlreadyNotifiedSaveError,
  INLINE_AI_SAVE_BLOCKED_MESSAGE,
} from "@/features/editor/document/saveErrors";
import { useEditorPaneSave } from "./useEditorPaneSave";
import { useEditorPaneTipTap } from "./useEditorPaneTipTap";
import {
  useEditorPaneDocumentLoad,
  type EditorCursorState,
} from "./useEditorPaneDocumentLoad";
import { useEditorPaneLiveSync } from "./useEditorPaneLiveSync";
import { useEditorPaneTitle } from "./useEditorPaneTitle";

/** Read the vertical-mode flag at call time — scroll save/restore runs inside
 *  async effects and editor callbacks where a captured value could be stale. */
function isVerticalModeNow(): boolean {
  return useSettingsStore.getState().getBoolean("editor.verticalMode", false);
}

interface EditorPaneProps {
  nodeId: string;
  contentType: TabContentType;
  groupIndex: GroupIndex;
  onFocus: () => void;
  /**
   * tabStore の overridePhaseId 経路を bypass して直接 phase を指定する。
   * Codex パネル wide mode のように tabStore に対応タブを持たない standalone mount 用。
   * undefined のときは従来通り tabStore から取得する。
   */
  phaseIdOverride?: string | null;
  /**
   * Only SceneEditor supplies workspace authority. Other mounts (for example
   * the Codex management panel) are standalone and must never release the
   * foreground workspace load gate.
   */
  inputProjectionAuthority?: EditorInputAuthority;
  inputProjectionScopeKey?: EditorInputScopeKey;
  /** True only for the group actually projected as the foreground editor. */
  isForegroundInputProjection?: boolean;
  /**
   * 外部要因による read-only（マルチウインドウの advisory lock で別窓が同一 entry を
   * 編集中など）。ライセンス read-only と OR して editable を一元制御する。
   * 既定 false（通常のシーン編集経路は不変）。
   */
  readOnly?: boolean;
}

/**
 * A single TipTap editor pane.
 * Used as-is for the primary group, and duplicated for the secondary group.
 * When the same nodeId is open in both groups, edits propagate via sceneContentStore.
 * Supports both scene/note content (Markdown via Tauri) and codex entry content (ProseMirror JSON via DB).
 */

export function useClosePhoneReorderOverlay({
  phoneWorkspace,
  open,
  closeOverlay,
}: {
  phoneWorkspace: boolean;
  open: boolean;
  closeOverlay: () => void;
}) {
  useEffect(() => {
    if (phoneWorkspace && open) closeOverlay();
  }, [closeOverlay, open, phoneWorkspace]);
}

export function EditorPane({
  nodeId,
  contentType,
  groupIndex,
  onFocus,
  phaseIdOverride,
  inputProjectionAuthority = "standalone",
  inputProjectionScopeKey,
  isForegroundInputProjection = false,
  readOnly = false,
}: EditorPaneProps) {
  const __perfStart = performance.now();
  const { t } = useTranslation();
  const isCodexMode = contentType === "codex";
  const isSnippetMode = contentType === "snippet";
  const isChronicleEventMode = contentType === "chronicle_event";
  // DB-backed entry rather than a tree scene/note. Codex/Snippet/Chronicle-event
  // tabs share the "not a scene" behavior (no revisions, synopsis, beats, tree
  // sync, scene-meta panel, authorship/foreshadow anchor loads, …).
  const isEntryMode = isCodexMode || isSnippetMode || isChronicleEventMode;
  // Chronicle event tabs: title is loaded on demand (events have no global store).
  const [chronicleEventTitle, setChronicleEventTitle] = useState("");
  const prevSceneIdRef = useRef(nodeId);
  const editorRef = useRef<ReturnType<typeof useEditor>>(null);
  const loadedTimelapseDescriptorRef = useRef<LoadedTimelapseDescriptor | null>(
    null,
  );
  // Per-scene editor state: cursor position + scroll (session-only, no persistence).
  // scrollOffset is the logical block-axis offset (scrollTop when horizontal,
  // -scrollLeft when vertical) — see editorLayout.getLogicalScrollOffset.
  const savedEditorStateRef = useRef<Map<string, EditorCursorState>>(new Map());
  // Pending cursor/scroll restore for lazy application on next editor focus.
  // Set when the scene switch was triggered from the Scenes panel (no focus steal).
  // Cleared either when consumed by onFocus or when a new scene starts loading.
  // scrollOffset=null は「無効（縦横トグルで軸が変わった等）— スクロールは
  // 復元しない」。0 を無効値に使うと onFocus 復元が先頭へのジャンプになる。
  const pendingCursorRestoreRef = useRef<EditorCursorState | null>(null);
  // count 系 state (charCount/beat) は EditorStatsFooter に分離済み。本体に
  // 置くとタイピング休止ごとの stat 更新で 2200 行ペイン全体が再レンダー
  // されるため、footer が editor の update イベントを自前購読して再計算する。
  const [isSceneContentLoading, setIsSceneContentLoading] = useState(true);
  const workspaceViewportProfile = useWorkspaceViewportProfile();
  const phoneWorkspace = workspaceViewportProfile === "phone";
  const zenMode = useCursorSettingsStore((s) => s.zenMode);
  const activeMobileSurface = useCompactNavigationStore(
    (state) => state.activeSurface,
  );
  const foregroundInputProjection =
    isForegroundInputProjection &&
    (!phoneWorkspace || activeMobileSurface === "editor");
  const effectiveInputScopeKey =
    inputProjectionScopeKey ??
    createEditorInputScopeKey({
      projectId: null,
      workspacePath: null,
      workspaceOpenRevision: 0,
    });
  const inlineAiProjectionStatus = useInlineAiStore((state) => state.status);
  const inlineAiProjectionOwnerGroup = useInlineAiStore(
    (state) => state.activeEditorGroup,
  );
  const inlineAiProjectionPending =
    inlineAiProjectionStatus === "generating" ||
    inlineAiProjectionStatus === "diffShown" ||
    inlineAiProjectionStatus === "error";
  const activeGroupIndex = useTabStore((state) => state.activeGroupIndex);
  const primaryActiveTabId = useTabStore((state) => state.activeTabId);
  const secondaryActiveTabId = useTabStore(
    (state) => state.secondaryActiveTabId,
  );
  const secondaryGroupOpen = useTabStore((state) => state.secondaryGroupOpen);
  const treeActiveSceneId = useTreeStore((state) => state.activeSceneId);
  const phoneEditorOwnerGroup = resolvePhoneEditorGroup(
    {
      activeTabId: primaryActiveTabId,
      secondaryActiveTabId,
      secondaryGroupOpen,
      activeGroupIndex,
    },
    treeActiveSceneId,
    inlineAiProjectionPending ? inlineAiProjectionOwnerGroup : null,
  );

  const activeNode = useTreeStore((s) =>
    isEntryMode ? null : s.nodes.find((n) => n.id === nodeId),
  );
  const isFileBacked = isFileBackedNode(activeNode?.sourceUri);
  const activeCodexEntry = useCodexStore((s) =>
    isCodexMode ? s.entries.find((e) => e.id === nodeId) : null,
  );
  const activeSnippetEntry = useSnippetStore((s) =>
    isSnippetMode ? s.entries.find((e) => e.id === nodeId) : null,
  );
  // Codex tabs: which phase's content to display/edit (set via openCodexTab)
  const tabStoreOverridePhaseId = useTabStore((s) => {
    const allTabs = groupIndex === 0 ? s.tabs : s.secondaryTabs;
    return allTabs.find((t) => t.nodeId === nodeId)?.overridePhaseId ?? null;
  });
  // standalone mount (Codex panel wide mode) では prop で直接渡される
  const overridePhaseId =
    phaseIdOverride !== undefined ? phaseIdOverride : tabStoreOverridePhaseId;
  // Phases for this codex entry (populated into store during load)
  const codexPhases = usePhaseStore((s) =>
    isCodexMode ? (s.phasesByEntry[nodeId] ?? null) : null,
  );
  // Content/summary edits do not require a full editor reload, but structural
  // changes can change the active write target at the same scene. Keep the
  // dependency narrow so create/delete/re-anchor reruns resolution without an
  // autosave feedback loop on every phase body update.
  const codexPhaseStructureKey =
    codexPhases === null
      ? "unloaded"
      : codexPhases
          .map(
            (phase) =>
              `${phase.id}\u0000${phase.anchorNodeId ?? ""}\u0000${phase.createdAt}`,
          )
          .join("\u0001");
  const phaseResolutionSceneId = useTreeStore((s) =>
    isCodexMode ? s.activeSceneId : null,
  );
  const phaseSceneTimeIndex = usePhaseStore((s) =>
    isCodexMode ? s.sceneTimeIndex : null,
  );
  const phaseResolutionMode = usePhaseStore((s) =>
    isCodexMode ? s.resolutionMode : null,
  );
  const activeStatus = (activeNode?.status ?? null) as SceneStatus | null;
  const focusedAnnotationId = useAnnotationStore((s) => s.focusedAnnotationId);

  const paneRef = useRef<HTMLDivElement>(null);
  const editorContainerRef = useRef<HTMLDivElement>(null);
  const editorInstanceIdRef = useRef(createEditorInstanceId("pane"));
  const [loadedDocumentKey, setLoadedDocumentKey] =
    useState<DocumentKey | null>(null);
  // Project authority is committed together with loadedDocumentKey.  Fence
  // admission must use this immutable loaded value, never the render-time
  // current Project (which may already point at a replacement workspace).
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  const [loadedInputProjectionKey, setLoadedInputProjectionKey] = useState("");
  const [loadedInputScopeKey, setLoadedInputScopeKey] = useState("");
  const loadedDocumentKeyRef = useRef<DocumentKey | null>(null);
  const setLoadedProjection = useCallback(
    (
      key: DocumentKey | null,
      projectId: string | null,
      projectionKey: string,
      scopeKey: string,
    ) => {
      loadedDocumentKeyRef.current = key;
      setLoadedDocumentKey(key);
      setLoadedProjectId(projectId);
      setLoadedInputProjectionKey(projectionKey);
      setLoadedInputScopeKey(scopeKey);
    },
    [],
  );
  const inputProjectionKeyRef = useRef("");
  const inputProjectionReadyRef = useRef(false);
  const editorWritableRef = useRef(false);
  const inlineAiProjection = useMemo(
    () => ({
      keyRef: inputProjectionKeyRef,
      readyRef: inputProjectionReadyRef,
      writableRef: editorWritableRef,
    }),
    [],
  );
  // Trash Bin drop target: scene-editor / codex-editor / snippet-editor。
  // ペインごとにユニーク id を振り、kind は contentType で決まる。
  const editorDropKind = isCodexMode
    ? "codex-editor"
    : isSnippetMode
      ? "snippet-editor"
      : "scene-editor";
  const editorDropId = `${editorDropKind}-${nodeId ?? "empty"}-${groupIndex}`;
  // useDropTarget の getEditor は遅延参照クロージャなので、宣言順で後ろの
  // editorRef.current を参照しても安全。
  const trashEditorDropRef = useDropTarget(editorDropId, editorDropKind, {
    getEditor: () =>
      editorWritableRef.current
        ? inputProjectionReadyRef.current
          ? editorRef.current
          : null
        : null,
  });
  const setPaneRef = useCallback(
    (el: HTMLDivElement | null) => {
      paneRef.current = el;
      trashEditorDropRef.current = el;
    },
    [trashEditorDropRef],
  );
  const canMutateBeats = useCallback(
    () => inputProjectionReadyRef.current && editorWritableRef.current,
    [],
  );
  const toolbarActionsRef = useRef<ToolbarActions | null>(null);
  const {
    sensors: beatSensors,
    collisionDetection: beatCollisionDetection,
    draggingBeat,
    onDragStart: handleBeatDragStart,
    onDragEnd: handleBeatDragEnd,
  } = useBeatDragDrop({
    editorRef,
    nodeId,
    canMutate: canMutateBeats,
    projectionKeyRef: inputProjectionKeyRef,
  });
  const [findOpen, setFindOpen] = useState(false);
  const [findShowReplace, setFindShowReplace] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [palettePreselect, setPalettePreselect] =
    useState<InlineAiCommand | null>(null);
  // A/B 比較 (③): インライン AI を 2 構成で並列生成して見比べるモーダル。
  const [abInline, setAbInlineState] = useState<AbInlineState | null>(null);
  const abInlineRef = useRef<AbInlineState | null>(null);
  const setAbInline = useCallback((next: AbInlineState | null) => {
    abInlineRef.current = next;
    setAbInlineState(next);
  }, []);
  useLayoutEffect(
    () => () => {
      abInlineRef.current = null;
    },
    [],
  );
  const [mentionPopup, setMentionPopupState] =
    useState<CodexMentionPopupState | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);

  // isDirty の同期ミラー。React state (isDirty) の tabStore への同期は
  // レンダー後 effect まで遅れるため、外部 flush (saveScene) の dirty ゲート
  // (dirtyGatedSaveHandler) は打鍵と同じ tick で更新されるこの ref を正とする。
  // 更新は setIsDirtyRef 経由に一本化してあり、両者は乖離しない。
  const documentSession = useEditorDocumentSession();
  const { mutationGate, isDirty, isSaving, loadedPhaseId, isDirtyRef } =
    documentSession;
  const activeLoadedDocumentKey =
    loadedDocumentKey?.id === nodeId ? loadedDocumentKey : null;
  // 分割の AI 差分の守り（もう片側の停止・版の防御・開始前の保存）の対象。
  // 場面と同じく tree の本文であるノートも含める。
  const sceneDocumentKey =
    (activeNode?.nodeType === "scene" || activeNode?.nodeType === "note") &&
    activeLoadedDocumentKey?.kind === "tree"
      ? activeLoadedDocumentKey
      : null;
  const usesSplitSceneInlineAi =
    inputProjectionAuthority === "workspace" && !phoneWorkspace && !zenMode;
  const documentTargetKey = useMemo<DocumentKey | null>(
    () =>
      isEntryMode
        ? activeLoadedDocumentKey
        : {
            kind: "tree",
            id: nodeId,
            storage: isFileBacked ? "file" : "database",
          },
    [activeLoadedDocumentKey, isEntryMode, isFileBacked, nodeId],
  );
  // Scene reload temporarily revokes the loaded save binding. Keep the exact
  // notification key stable through that window so one nonce cannot retrigger
  // the same canonical load.
  const activeDocumentStateKey = documentTargetKey
    ? externalDocumentStateKey(documentTargetKey)
    : null;
  const externalReloadNonce = useExternalWriteStore((state) =>
    activeDocumentStateKey
      ? (state.reloadNonce[activeDocumentStateKey] ?? 0)
      : 0,
  );
  const hasExternalConflict = useExternalWriteStore((state) =>
    activeDocumentStateKey
      ? state.conflicts.some(
          (conflict) =>
            externalDocumentStateKey(
              conflict.documentKey ?? conflict.sceneId,
            ) === activeDocumentStateKey,
        )
      : false,
  );
  const targetDocumentKind =
    contentType === "scene"
      ? "tree"
      : contentType === "chronicle_event"
        ? "chronicle-event"
        : contentType;
  const exactTargetDocumentKey = (() => {
    if (contentType === "codex") {
      if (overridePhaseId === "__base__") {
        return encodeDocumentKey(
          documentKeyForEditor("codex", nodeId, { phaseId: null }),
        );
      }
      if (overridePhaseId) {
        return encodeDocumentKey(
          documentKeyForEditor("codex", nodeId, {
            phaseId: overridePhaseId,
          }),
        );
      }
      // Auto phase resolution is canonical only after loading. The projection
      // token below still invalidates the old body when its scene/time context
      // changes.
      return "";
    }
    return encodeDocumentKey(
      documentKeyForEditor(contentType, nodeId, {
        storage: isFileBacked ? "file" : "database",
      }),
    );
  })();
  const inputTargetProjectionKey = JSON.stringify([
    effectiveInputScopeKey,
    contentType,
    nodeId,
    exactTargetDocumentKey || "auto",
    overridePhaseId ?? null,
    isCodexMode ? phaseResolutionSceneId : null,
    isCodexMode ? phaseResolutionMode : null,
    isCodexMode ? phaseSceneTimeIndex?.revision : null,
    isCodexMode ? codexPhaseStructureKey : null,
    externalReloadNonce,
  ]);
  const inputProjectionReady =
    !isSceneContentLoading &&
    activeLoadedDocumentKey !== null &&
    loadedInputProjectionKey === inputTargetProjectionKey &&
    loadedInputScopeKey === effectiveInputScopeKey;
  inputProjectionKeyRef.current = inputTargetProjectionKey;
  inputProjectionReadyRef.current = inputProjectionReady;
  const inlineAiProjectionKeySeenRef = useRef("");

  const saveSceneIdRef = useRef(nodeId);
  // 分割の相手の本文を含むかを判定する、本文の由来（document/splitLineage）。
  const [splitLineage] = useState(() =>
    createSplitLineage(editorInstanceIdRef.current),
  );
  // EditorStatsFooter が tree 同期時に fire 時点のロード済み id を読むための
  // stable getter（inline arrow だと footer の購読が毎レンダー再構築される）。
  const getStatsSceneId = useCallback(() => saveSceneIdRef.current, []);

  // Prevent feedback loop when applying external content sync.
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

  // Auto-draft: true when scene was empty at load time
  const wasEmptyRef = useRef(false);

  // Synopsis suggestion: track previous status to detect transitions (scene only)
  const prevStatusRef = useRef<SceneStatus | null>(activeStatus);
  useEffect(() => {
    if (isEntryMode) return;
    const prev = prevStatusRef.current;
    prevStatusRef.current = activeStatus;
    const synopsis = useTreeStore
      .getState()
      .nodes.find((n) => n.id === nodeId)?.synopsis;
    if (shouldPromptSynopsis(prev, activeStatus, synopsis)) {
      useSynopsisSuggestionStore.getState().propose(nodeId);
    }
  }, [activeStatus, nodeId, isEntryMode]);

  const editorSettings = useEditorSettings();
  const {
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
  } = useEditorPaneSave({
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
    autoSaveDelay: editorSettings.autoSaveDelay,
  });

  // Codex パネルの中央（standalone）は、詳細欄の帯の選択も受ける。
  useEffect(() => {
    if (phaseIdOverride === undefined || !activeLoadedDocumentKey) return;
    return registerStandaloneKeepMine(
      activeLoadedDocumentKey,
      handleKeepExternalEdit,
    );
  }, [activeLoadedDocumentKey, handleKeepExternalEdit, phaseIdOverride]);

  const filterSource = useAttributionStore((s) => s.filterSource);
  const showAttribution = useAttributionStore((s) => s.showAttribution);
  const aiRatio = useTreeStore((s) =>
    isCodexMode || isChronicleEventMode ? 0 : (s.aiRatios[nodeId] ?? 0),
  );
  const togglePanel = useLayoutStore((s) => s.togglePanel);

  const canEditCodexSemanticLink =
    contentType === "scene" &&
    activeNode?.nodeType === "scene" &&
    !isFileBacked &&
    !readOnly;
  const treeNodeType = activeNode?.nodeType === "note" ? "note" : "scene";

  const editor = useEditorPaneTipTap({
    documentSession,
    nodeId,
    contentType,
    groupIndex,
    onFocus,
    isFileBacked,
    editorRef,
    editorContainerRef,
    editorInstanceIdRef,
    loadedDocumentKeyRef,
    loadedTimelapseDescriptorRef,
    saveSceneIdRef,
    wasEmptyRef,
    pendingCursorRestoreRef,
    isVerticalModeNow,
    inputProjectionReadyRef,
    editorWritableRef,
    isApplyingExternalUpdate,
    isApplyingProgrammaticProjectionUpdate,
    splitLineage,
    schedule,
    setMentionPopupState,
    setMentionIndex,
  });

  const editorViewReady = useEditorViewReady(editor);
  const isLockedByPeerDiff = useInlineAiStore(
    (s) =>
      editor !== null &&
      sceneDocumentKey !== null &&
      isInlineAiPeerLocked(s, editor, encodeDocumentKey(sceneDocumentKey)),
  );
  useLayoutEffect(() => {
    if (!editor || !sceneDocumentKey) return;
    const encoded = encodeDocumentKey(sceneDocumentKey);
    return registerEditorDocument(
      editor,
      () =>
        inputProjectionReadyRef.current &&
        loadedDocumentKeyRef.current === sceneDocumentKey
          ? encoded
          : null,
      usesSplitSceneInlineAi
        ? () =>
            !useCursorSettingsStore.getState().zenMode &&
            isSceneDisplayedInGroup(
              sceneDocumentKey.id,
              groupIndex,
              useTabStore.getState(),
            )
        : undefined,
    );
  }, [editor, groupIndex, sceneDocumentKey, usesSplitSceneInlineAi]);
  // Preserve the historical variable name at the editor-admission boundary,
  // but make it the committed loaded key.  The render-time target above is
  // still used for external reload/conflict routing only.
  const documentLeaseKey = inputProjectionReady
    ? activeLoadedDocumentKey
    : null;
  const loadedFenceProjectId = inputProjectionReady ? loadedProjectId : null;
  const editorReadOnly = useLicenseEditableSync(
    editor,
    readOnly || !inputProjectionReady,
    documentLeaseKey,
    loadedFenceProjectId,
  );
  const editorWritable = inputProjectionReady && !editorReadOnly;
  editorWritableRef.current = editorWritable;
  /** Editor handle safe for PM view access (plugins, dom listeners, dispatch). */
  const mountedEditor =
    editorViewReady && isEditorViewReady(editor) ? editor : null;
  /** Mutating UI/global insertion may target only a successfully loaded body. */
  const loadedMountedEditor = inputProjectionReady ? mountedEditor : null;
  const writableMountedEditor = editorWritable ? loadedMountedEditor : null;
  useLayoutEffect(() => {
    const projectionChanged =
      inlineAiProjectionKeySeenRef.current !== "" &&
      inlineAiProjectionKeySeenRef.current !== inputTargetProjectionKey;
    inlineAiProjectionKeySeenRef.current = inputTargetProjectionKey;
    if (!projectionChanged && inputProjectionReady && editorWritable) return;

    const ai = useInlineAiStore.getState();
    if (ai.activeEditor === editor && ai.status !== "idle") {
      rollbackInlineAiSession(editor, inlineAiProjection, ai.sessionId);
    }
    setAbInline(null);
    setPaletteOpen(false);
    setPalettePreselect(null);
  }, [
    editor,
    editorWritable,
    inlineAiProjection,
    inputProjectionReady,
    inputTargetProjectionKey,
    setAbInline,
  ]);
  const inputReadyMarkedDocumentRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      !foregroundInputProjection ||
      !activeLoadedDocumentKey ||
      loadedInputProjectionKey !== inputTargetProjectionKey ||
      loadedInputScopeKey !== effectiveInputScopeKey ||
      !writableMountedEditor ||
      editorReadOnly ||
      isSceneContentLoading
    ) {
      if (
        !foregroundInputProjection ||
        !activeLoadedDocumentKey ||
        loadedInputProjectionKey !== inputTargetProjectionKey ||
        loadedInputScopeKey !== effectiveInputScopeKey
      ) {
        inputReadyMarkedDocumentRef.current = null;
      }
      return;
    }

    const markKey = `${encodeDocumentKey(
      activeLoadedDocumentKey,
    )}:${inputProjectionAuthority}:${groupIndex}:${effectiveInputScopeKey}:${inputTargetProjectionKey}`;
    if (inputReadyMarkedDocumentRef.current === markKey) return;

    // useLicenseEditableSync is declared immediately above this effect. Wait a
    // frame so its editable synchronization and this canonical body commit are
    // both reflected in the mounted ProseMirror DOM before publishing ready.
    const frame = requestAnimationFrame(() => {
      if (
        writableMountedEditor.isDestroyed ||
        inputReadyMarkedDocumentRef.current === markKey
      ) {
        return;
      }
      if (
        markEditorInputReady(
          activeLoadedDocumentKey,
          writableMountedEditor.view.dom,
          writableMountedEditor.isEditable,
          {
            authority: inputProjectionAuthority,
            groupIndex,
            foreground: foregroundInputProjection,
            scopeKey: effectiveInputScopeKey,
          },
        )
      ) {
        inputReadyMarkedDocumentRef.current = markKey;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [
    activeLoadedDocumentKey,
    editorReadOnly,
    effectiveInputScopeKey,
    foregroundInputProjection,
    groupIndex,
    inputProjectionAuthority,
    inputTargetProjectionKey,
    isSceneContentLoading,
    loadedInputProjectionKey,
    loadedInputScopeKey,
    writableMountedEditor,
  ]);
  /** DB-native-only features (authorship, inline AI) — not on file-backed scenes. */
  const dbNativeEditor =
    writableMountedEditor && !isFileBacked ? writableMountedEditor : null;

  const paragraphReorder = useParagraphReorderOverlay(
    dbNativeEditor,
    readOnly || isEntryMode,
  );
  useClosePhoneReorderOverlay({
    phoneWorkspace,
    open: paragraphReorder.open,
    closeOverlay: paragraphReorder.closeOverlay,
  });
  const projectLanguage = getCurrentProjectLanguage();
  const bunsetsuAvailable = !(projectLanguage ?? "ja")
    .toLowerCase()
    .startsWith("en");
  const phraseAvailable = (projectLanguage ?? "ja")
    .toLowerCase()
    .startsWith("en");
  const wordAvailable = phraseAvailable;

  editorRef.current = editor;

  // B3: owner エディタ unmount 時の安全網。通常の離脱は pendingGuard が unmount
  // 自体を止めるが、レイアウト remount 等でこのペインの editor が破棄される際、
  // このエディタが所有する未確定 inline-AI セッションが残っていれば reset する
  // (stale な activeEditor / generatedRange が別 doc に幽霊 diff を出し、Accept/
  // Reject が別シーンを壊すのを防ぐ)。reset は editor に触れないので破棄順に依存
  // せず安全 (useLinearInlineAi の cleanup と同契約)。
  useLayoutEffect(() => {
    if (
      (!inputProjectionReady || !editorWritable) &&
      getFocusedEditor() === editorRef.current
    ) {
      useFocusedContentEditorStore.getState().setCurrent(null, null);
    }
  }, [editorWritable, inputProjectionReady]);
  useEffect(() => {
    return () => {
      const ai = useInlineAiStore.getState();
      if (ai.status !== "idle" && ai.activeEditor === editor) {
        rollbackInlineAiSession(editor, inlineAiProjection, ai.sessionId);
      }
    };
    // nodeId も依存に含める: EditorPane は activeTabId 変更で remount せず同じ
    // editor インスタンスに別 doc をロードしうる。通常はナビゲーションガードが
    // pending 中の nodeId 変更を止めるが、万一すり抜けても stale な activeEditor /
    // generatedRange を残さないよう、doc swap 時にも owner セッションを畳む。
  }, [editor, inlineAiProjection, nodeId]);

  // Wrap view.dispatch to time the full TipTap dispatch cycle: state.apply +
  // plugin.appendTransactions + view.updateState (DOM patching) + listeners.
  // This is the only way to attribute longtasks whose work happens entirely
  // inside the TipTap pipeline (decorations diff, NodeView updates, DOM
  // mutations) — none of which our per-plugin marks reach.
  useEffect(() => {
    if (!isEditorViewReady(mountedEditor)) return;
    const view = mountedEditor.view;
    const original = view.dispatch.bind(view);
    const originalUpdateState = view.updateState;
    view.updateState = (state) => {
      markStart("editor.viewUpdateState");
      try {
        originalUpdateState.call(view, state);
      } finally {
        markEnd("editor.viewUpdateState");
      }
    };
    let depth = 0;
    view.dispatch = function patched(...args) {
      // Re-entrant dispatch (plugin appendTransaction during plugin apply etc.)
      // — only mark the outermost call, otherwise nested marks confuse the
      // duration buffer.
      if (depth === 0) markStart("editor.viewDispatch");
      depth++;
      try {
        return original(...args);
      } finally {
        depth--;
        if (depth === 0) markEnd("editor.viewDispatch");
      }
    };
    return () => {
      view.dispatch = original;
      view.updateState = originalUpdateState;
    };
  }, [mountedEditor]);

  // Register the primary editor in global store (for ChatPanel inserts).
  // Standalone mounts (Codex panel wide mode, identified by phaseIdOverride)
  // are NOT the primary scene editor and must not claim this slot — otherwise
  // two groupIndex=0 panes fight over it and chat inserts misroute.
  const setGlobalEditor = useEditorStore((s) => s.setEditor);
  useLayoutEffect(() => {
    if (groupIndex !== 0 || phaseIdOverride !== undefined) return;
    if (writableMountedEditor) {
      setGlobalEditor(loadedMountedEditor);
    } else {
      setGlobalEditor(null);
    }
    return () => setGlobalEditor(null);
  }, [
    loadedMountedEditor,
    writableMountedEditor,
    setGlobalEditor,
    groupIndex,
    phaseIdOverride,
  ]);
  useEffect(() => {
    return () => {
      if (getFocusedEditor() === editor) {
        useFocusedContentEditorStore.getState().setCurrent(null, null);
      }
    };
  }, [editor]);

  // Linter — scene-only, primary group only.
  const lintSceneId = groupIndex === 0 && !isEntryMode ? nodeId : null;
  useLinter(mountedEditor, lintSceneId, getCurrentProjectId());
  const navigationSceneId =
    !isEntryMode &&
    (phoneWorkspace
      ? treeActiveSceneId === nodeId && phoneEditorOwnerGroup === groupIndex
      : groupIndex === 0)
      ? nodeId
      : null;

  // ゴミ箱キャプチャ。Snippet / Chronicle event タブは origin = null で skip、
  // Scene/Codex は対応する種別で記録する。
  const trashOrigin: TrashOrigin | null =
    isSnippetMode || isChronicleEventMode
      ? null
      : nodeId
        ? { kind: isCodexMode ? "codex" : "scene", id: nodeId }
        : null;
  useTrashBinCapture(mountedEditor, trashOrigin);

  // 同シーン内の伏線ジャンプ要求を処理する。
  // クロスシーンは switchScene の consumeJump に任せる（タイミング統一のため）。
  useEffect(() => {
    if (!editor || !navigationSceneId || isSceneContentLoading) return;
    const consumePendingJump = () => {
      const jump = useForeshadowNavStore.getState().pendingJump;
      if (!jump || jump.sceneId !== navigationSceneId) return;
      if (prevSceneIdRef.current !== navigationSceneId) return;
      const consumed = useForeshadowNavStore
        .getState()
        .consumeJump(navigationSceneId);
      if (!consumed) return;
      pendingCursorRestoreRef.current = null;
      const docSize = editor.state.doc.content.size;
      if (consumed.toPos > docSize) {
        editor.chain().focus().scrollIntoView().run();
        return;
      }
      editor
        .chain()
        .focus()
        .setTextSelection({ from: consumed.fromPos, to: consumed.toPos })
        .scrollIntoView()
        .run();
    };
    consumePendingJump();
    const unsubscribe = useForeshadowNavStore.subscribe((state, prev) => {
      const jump = state.pendingJump;
      if (!jump || jump === prev.pendingJump) return;
      consumePendingJump();
    });
    return unsubscribe;
  }, [editor, isSceneContentLoading, navigationSceneId]);

  // 同シーン内のセマンティック検索結果ジャンプ要求を処理する。phone では
  // hidden 済みの secondary が owner になった時も、既存 pending を拾う。
  const applySemanticJump = useCallback(
    (consumed: { chunkText: string }) => {
      if (!editor) return;
      pendingCursorRestoreRef.current = null;
      const range = findChunkInDoc(editor.state.doc, consumed.chunkText);
      if (!range) {
        editor.chain().focus().run();
        return;
      }
      const docSize = editor.state.doc.content.size;
      const from = Math.min(range.from, Math.max(0, docSize - 1));
      const to = Math.min(range.to, Math.max(0, docSize - 1));
      editor
        .chain()
        .focus()
        .setTextSelection({ from, to })
        .scrollIntoView()
        .run();
    },
    [editor],
  );
  usePendingSemanticJump({
    sceneId: navigationSceneId,
    ready:
      Boolean(editor) &&
      !isSceneContentLoading &&
      prevSceneIdRef.current === navigationSceneId,
    applyJump: applySemanticJump,
  });
  useNir1EvidenceNavigation({
    editor,
    sceneId: navigationSceneId,
    ready:
      Boolean(editor) &&
      !isSceneContentLoading &&
      prevSceneIdRef.current === navigationSceneId,
    captureState: () => {
      const currentEditor = editorRef.current;
      const key = loadedDocumentKeyRef.current;
      if (!currentEditor || currentEditor.isDestroyed || !key) return null;
      return {
        editor: currentEditor,
        documentKey: encodeDocumentKey(key),
        loadToken: key,
        saveSnapshot: mutationGate.captureSave(),
        isDirty: isDirtyRef.current,
      };
    },
    beforeSelection: () => {
      pendingCursorRestoreRef.current = null;
    },
  });

  const focusLoadedEditor = useCallback(() => {
    editorRef.current?.chain().focus().run();
  }, []);
  useRequestedEditorFocus({
    groupIndex,
    ready:
      !isSceneContentLoading &&
      prevSceneIdRef.current === nodeId &&
      (!phoneWorkspace ||
        (treeActiveSceneId === nodeId && phoneEditorOwnerGroup === groupIndex)),
    focus: focusLoadedEditor,
  });

  // Scroll editor to annotation mark when panel item is focused
  useEffect(() => {
    if (!focusedAnnotationId || !editorContainerRef.current) return;
    const el = editorContainerRef.current.querySelector(
      `[data-pe-ann-id="${CSS.escape(focusedAnnotationId)}"]`,
    );
    if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [focusedAnnotationId]);

  // Ctrl+S / Ctrl+F / Ctrl+H / Ctrl+Shift+H key handlers
  const handleManualSave = useCallback(async () => {
    const inlineAi = useInlineAiStore.getState();
    if (
      isInlineAiSaveBlocked({
        inlineAiStatus: inlineAi.status,
        activeEditor: inlineAi.activeEditor,
        editor: editorRef.current,
      })
    ) {
      guardInlineAiPending();
      throw new AlreadyNotifiedSaveError(INLINE_AI_SAVE_BLOCKED_MESSAGE);
    }
    // The scene's project (the loaded tree's) and the workspace of this save.
    const scope = captureWorkspaceWriteScope(useTreeStore.getState().projectId);
    // editor は開いたまま作者が打ち続けるので、保存中に打った分の追従は通常の
    // debounce に戻す（即時に反復して MAX_DRAIN_RUNS に達しない。EAR-25）。
    await flush({ editorStaysOpen: true });
    if (isEntryMode) return; // Codex/snippet entries: no revision on manual save
    // 未ロード doc は手動保存リビジョンにも残さない (空 doc 汚染防止)
    const snapshot = mutationGate.captureSave();
    if (!snapshot || snapshot.binding.kind !== "tree") return;
    const id = snapshot.binding.id;
    const ed = editorRef.current;
    if (!id || !ed) return;
    const content = JSON.stringify(ed.getJSON());
    await createRevision({
      scope,
      entityType: "scene",
      entityId: id,
      content,
      snapshotType: "manual",
    });
  }, [flush, isEntryMode, mutationGate]);

  useEditorKeyboard({
    paneRef,
    saveSceneIdRef,
    editorRef,
    toolbarActionsRef,
    handleManualSave,
    setFindOpen,
    setFindShowReplace,
    setPalettePreselect,
    setPaletteOpen,
  });

  const isActiveGroup = groupIndex === activeGroupIndex;

  useInsertHighlight(editor);
  useGhostPreview(editor);
  useCodexHighlight(
    editor,
    // Snippet / Chronicle-event は補助コンテンツなので Codex ハイライトは見せるが
    // matchedEntryIds（シーン単位の CodexQuick が参照するグローバル集合）は更新しない。
    isSnippetMode || isChronicleEventMode
      ? {
          skipMatchedIds: true,
          enabledOverride: phoneWorkspace ? true : undefined,
        }
      : isCodexMode
        ? {
            excludeEntryIds: [nodeId],
            skipMatchedIds: !isActiveGroup,
            enabledOverride: phoneWorkspace ? true : undefined,
          }
        : !isActiveGroup
          ? {
              skipMatchedIds: true,
              enabledOverride: phoneWorkspace ? true : undefined,
            }
          : phoneWorkspace
            ? { enabledOverride: true }
            : undefined,
  );
  useFocusMode(editor);
  const typewriterMode = useCursorSettingsStore((s) => s.typewriterMode);
  const focusMode = useCursorSettingsStore((s) => s.focusMode);
  const storedShowForeshadowMarks = useCursorSettingsStore(
    (s) => s.showForeshadowMarks,
  );
  const showForeshadowMarks = phoneWorkspace
    ? false
    : storedShowForeshadowMarks;
  // ガター生成レイヤーのON数から本文 inline-start の予約幅を算出する
  // （オーバーレイ表示中はアイコンが必ず見えるよう領域を確保する）。
  const showCommentsLayer = useCursorSettingsStore((s) => s.showComments);
  const showLintLayer = useCursorSettingsStore((s) => s.showLint);
  const showAnnotationsLayer = useAnnotationStore((s) => s.showAnnotations);
  const showReaderCommentsLayer = useAnnotationStore(
    (s) => s.showReaderComments,
  );
  const hasLiveReaderComments = useAnnotationStore((s) =>
    (s.annotationsByScene.get(nodeId) ?? []).some(isLiveReaderAnnotation),
  );
  const gutterReserve = phoneWorkspace
    ? null
    : gutterReserveInlineSize(
        [
          showCommentsLayer,
          showReaderCommentsLayer || hasLiveReaderComments,
          showForeshadowMarks,
          // review チャネルは 校閲アノテーション ∨ Lint のどちらでも出るので、
          // showLint のみ ON でもガター記号分の幅を予約する (GutterMarksPlugin と同義)。
          showAnnotationsLayer || showLintLayer,
        ].filter(Boolean).length,
      );
  const focusModeHideBeats = editorSettings.focusModeHideBeats;
  const sceneMetaPanelOpen = editorSettings.sceneMetaPanelOpen;
  const sceneMetaPanelWidth = editorSettings.sceneMetaPanelWidth;
  const [phoneMetaPanelOpen, setPhoneMetaPanelOpen] = useState(false);
  const phoneMetaCloseRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    setPhoneMetaPanelOpen(false);
  }, [nodeId, phoneWorkspace]);
  useEffect(() => {
    if (activeMobileSurface !== "editor") setPhoneMetaPanelOpen(false);
  }, [activeMobileSurface]);
  useEffect(() => {
    if (!phoneWorkspace || !phoneMetaPanelOpen) return;
    const previouslyFocused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const focusFrame = requestAnimationFrame(() =>
      phoneMetaCloseRef.current?.focus(),
    );
    return () => {
      cancelAnimationFrame(focusFrame);
      if (
        previouslyFocused?.isConnected &&
        useCompactNavigationStore.getState().activeSurface === "editor"
      ) {
        requestAnimationFrame(() => previouslyFocused.focus());
      }
    };
  }, [phoneMetaPanelOpen, phoneWorkspace]);
  // フォーカスモードでも詳細ペインは隠さない（本文の減光は FocusModePlugin 側）
  const isPanelVisible =
    (phoneWorkspace ? phoneMetaPanelOpen : sceneMetaPanelOpen) &&
    !isEntryMode &&
    !zenMode;
  const handleTogglePanel = useCallback(() => {
    if (phoneWorkspace) {
      setPhoneMetaPanelOpen((open) => !open);
      return;
    }
    useSettingsStore
      .getState()
      .set("editor.sceneMetaPanelOpen", String(!sceneMetaPanelOpen));
  }, [phoneWorkspace, sceneMetaPanelOpen]);
  const handlePanelLayoutChanged = useCallback(
    (layout: Record<string, number>) => {
      const w = layout["scene-meta"];
      if (w !== undefined) {
        useSettingsStore
          .getState()
          .set("editor.sceneMetaPanelWidth", String(Math.round(w)));
      }
    },
    [],
  );

  // Typewriter scroll: 横書きは縦スクロールで行を、縦書き(vertical-rl)は
  // 横スクロールで列を、それぞれ中央に保つ。
  const verticalMode = editorSettings.verticalMode;
  const effectiveTypewriter = typewriterMode;
  useTypewriterScroll(
    editor,
    effectiveTypewriter,
    editorContainerRef,
    verticalMode,
  );

  // When typewriter mode is toggled (on or off), scroll immediately to center
  // the cursor to prevent a visual jump from the 50vh/50vw padding being
  // added/removed. 縦書きでは横軸(scrollLeft)で列をセンタリングする。
  useEffect(() => {
    if (!editorContainerRef.current || !isEditorViewReady(mountedEditor))
      return;
    const container = editorContainerRef.current;
    const ed = mountedEditor;
    const raf = requestAnimationFrame(() => {
      const { from } = ed.view.state.selection;
      const containerRect = container.getBoundingClientRect();
      if (verticalMode) {
        const cursorX = verticalColumnCenterX(ed.view, from);
        if (cursorX == null) return;
        const target = computeTypewriterScrollLeft(
          cursorX,
          containerRect.left,
          container.scrollLeft,
          containerRect.width,
        );
        container.scrollTo({ left: target, behavior: "auto" });
      } else {
        let cursorTop: number;
        try {
          cursorTop = ed.view.coordsAtPos(from).top;
        } catch {
          return;
        }
        const target = computeTypewriterScrollTop(
          cursorTop,
          containerRect.top,
          container.scrollTop,
          containerRect.height,
        );
        container.scrollTo({ top: Math.max(0, target), behavior: "auto" });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [effectiveTypewriter, verticalMode, mountedEditor, nodeId]);

  // Saved scroll offsets belong to one writing mode's block axis — toggling
  // vertical mode invalidates them (cursor positions stay; they are logical).
  // 無効化は 0 ではなく null: 0 は「先頭」という有効な位置なので、後段の
  // onFocus / restore が 0 を復元して先頭ジャンプになる。
  useEffect(() => {
    for (const [id, st] of savedEditorStateRef.current) {
      savedEditorStateRef.current.set(id, { ...st, scrollOffset: null });
    }
    if (pendingCursorRestoreRef.current) {
      pendingCursorRestoreRef.current = {
        ...pendingCursorRestoreRef.current,
        scrollOffset: null,
      };
    }
  }, [verticalMode]);
  const inlineAiDiff = useInlineAiDiff(
    dbNativeEditor,
    groupIndex,
    inlineAiProjection,
    usesSplitSceneInlineAi ? sceneDocumentKey : null,
  );
  const { generate, retry, showProvidedText } = inlineAiDiff;
  // 分割ビューで両ペインが同じツールバーを二重表示しないよう、pending セッションを
  // 所有するペイン (activeEditor === このペインの editor) でだけ Toolbar を出す。
  const inlineAiOwnerEditor = useInlineAiStore((s) => s.activeEditor);
  const isInlineAiOwner =
    inlineAiOwnerEditor != null && inlineAiOwnerEditor === editor;
  const { acceptWithStaging, rejectWithStaging } = useAgentProseStaging(
    dbNativeEditor,
    nodeId,
    inlineAiDiff,
    usesSplitSceneInlineAi && !isEntryMode ? groupIndex : undefined,
  );
  // inline-AI がこのペインで生成/プレビュー中 (非 idle = 未 accept のテキスト
  // が doc に入っている) は、arm 済みの autosave タイマーも解除する。
  // onUpdate の gate は「新規 schedule の抑止」しかせず、直前の編集で arm
  // 済みのタイマーは発火して未 accept のプレビュー本文ごと persist して
  // しまう (無帰属 AI テキストの焼き込み + version bump)。accept/reject で
  // idle に戻ると reset+dispatch の onUpdate が改めて schedule するので、
  // ここで消した「打鍵分の保存」は取りこぼされない。
  // saveLatestFn 側でも同じ owner 判定を行うため、unmount flush / workspace
  // quiesce を含む全てのこのペイン経由の保存入口でプレビューを拒否する。
  const inlineAiStatus = useInlineAiStore((s) => s.status);
  useEffect(() => {
    if (inlineAiStatus !== "idle" && inlineAiOwnerEditor === editor) {
      cancel();
    }
  }, [inlineAiStatus, inlineAiOwnerEditor, editor, cancel]);
  useEffect(() => {
    if (hasExternalConflict) pause();
    else resume();
  }, [hasExternalConflict, pause, resume]);

  // 変換（IME）が終わったとき・editor が blur したときに、変換中で遅らせた
  // 伏線 mark の baseVersion の更新と peer の保存の通知を適用する（EAR-7）。
  // editor の破棄で pending は WeakMap ごと消える。doc の再ロードでの破棄は load 側。
  useEffect(() => {
    if (!mountedEditor) return;
    return installCompositionIdleListener(mountedEditor, () => {
      applyPendingForeshadowRefresh(mountedEditor, runForeshadowRefresh);
      const deferred = deferredPeerPersistRef.current;
      if (deferred) {
        deferredPeerPersistRef.current = null;
        persistedBindingHandlerRef.current?.(
          deferred.binding,
          deferred.persistedContent,
          deferred.context,
        );
      }
    });
  }, [
    deferredPeerPersistRef,
    mountedEditor,
    persistedBindingHandlerRef,
    runForeshadowRefresh,
  ]);
  useCursorOverlay(mountedEditor);
  useImeDiagnostics(mountedEditor);
  useCharacterFade(mountedEditor);
  useTateChuYoko(mountedEditor);
  useShowInvisibles(mountedEditor);
  useCodexCompletion(mountedEditor, !isEntryMode && !readOnly);
  useAttribution(dbNativeEditor);

  // インライン AI コマンドの起動を1箇所に集約する。slash メニュー(下の
  // CustomEvent 経路)とバブルメニューの AI サブメニュー(EditorContentArea 経由で
  // prop 注入)の両方から呼ばれる。分岐は従来 onSlashCommand が持っていたもの:
  // insert-node は構造挿入 / needsArg はパレットへ委譲 / それ以外は即 generate。
  const handleInlineAiCommand = useCallback(
    (cmd: InlineAiCommand) => {
      const ed = dbNativeEditor;
      if (!ed || !isEditorViewReady(ed)) return;
      // Beat system: structural inserts skip the AI pipeline entirely.
      if (cmd.kind === "insert-node") {
        if (cmd.id === "sceneBeat") {
          ed.chain().focus().insertSceneBeat().run();
        }
        return;
      }
      // 引数不要なコマンドは即時 generate を叩き、フロー状態を維持する。
      // 引数必要なコマンドは従来通りパレットを開き、引数入力フォームに委譲。
      if (cmd.needsArg) {
        setPalettePreselect(cmd);
        setPaletteOpen(true);
        return;
      }
      // hidden 判定が DB を引くので非同期。送信時点の文書・選択・projection・書込み可否を
      // 控え、判定の間に変わっていたら今の状態で 1 回だけ作り直す（別の文書へ移った
      // ときは送らない）。
      // 別のインライン AI が進行中なら、送らずに注意喚起だけ出す（generate の従来の通知）。
      if (requestAttentionIfInlineAiBusy()) return;
      sendWhenFresh({
        onAbandon: requestInlineAiAttention,
        capture: () => ({
          ...captureEditorSendSnapshot(ed),
          projectionKey: inputProjectionKeyRef.current,
        }),
        build: () => {
          const node = useTreeStore
            .getState()
            .nodes.find((n) => n.id === nodeId);
          return buildInlineAiContextForSend({
            editor: ed,
            projectTitle:
              useWorkspaceStore.getState().activeWorkspaceName ?? "",
            sceneTitle: node?.title ?? "",
            matchedCodexIds: useCodexHighlightStore.getState().matchedEntryIds,
            codexEntries: useCodexStore.getState().entries,
            projectId: useTreeStore.getState().projectId,
            sceneId: node?.id ?? null,
          });
        },
        isFresh: (snapshot) =>
          inputProjectionReadyRef.current &&
          editorWritableRef.current &&
          inputProjectionKeyRef.current === snapshot.projectionKey &&
          isEditorSendSnapshotCurrent(ed, snapshot),
        canRebuild: (snapshot) =>
          inputProjectionReadyRef.current &&
          editorWritableRef.current &&
          inputProjectionKeyRef.current === snapshot.projectionKey,
        run: (context) => generate(cmd, context),
      });
    },
    [dbNativeEditor, nodeId, generate],
  );

  // Listen for slash-command events dispatched by SlashCommandExtension
  useEffect(() => {
    if (!dbNativeEditor || !isEditorViewReady(dbNativeEditor)) return;
    const ed = dbNativeEditor;
    let dom: HTMLElement;
    try {
      dom = ed.view.dom;
    } catch {
      return;
    }
    function onSlashCommand(e: Event) {
      const cmd = (e as CustomEvent).detail?.command as
        | InlineAiCommand
        | undefined;
      if (!cmd) return;
      handleInlineAiCommand(cmd);
    }
    dom.addEventListener("inlineai:slash-command", onSlashCommand);
    return () => {
      dom.removeEventListener("inlineai:slash-command", onSlashCommand);
    };
  }, [dbNativeEditor, handleInlineAiCommand]);

  useEditorPaneLiveSync({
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
  });

  useEditorPaneDocumentLoad({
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
    flush,
    cancel,
    beginApplyingExternalUpdate,
    runProgrammaticProjectionUpdate,
    setIsSceneContentLoading,
    setLoadedProjection,
    setChronicleEventTitle,
  });

  const isNote = !isEntryMode && activeNode?.nodeType === "note";

  const editorTitle = isCodexMode
    ? (activeCodexEntry?.name ?? "")
    : isSnippetMode
      ? (activeSnippetEntry?.title ?? "")
      : isChronicleEventMode
        ? chronicleEventTitle
        : (activeNode?.title ?? "");

  // Phase label for display in banner and title (null = no active phase / base content)
  const loadedPhaseLabel =
    loadedPhaseId != null
      ? (codexPhases?.find((p) => p.id === loadedPhaseId)?.label ?? null)
      : null;

  const {
    titleEditing,
    titleDraft,
    setTitleDraft,
    handleTitleSave,
    handleTitleCancel,
    handleTitleEditStart,
  } = useEditorPaneTitle({
    editor,
    editorTitle,
    t,
    contentType,
    nodeId,
    documentKey: activeLoadedDocumentKey,
    loadedDocumentKeyRef,
    editorInstanceIdRef,
    mutationGate,
    flush,
    setChronicleEventTitle,
  });

  // EditorPane (SceneEditor) は extraItems を渡さないので popup item は常に
  // kind="codex"。MentionItem 型のままハンドラに通す。
  const handleMentionSelect = useCallback(
    (item: MentionItem) => {
      mentionPopup?.command?.(item);
      setMentionPopupState(null);
    },
    [mentionPopup],
  );

  const handleMentionSelectWithRole = useCallback(
    (item: MentionItem, role: MentionRole) => {
      mentionPopup?.command?.(item, role);
      setMentionPopupState(null);
    },
    [mentionPopup],
  );

  const editorContentAreaProps = {
    editor,
    editorContainerRef,
    toolbarActionsRef,
    findOpen,
    findShowReplace,
    setFindOpen,
    showForeshadowMarks,
    gutterReserve,
    focusModeHideBeats,
    focusMode,
    typewriterMode: effectiveTypewriter,
    filterSource,
    editorSettings,
    editorTitle,
    loadedPhaseLabel,
    titleEditing,
    titleDraft,
    setTitleDraft,
    handleTitleSave,
    handleTitleCancel,
    handleTitleEditStart,
    isSceneContentLoading,
    sceneId: nodeId,
    documentKey: activeLoadedDocumentKey,
    canEditCodexSemanticLink:
      canEditCodexSemanticLink && editor?.isEditable === true,
    zenMode,
    onInlineAiCommand: dbNativeEditor ? handleInlineAiCommand : undefined,
  };

  const beatDragDrop = {
    sensors: beatSensors,
    collisionDetection: beatCollisionDetection,
    draggingBeat,
    onDragStart: handleBeatDragStart,
    onDragEnd: handleBeatDragEnd,
  };

  const handlePaletteSubmit = useCallback(
    (command: InlineAiCommand, prompt: string) => {
      if (!editor) return;
      // hidden 判定が DB を引くので非同期。判定の間に文書・選択・projection・書込み可否が
      // 変わっていたら今の状態で 1 回だけ作り直す（別の文書へ移ったときは送らない）。
      // 別のインライン AI が進行中なら、送らずに注意喚起だけ出す（generate の従来の通知）。
      if (requestAttentionIfInlineAiBusy()) return;
      sendWhenFresh({
        onAbandon: requestInlineAiAttention,
        capture: () => ({
          ...captureEditorSendSnapshot(editor),
          projectionKey: inputProjectionKeyRef.current,
        }),
        build: () => {
          const node = useTreeStore
            .getState()
            .nodes.find((candidate) => candidate.id === nodeId);
          return buildInlineAiContextForSend({
            editor,
            projectTitle:
              useWorkspaceStore.getState().activeWorkspaceName ?? "",
            sceneTitle: node?.title ?? "",
            matchedCodexIds: useCodexHighlightStore.getState().matchedEntryIds,
            codexEntries: useCodexStore.getState().entries,
            arg: prompt || undefined,
            projectId: useTreeStore.getState().projectId,
            sceneId: node?.id ?? null,
          });
        },
        isFresh: (snapshot) =>
          inputProjectionReadyRef.current &&
          editorWritableRef.current &&
          inputProjectionKeyRef.current === snapshot.projectionKey &&
          isEditorSendSnapshotCurrent(editor, snapshot),
        canRebuild: (snapshot) =>
          inputProjectionReadyRef.current &&
          editorWritableRef.current &&
          inputProjectionKeyRef.current === snapshot.projectionKey,
        run: (context) => generate(command, context),
      });
    },
    [editor, generate, nodeId],
  );

  const handlePaletteSubmitAb = useCallback(
    (command: InlineAiCommand, prompt: string) => {
      if (blockIfPolicyOff("bodyWrite")) return;
      if (
        !editor ||
        !inputProjectionReadyRef.current ||
        !editorWritableRef.current
      ) {
        return;
      }
      const lang = getCurrentProjectLanguage();
      // hidden（AI に秘匿）の Codex を除く判定が DB を引くので非同期。送信時点の
      // 選択・文書・projection を控え、判定の間に変わっていたら今の状態で 1 回だけ
      // 作り直す（別の文書へ移ったときは送らない）。適用先の範囲は context を作った
      // 時点の選択を使う。
      sendWhenFresh({
        capture: () => ({
          ...captureEditorSendSnapshot(editor),
          projectionKey: inputProjectionKeyRef.current,
        }),
        build: () => {
          const node = useTreeStore
            .getState()
            .nodes.find((candidate) => candidate.id === nodeId);
          return buildInlineAiContextForSend({
            editor,
            projectTitle:
              useWorkspaceStore.getState().activeWorkspaceName ?? "",
            sceneTitle: node?.title ?? "",
            matchedCodexIds: useCodexHighlightStore.getState().matchedEntryIds,
            codexEntries: useCodexStore.getState().entries,
            arg: prompt || undefined,
            projectId: useTreeStore.getState().projectId,
            sceneId: node?.id ?? null,
          });
        },
        isFresh: (snapshot) =>
          inputProjectionReadyRef.current &&
          editorWritableRef.current &&
          inputProjectionKeyRef.current === snapshot.projectionKey &&
          isEditorSendSnapshotCurrent(editor, snapshot),
        canRebuild: (snapshot) =>
          inputProjectionReadyRef.current &&
          editorWritableRef.current &&
          inputProjectionKeyRef.current === snapshot.projectionKey,
        run: (context, snapshot) => {
          const { from, to, projectionKey, doc: documentSnapshot } = snapshot;
          const messages: AbInlineState["messages"] = [
            {
              role: "system",
              content: buildInlineSystemPrompt(command, context, lang),
            },
            {
              role: "user",
              content: buildInlineUserPrompt(command, context, lang),
            },
          ];
          const isReplace = command.mode === "replace" && from !== to;
          setAbInline({
            messages,
            mode: isReplace ? "replace" : "insert",
            originalRange: isReplace ? { from, to } : null,
            insertPos: isReplace ? null : from,
            projectId: getCurrentProjectId(),
            projectionKey,
            documentSnapshot,
          });
        },
      });
    },
    [editor, nodeId, setAbInline],
  );

  const closeAbInline = useCallback(() => {
    if (abInlineRef.current === abInline) setAbInline(null);
  }, [abInline, setAbInline]);

  const handleAdoptAb = useCallback(
    (text: string) => {
      const isCurrent = () =>
        abInline !== null &&
        abInlineRef.current === abInline &&
        inputProjectionReadyRef.current &&
        editorWritableRef.current &&
        abInline.projectionKey === inputProjectionKeyRef.current &&
        (needsSplitInlineAiPreparation(editor, sceneDocumentKey)
          ? areSplitInlineAiDocumentsEqual(
              editor.state.doc,
              abInline.documentSnapshot,
            )
          : editor.state.doc.eq(abInline.documentSnapshot));
      if (!abInline || !isCurrent()) {
        if (editor && needsSplitInlineAiPreparation(editor, sceneDocumentKey)) {
          notifySplitInlineAiFailure("changed");
        }
        closeAbInline();
        return;
      }
      const started = showProvidedText(text, {
        mode: abInline.mode,
        originalRange: abInline.originalRange ?? undefined,
        insertPos: abInline.insertPos ?? undefined,
        isCurrent,
      });
      // 画面が 1 つのときは同期で返り、今までどおり閉じる。分割のときは両側の
      // 保存を待つので、始められなければ閉じずに残す。
      if (typeof started === "boolean") {
        closeAbInline();
        return;
      }
      return started.then((ok) => {
        if (ok) closeAbInline();
        return ok;
      });
    },
    [abInline, closeAbInline, editor, sceneDocumentKey, showProvidedText],
  );

  const handleStatusChange = useCallback(
    (status: SceneStatus) => {
      useTreeStore
        .getState()
        .setStatus(nodeId, status)
        .catch(() => {});
    },
    [nodeId],
  );

  const handleOpenRevisionHistory = useCallback(() => {
    const id = saveSceneIdRef.current;
    const ed = editorRef.current;
    if (id && ed) {
      const content = JSON.stringify(ed.getJSON());
      useRevisionStore.getState().openHistory("scene", id, content);
    }
  }, []);

  const __renderResult = (
    <div
      ref={setPaneRef}
      data-droptarget-id={editorDropId}
      data-editor-target-document-id={nodeId}
      data-editor-target-document-kind={targetDocumentKind}
      data-editor-target-document-key={exactTargetDocumentKey}
      data-editor-target-projection-key={inputTargetProjectionKey}
      data-editor-loaded-document-id={activeLoadedDocumentKey?.id ?? ""}
      data-editor-loaded-document-key={
        activeLoadedDocumentKey
          ? encodeDocumentKey(activeLoadedDocumentKey)
          : ""
      }
      data-editor-loaded-document-kind={activeLoadedDocumentKey?.kind ?? ""}
      data-editor-loaded-projection-key={loadedInputProjectionKey}
      data-editor-document-loading={isSceneContentLoading ? "true" : "false"}
      data-editor-input-authority={inputProjectionAuthority}
      data-editor-input-group={String(groupIndex)}
      data-editor-input-scope-key={effectiveInputScopeKey}
      data-editor-loaded-scope-key={loadedInputScopeKey}
      data-editor-input-foreground={
        foregroundInputProjection ? "true" : "false"
      }
      className="relative flex flex-1 flex-col overflow-hidden data-[trash-drop-hover=true]:ring-2 data-[trash-drop-hover=true]:ring-primary/60 data-[trash-drop-hover=true]:ring-inset"
    >
      <div
        className="contents"
        aria-hidden={phoneWorkspace && phoneMetaPanelOpen ? true : undefined}
        inert={phoneWorkspace && phoneMetaPanelOpen ? true : undefined}
      >
        <Toolbar
          editor={editor}
          onFindReplace={() => {
            setFindOpen(true);
            setFindShowReplace(true);
          }}
          actionsRef={toolbarActionsRef}
          panelOpen={phoneWorkspace ? phoneMetaPanelOpen : sceneMetaPanelOpen}
          onTogglePanel={handleTogglePanel}
          sceneId={isEntryMode ? undefined : nodeId}
          nodeType={activeNode?.nodeType}
          reorderOpen={paragraphReorder.open}
          onToggleReorder={
            dbNativeEditor ? paragraphReorder.toggleOverlay : undefined
          }
          reorderDisabled={!dbNativeEditor || readOnly}
        />
        <EditorPaneRibbon
          nodeId={nodeId}
          isEntryMode={isEntryMode}
          isFileBacked={isFileBacked}
          isNote={isNote}
          isCodexMode={isCodexMode}
          isSnippetMode={isSnippetMode}
          isChronicleEventMode={isChronicleEventMode}
          activeCodexEntry={activeCodexEntry}
          activeSnippetEntry={activeSnippetEntry}
          loadedPhaseLabel={loadedPhaseLabel}
          chronicleEventTitle={chronicleEventTitle}
          documentKey={activeLoadedDocumentKey}
          editorInstanceId={editorInstanceIdRef.current}
          onKeepExternalEdit={handleKeepExternalEdit}
          isLockedByPeerDiff={isLockedByPeerDiff}
          onReloadExternalEdit={handleReloadExternalEdit}
        />
        <EditorPaneViewport
          isPanelVisible={!phoneWorkspace && isPanelVisible}
          sceneMetaPanelWidth={sceneMetaPanelWidth}
          onPanelLayoutChanged={handlePanelLayoutChanged}
          contentAreaProps={editorContentAreaProps}
          sceneId={nodeId}
          editor={editor}
          setMentionPopup={setMentionPopupState}
          beatDragDrop={beatDragDrop}
        />
        <EditorPaneStatusBar
          activeStatus={activeStatus}
          editor={editor}
          getStatsSceneId={getStatsSceneId}
          isEntryMode={isEntryMode}
          isSceneContentLoading={isSceneContentLoading}
          showAttribution={showAttribution}
          aiRatio={aiRatio}
          isSaving={isSaving}
          isDirty={isDirty}
          onStatusChange={handleStatusChange}
          onOpenAttribution={() => togglePanel("attribution")}
          onOpenRevisionHistory={handleOpenRevisionHistory}
        />
        <EditorPaneOverlays
          editor={editor}
          paletteOpen={paletteOpen}
          palettePreselect={palettePreselect}
          onClosePalette={() => setPaletteOpen(false)}
          onSubmitPalette={handlePaletteSubmit}
          onSubmitPaletteAb={handlePaletteSubmitAb}
          abInline={abInline}
          onCloseAb={closeAbInline}
          onAdoptAb={handleAdoptAb}
          onAccept={acceptWithStaging}
          onReject={rejectWithStaging}
          onRetry={retry}
          anchorRef={editorContainerRef}
          isInlineAiOwner={isInlineAiOwner}
          mentionPopup={mentionPopup}
          mentionIndex={mentionIndex}
          onMentionSelect={handleMentionSelect}
          onMentionIndexChange={setMentionIndex}
          onMentionSelectWithRole={handleMentionSelectWithRole}
          paragraphReorder={{
            open: paragraphReorder.open,
            units: paragraphReorder.units,
            order: paragraphReorder.order,
            onOrderChange: paragraphReorder.setOrder,
            granularity: paragraphReorder.granularity,
            onGranularityChange: paragraphReorder.setGranularity,
            loading: paragraphReorder.loading,
            errorMessage: paragraphReorder.errorMessage,
            canConfirm: paragraphReorder.canConfirm,
            onConfirm: paragraphReorder.confirm,
            onCancel: paragraphReorder.closeOverlay,
          }}
          bunsetsuAvailable={bunsetsuAvailable}
          phraseAvailable={phraseAvailable}
          wordAvailable={wordAvailable}
        />
      </div>
      <PhoneSceneMetaSheet
        phoneWorkspace={phoneWorkspace}
        open={isPanelVisible}
        title={t("editor.toolbar.sceneMetaPanel")}
        closeLabel={t("common.close")}
        onClose={() => setPhoneMetaPanelOpen(false)}
        closeButtonRef={phoneMetaCloseRef}
      >
        <SceneMetaPanel
          sceneId={nodeId}
          editor={editor}
          setMentionPopup={setMentionPopupState}
          embeddedInPhoneSheet
        />
      </PhoneSceneMetaSheet>
    </div>
  );
  recordMark("editorPane.render", performance.now() - __perfStart, __perfStart);
  return __renderResult;
}
