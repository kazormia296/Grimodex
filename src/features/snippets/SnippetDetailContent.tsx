import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
} from "react";
import { useAutoSave } from "@/hooks/useAutoSave";
import { useCompositionActivity } from "@/hooks/useCompositionActivity";
import { useTranslation } from "react-i18next";
import {
  Copy,
  Clock,
  Trash2,
  MessageSquare,
  ExternalLink,
  FileText,
  TextCursorInput,
  Sparkles,
  User as UserIcon,
} from "lucide-react";
import { useRevisionStore } from "@/features/revision/revisionStore";
import { createRevision, pruneRevisions } from "@/features/revision/api";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { hasExternalEditConflictForStateKey } from "@/lib/externalEditConflictRegistry";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { toast } from "sonner";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { useEditor, EditorContent } from "@tiptap/react";
import { useAttribution } from "@/features/attribution/useAttribution";
import { useCodexHighlight } from "@/features/editor/useCodexHighlight";
import { useTrashBinCapture } from "@/features/editor/useTrashBinCapture";
import { CodexPopover } from "@/features/editor/CodexPopover";
import { resetPeerUndo } from "@/features/editor/document/applyPeerDocument";
import {
  checkDetailDocument,
  getDetailEditorExtensions,
  readSnippetDetailContent,
} from "@/features/editor/detailEditorExtensions";
import { useDetailContentGuard } from "@/features/editor/useDetailContentGuard";
import { DetailUnreadableNotice } from "@/features/editor/DetailUnreadableNotice";
import { isStoredHtml } from "@/features/editor/document/readStoredBody";
import { exportPlainText } from "@/features/export/exportPlainText";
import {
  copyWithAttribution,
  handleCopyWithAttribution,
} from "@/lib/clipboardAttribution";
import type { AuthorshipSource } from "@/features/attribution/AuthorshipMark";
import type { Snippet } from "./api";
import { useTreeStore } from "@/features/tree/treeStore";
import { openEditorDocument } from "@/application/editor/openEditorDocument";
import { defaultEditorNavigationPorts } from "@/features/editor/editorNavigationPorts";
import { useEditorStore } from "@/features/editor/editorStore";
import { useSnippetStore } from "./snippetStore";
import {
  useSceneContentStore,
  subscribeLiveContentRafCoalesced,
} from "@/features/editor/sceneContentStore";
import { TagSelector } from "@/features/codex/components/TagSelector";
import { TagsChip } from "@/features/codex/components/TagsChip";
import { listSnippetEntryTags } from "@/features/codex/tagApi";
import type { CodexTag } from "@/features/codex/tagApi";
import { useFitsInline } from "@/hooks/useFitsInline";
import { useLicenseEditableSync } from "@/features/license/useLicenseEditableSync";
import { formatInstant } from "@/lib/time";
import { saveOutcomeCause, type VersionedSaveOutcome } from "@/lib/saveOutcome";
import { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";
import { centralSaveConflict } from "@/features/editor/document/centralSaveConflict";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import {
  createEditorInstanceId,
  type DetailDraftSource,
} from "@/features/editor/document/documentKey";
import type { LoadedEditorBinding } from "@/features/editor/document/types";
import {
  announcePersistedBinding,
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
} from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  externalDocumentStateKey,
  type ExternalEditConflict,
  useExternalWriteStore,
  useExternalReloadNonce,
} from "@/features/concurrency/externalWriteStore";
import { holdConflict } from "@/features/concurrency/keepConflictHold";
import { ExternalEditConflictBanner } from "@/features/editor/ExternalEditConflictBanner";
import { useDetailDraftConflict } from "@/features/concurrency/useDetailDraftConflict";
import { resetEditorHistory } from "@/features/editor/editorDocumentLoad";
import { getSnippet } from "./api";
import {
  createSnippetDraftBase,
  useSnippetFieldDraft,
} from "./snippetDraftRestore";
import { getCurrentProjectId } from "@/features/project/projectStore";
import {
  createLoadedMiniEditorTimelapseAuthority,
  recordMiniEditorTransaction,
  type LoadedMiniEditorTimelapseAuthority,
} from "@/features/editor/miniEditorTimelapse";
import {
  openOwnSaveCapture,
  type TimelapseDocumentRef,
  type TimelapseOwnSaveCapture,
} from "@/features/timelapse/documentCoverage";
import type { QuiescenceProviderFlushOptions } from "@/lib/quiescenceProviders";
import { useCenterBodyHandoff } from "@/features/codex/components/useCenterBodyHandoff";
import {
  isCenterBodyClaimed,
  isCenterBodyTakenOver,
  registerDetailBodySave,
  subscribeCenterBodyClaims,
} from "@/features/editor/centerBodyClaims";
import { watchOpenedTabs } from "@/features/editor/centerOpenSaveFailure";
import { keepMineInStandaloneEditor } from "@/features/editor/standaloneKeepMine";

interface SnippetDetailContentProps {
  snippet: Snippet;
  onSave: (
    id: string,
    data: Partial<{ title: string; content: string }>,
    options: {
      baseVersion: number;
      timelapseDocument?: TimelapseDocumentRef;
      preexistingDraft?: boolean;
      /** autosave が content の捕捉と同じ区間で開いた hold（EAR-12）。 */
      ownSaveCapture?: TimelapseOwnSaveCapture;
    },
  ) => Promise<VersionedSaveOutcome>;
  onDelete: (id: string) => void;
}

// Sentinel group index distinguishing this mini-editor from EditorPane (0/1)
// and the Codex mini-editor (99) when broadcasting through sceneContentStore.
const SNIPPET_MINI_GROUP = 98;

/** 中央の後の読み直しで、手元の版より古い行を受けた時に読み直す回数。 */
const MAX_BODY_RELOADS = 3;

const SOURCE_ICON = {
  ai: Sparkles,
  human: UserIcon,
  unknown: FileText,
} as const;

function findConflict(conflicts: ExternalEditConflict[], stateKey: string) {
  return conflicts.find(
    (c) => externalDocumentStateKey(c.documentKey ?? c.sceneId) === stateKey,
  );
}

function isDetailCompositionTarget(target: Element) {
  return (
    target.closest(
      '[data-testid="snippet-detail-title"], [contenteditable="true"]',
    ) !== null
  );
}

export function SnippetDetailContent({
  snippet,
  onSave,
  onDelete,
}: SnippetDetailContentProps) {
  const { t } = useTranslation();
  const setActiveScene = useTreeStore((s) => s.setActiveScene);
  const insertFromSnippet = useEditorStore((s) => s.insertFromSnippet);
  const incrementUsageCount = useSnippetStore((s) => s.incrementUsageCount);
  const { shouldAutoRevision, recordAutoRevision } = useRevisionStore();
  const spellCheck = useSettingsStore((s) =>
    s.getBoolean("editor.spellCheck", false),
  );

  const [title, setTitle] = useState(snippet.title);
  const [selectedTags, setSelectedTags] = useState<CodexTag[]>([]);
  const [isReloading, setIsReloading] = useState(false);
  const detailRef = useRef<HTMLDivElement>(null);
  const readComposition = useCompositionActivity(
    detailRef,
    isDetailCompositionTarget,
  );

  const titleRef = useRef(title);
  const titleDirtyRef = useRef(false);
  const contentDirtyRef = useRef(false);
  const savingContentRef = useRef(false);
  const latestContentRef = useRef(snippet.content);
  const loadedVersionRef = useRef(snippet.version);
  /** loadedVersionRef の版で保存されている題。 */
  const savedTitleRef = useRef(snippet.title);
  /** 保存された本文を詳細欄が持っているか。editor を作った後に設定する。 */
  const holdsBodyRef = useRef<(content: string) => boolean>(() => false);
  const editGenerationRef = useRef(0);
  const editorInstanceIdRef = useRef(createEditorInstanceId("snippet-mini"));
  const scheduleAutoSaveRef = useRef<() => void>(() => {});
  /** 読み直しの適用で取り消す自動保存。hook は下で作るので ref 経由。 */
  const cancelAutoSaveRef = useRef<() => void>(() => {});
  /** 中央がこの本文を持つ間と、その後の読み直しまで true。受け渡しの hook が設定する。 */
  const bodyBlockedRef = useRef(false);
  /** 描画の値と、再描画の前の登録の両方を見る。 */
  const isBodyBlockedNow = useCallback(
    () => bodyBlockedRef.current || isCenterBodyClaimed("snippet", snippet.id),
    [snippet.id],
  );
  const documentKey = useMemo<DetailDraftSource>(
    () => ({ kind: "snippet", id: snippet.id }),
    [snippet.id],
  );
  const openDocumentRef = useRef<DetailDraftSource | null>(null);
  useLayoutEffect(() => {
    openDocumentRef.current = documentKey;
    return () => {
      openDocumentRef.current = null;
    };
  }, [documentKey]);
  const documentStateKey = externalDocumentStateKey(documentKey);
  const externalReloadNonce = useExternalReloadNonce(documentKey);
  const draft = useDetailDraftConflict(documentKey);
  const draftStateKey = externalDocumentStateKey(draft.draftKey!);
  const sharedConflict = useExternalWriteStore((s) =>
    findConflict(s.conflicts, documentStateKey),
  );
  const draftConflict = useExternalWriteStore((s) =>
    findConflict(s.conflicts, draftStateKey),
  );
  const hasExternalConflict = !!(sharedConflict || draftConflict);
  const draftConflictKey =
    draftConflict && !sharedConflict ? draft.draftKey : null;
  const seenExternalReloadRef = useRef({
    stateKey: documentStateKey,
    nonce: externalReloadNonce,
    draftNonce: draft.reloadNonce,
  });
  titleRef.current = title;
  const [draftBase] = useState(() =>
    createSnippetDraftBase(snippet, documentKey),
  );
  useEffect(() => {
    draftBase.retired = false;
    return () => {
      draftBase.retired = true;
    };
  }, [draftBase]);

  const markDirty = useCallback(
    (lane: "title" | "content") => {
      if (lane === "title") titleDirtyRef.current = true;
      else contentDirtyRef.current = true;
      editGenerationRef.current += 1;
      useEditorSessionStore
        .getState()
        .setDocumentDirty(documentKey, true, editorInstanceIdRef.current);
    },
    [documentKey],
  );

  useEffect(() => {
    const instanceId = editorInstanceIdRef.current;
    let active = true;
    const handlePeerSave = (
      binding: LoadedEditorBinding,
      _content?: object,
      _context?: unknown,
      _bodylessFrom?: number,
      comparedVersion?: number,
    ) => {
      if (binding.kind === "snippet" && binding.id === snippet.id) {
        // 版は、相手が照合した版が手元の版の時だけ進める。違えば手元が見ていない書込みが
        // あり、版だけ進めると次の保存がそれを黙って上書きする。題の取込みは今のまま。
        const advances = () => comparedVersion === loadedVersionRef.current;
        const latest = useSnippetStore
          .getState()
          .entries.find((candidate) => candidate.id === snippet.id);
        // A peer title save is not part of the rich-text live-content channel.
        // Adopt it only when this instance has no local title draft. If both
        // editors changed the title, retain our OCC base so the next save
        // conflicts instead of silently overwriting either value.
        if (titleDirtyRef.current) {
          // 相手が 1 回保存しただけで題が同じなら、版だけを進める（中央の本文の保存）。
          // 詳細欄が保存後の本文を持たない時は進めない。後の本文の保存が消すため。
          if (
            latest?.version === binding.loadedVersion &&
            advances() &&
            latest.title === savedTitleRef.current &&
            holdsBodyRef.current(latest.content)
          ) {
            loadedVersionRef.current = binding.loadedVersion;
          }
          return;
        }
        if (latest && latest.version >= binding.loadedVersion) {
          draftBase.load({ title: latest.title });
          savedTitleRef.current = latest.title;
          titleRef.current = latest.title;
          setTitle(latest.title);
          if (advances()) loadedVersionRef.current = binding.loadedVersion;
          return;
        }
        // Search/filter state may omit the selected snippet from `entries`.
        // Fetch the project-scoped row directly; never advance only the OCC
        // version while leaving a stale title behind.
        void getSnippet(getCurrentProjectId(), snippet.id)
          .then((persisted) => {
            if (
              !active ||
              !persisted ||
              persisted.version < binding.loadedVersion ||
              titleDirtyRef.current
            ) {
              return;
            }
            draftBase.load({ title: persisted.title });
            savedTitleRef.current = persisted.title;
            titleRef.current = persisted.title;
            setTitle(persisted.title);
            if (advances()) loadedVersionRef.current = binding.loadedVersion;
          })
          .catch((error) => {
            debugLog.warn(
              "SnippetDetail",
              "peer title refresh failed",
              errorDetail(error),
            );
          });
      }
    };
    registerPersistedBindingHandler(documentKey, instanceId, handlePeerSave);
    return () => {
      active = false;
      unregisterPersistedBindingHandler(
        documentKey,
        instanceId,
        handlePeerSave,
      );
      useEditorSessionStore
        .getState()
        .setDocumentDirty(documentKey, false, instanceId);
    };
  }, [documentKey, draftBase, snippet.id]);

  // Suppress the "update" handler (autosave + broadcast) when content is being
  // written into the editor programmatically — either from a `snippet` prop
  // refresh or from a sceneContentStore broadcast — so we don't re-broadcast
  // our own echo or schedule a no-op autosave loop.
  const isApplyingExternalUpdate = useRef(false);
  const loadedTimelapseAuthorityRef =
    useRef<LoadedMiniEditorTimelapseAuthority | null>(null);
  const [loadedTimelapseInstanceKey, setLoadedTimelapseInstanceKey] = useState<
    string | null
  >(null);
  const timelapseAuthority = useMemo(
    () =>
      createLoadedMiniEditorTimelapseAuthority(snippet.projectId, {
        kind: "snippet",
        id: snippet.id,
      }),
    [snippet.id, snippet.projectId],
  );
  const timelapseInstanceKey = `${snippet.projectId}\u0000${snippet.id}`;
  const timelapseInstanceKeyRef = useRef(timelapseInstanceKey);
  if (timelapseInstanceKeyRef.current !== timelapseInstanceKey) {
    timelapseInstanceKeyRef.current = timelapseInstanceKey;
    loadedTimelapseAuthorityRef.current = null;
  }

  const {
    initialContent,
    unreadable,
    unreadableRef,
    apply: applyDetailContent,
  } = useDetailContentGuard(timelapseInstanceKey, () =>
    readSnippetDetailContent(snippet.content),
  );
  // 読めない再読込で受けた原文。それ以外の読めない間は snippet.content が原文。
  const reloadedContentRef = useRef<string | null>(null);
  /** 本文の未保存の印だけを落とす（題名の保存は残す）。 */
  const dropContentDraft = useCallback(() => {
    contentDirtyRef.current = false;
    if (titleDirtyRef.current) return;
    useEditorSessionStore
      .getState()
      .setDocumentDirty(documentKey, false, editorInstanceIdRef.current);
  }, [documentKey]);

  const editor = useEditor(
    {
      extensions: getDetailEditorExtensions(),
      content: initialContent,
      onCreate: () => {
        loadedTimelapseAuthorityRef.current = timelapseAuthority;
        setLoadedTimelapseInstanceKey(timelapseInstanceKey);
      },
      onDestroy: () => {
        loadedTimelapseAuthorityRef.current = null;
        setLoadedTimelapseInstanceKey(null);
      },
      onTransaction: ({ transaction }) => {
        recordMiniEditorTransaction({
          transaction,
          authority: loadedTimelapseAuthorityRef.current,
          isApplyingExternalUpdate:
            isApplyingExternalUpdate.current ||
            unreadableRef.current ||
            isBodyBlockedNow(),
        });
      },
    },
    [timelapseInstanceKey],
  );

  holdsBodyRef.current = (content) => {
    const saved = readSnippetDetailContent(content);
    if (!editor || editor.isDestroyed || !saved.readable) return false;
    if (!saved.content) return editor.isEmpty;
    return editor.state.doc.eq(editor.schema.nodeFromJSON(saved.content));
  };

  useEffect(() => {
    const seen = seenExternalReloadRef.current;
    seenExternalReloadRef.current = {
      stateKey: documentStateKey,
      nonce: externalReloadNonce,
      draftNonce: draft.reloadNonce,
    };
    // 下書きの帯の再読み込みでは、中央と共有の衝突は片付けない。
    const shared = seen.nonce !== externalReloadNonce;
    if (
      seen.stateKey !== documentStateKey ||
      (!shared && seen.draftNonce === draft.reloadNonce) ||
      !editor
    ) {
      setIsReloading(false);
      return;
    }
    let cancelled = false;
    setIsReloading(true);
    draftBase.reloading += 1;
    const editGeneration = editGenerationRef.current;
    const compositionGeneration = readComposition().generation;
    const editedDuringReload = () => {
      const composition = readComposition();
      return (
        editGenerationRef.current !== editGeneration ||
        composition.generation !== compositionGeneration ||
        composition.isComposing
      );
    };
    // 共有の帯は中央の読み直しの成功でも消える。下書きがある欄は、自分の読み直しが
    // 成功するまで自分の帯で自動保存を止める（止めないと、版だけ届いた後に下書きが
    // 外の値を上書きする）。
    const holdDraft = () => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: draft.draftKey!,
        sceneId: snippet.id,
        domain: "snippet",
        opType: "snippet.update",
        entityId: snippet.id,
      });
    };
    if (titleDirtyRef.current || contentDirtyRef.current) holdDraft();
    void (async () => {
      try {
        const latest = await getSnippet(getCurrentProjectId(), snippet.id);
        if (!latest) {
          throw new Error(`Snippet '${snippet.id}' no longer exists`);
        }
        if (cancelled) return;
        if (editedDuringReload()) {
          holdDraft();
          return;
        }
        // 下書きは保存先を読めてから捨てる。先に捨てると、読みに失敗した時に保存も
        // 退避もされなくなる（帯が出ている間は、自動保存は止まっている）。
        cancelAutoSaveRef.current();
        draftBase.load(latest);
        loadedVersionRef.current = latest.version;
        savedTitleRef.current = latest.title;
        titleRef.current = latest.title;
        titleDirtyRef.current = false;
        contentDirtyRef.current = false;
        setTitle(latest.title);
        reloadedContentRef.current = latest.content;
        isApplyingExternalUpdate.current = true;
        try {
          applyDetailContent(editor, readSnippetDetailContent(latest.content));
          resetEditorHistory(editor.view);
        } finally {
          isApplyingExternalUpdate.current = false;
        }
        useEditorSessionStore
          .getState()
          .setDocumentDirty(documentKey, false, editorInstanceIdRef.current);
        const { shiftConflict } = useExternalWriteStore.getState();
        if (shared) shiftConflict(documentKey);
        shiftConflict(draft.draftKey!);
      } catch (error) {
        debugLog.warn(
          "SnippetDetail",
          "persisted reload failed",
          errorDetail(error),
        );
        toast.error(
          t("autoSave.failed", {
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
        if (!cancelled) {
          // 読んでいる間に保存が済んで下書きが無くなっていれば、帯を残さない。
          if (
            titleDirtyRef.current ||
            contentDirtyRef.current ||
            editedDuringReload()
          ) {
            holdDraft();
          } else
            useExternalWriteStore.getState().shiftConflict(draft.draftKey!);
        }
      } finally {
        draftBase.reloading -= 1;
        if (!cancelled) setIsReloading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    documentKey,
    documentStateKey,
    draft.draftKey,
    draft.reloadNonce,
    draftBase,
    editor,
    externalReloadNonce,
    applyDetailContent,
    readComposition,
    snippet.id,
    t,
  ]);

  useAttribution(editor);
  const loadedFenceDocumentKey =
    loadedTimelapseInstanceKey === timelapseInstanceKey ? documentKey : null;
  const loadedFenceProjectId =
    loadedTimelapseInstanceKey === timelapseInstanceKey
      ? snippet.projectId
      : null;
  useCodexHighlight(editor, { skipMatchedIds: true });
  useTrashBinCapture(editor, { kind: "snippet", id: snippet.id });

  // Load relational tags when snippet changes
  useEffect(() => {
    listSnippetEntryTags(snippet.id).then(setSelectedTags);
  }, [snippet.id]);

  // Sync form when snippet changes (e.g. parent re-renders with refreshed
  // store data after our own autosave). Note: SnippetPanel keys this component
  // by snippet.id so id-changes trigger a remount instead — this effect only
  // fires for in-place title/content prop refreshes.
  useEffect(() => {
    loadedVersionRef.current = snippet.version;
    savedTitleRef.current = snippet.title;
    setTitle(snippet.title);
    isApplyingExternalUpdate.current = true;
    try {
      if (editor)
        applyDetailContent(editor, readSnippetDetailContent(snippet.content));
    } finally {
      isApplyingExternalUpdate.current = false;
    }
    // The version belongs to this mounted document session. Store refreshes
    // for the same id must not silently advance the OCC base under a stale
    // editor buffer; only remount/id change or our own successful save does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snippet.id, editor]);

  // 入力でも保持でも末尾の空段落を区別する。土台が変わるまで同じ doc と比べる。
  const matchesSavedBody = useMemo(() => {
    let base: { raw: string; doc: ProseMirrorNode } | undefined;
    return (mode: "input" | "keep") => {
      if (!editor || editor.isDestroyed)
        return draftBase.same("content", latestContentRef.current);
      const raw = draftBase.saved.content;
      if (base?.raw !== raw) {
        const saved = readSnippetDetailContent(raw);
        if (!saved.readable) return false;
        // 空文字と子のない doc は、欄では空段落 1 つで開く。
        const body = saved.content;
        const doc =
          body && body.content?.length
            ? editor.schema.nodeFromJSON(body)
            : editor.schema.topNodeType.createAndFill();
        if (!doc) return false;
        base = { raw, doc };
      }
      // 段落以外の末尾に欄が補った 1 段落だけで、保持時に外の本文を上書きしない。
      if (
        mode === "keep" &&
        base.doc.lastChild?.type.name !== "paragraph" &&
        editor.state.doc.childCount === base.doc.childCount + 1
      ) {
        return draftBase.same("content", editor.getHTML());
      }
      return editor.state.doc.eq(base.doc);
    };
  }, [draftBase, editor]);

  // Auto-save on editor content change + live-broadcast to sceneContentStore
  // so an open EditorPane snippet tab reflects edits within a frame instead
  // of waiting for the 2-second autosave + store refresh round trip.
  useEffect(() => {
    if (!editor) return;
    const handleUpdate = () => {
      if (
        isApplyingExternalUpdate.current ||
        unreadableRef.current ||
        isBodyBlockedNow()
      ) {
        return;
      }
      draftBase.edited.add("content");
      latestContentRef.current = editor.getHTML();
      // 保存中に戻した場合は、その保存で土台が変わるので次の予約を残す。
      if (!savingContentRef.current && matchesSavedBody("input")) {
        editGenerationRef.current += 1;
        dropContentDraft();
        if (!titleDirtyRef.current) cancelAutoSaveRef.current();
      } else {
        markDirty("content");
        scheduleAutoSaveRef.current();
      }
      try {
        useSceneContentStore
          .getState()
          .setLiveContent(
            { kind: "snippet", id: snippet.id },
            editor.getJSON(),
            SNIPPET_MINI_GROUP,
          );
      } catch {
        // ignore serialization errors
      }
    };
    editor.on("update", handleUpdate);
    return () => {
      editor.off("update", handleUpdate);
    };
  }, [
    documentKey,
    draftBase,
    editor,
    unreadableRef,
    dropContentDraft,
    markDirty,
    matchesSavedBody,
    snippet.id,
    isBodyBlockedNow,
  ]);

  // Receive live updates from the EditorPane snippet tab so typing there
  // shows up here in real time. Mirrors CodexContentEditor's pattern.
  // rAF-coalesced: source-side typing bursts collapse to one apply per frame.
  useEffect(() => {
    if (!editor) return;
    return subscribeLiveContentRafCoalesced(
      { kind: "snippet", id: snippet.id },
      SNIPPET_MINI_GROUP,
      (next) => {
        const checked = checkDetailDocument(next);
        if (!checked.readable) {
          reloadedContentRef.current = null;
          dropContentDraft();
        }
        isApplyingExternalUpdate.current = true;
        try {
          applyDetailContent(editor, checked);
          // 相手の本文を受けた後の Mod-z で、相手の文を戻して保存しない（中央の分割と同じ）。
          resetPeerUndo(editor);
        } finally {
          isApplyingExternalUpdate.current = false;
        }
      },
    );
  }, [snippet.id, editor, dropContentDraft, applyDetailContent]);

  // Autosave via useAutoSave so the unmount-flush guarantees that pending
  // edits are persisted when SnippetPanel swaps to a different entry within
  // the 2-second debounce window (the panel keys this component by
  // snippet.id, so id-change → unmount → flush).
  const autoSave = useAutoSave(
    // prettier-ignore
    useCallback(async (context?: QuiescenceProviderFlushOptions) => {
      const snippetId = snippet.id;
      const workspaceAtStart = getCurrentWorkspaceIdentity();
      const replayingAtStart = useGlobalHistoryStore.getState().isReplaying;
      // The snippet's project and the workspace of this save (DR-DA2B-R3).
      const revisionScope = captureWorkspaceWriteScope(snippet.projectId);
      // 下の本文の捕捉と hold の間には待ちを挟めないので、先に比べる。
      // 照合を待つ間に打ち始めた欄も、照合してから書く。
      let checked = "";
      while (draftBase.restored.size > 0) {
        const current = {
          ...(titleDirtyRef.current && { title: titleRef.current.trim() }),
          ...(contentDirtyRef.current && {
            content: editor && !editor.isDestroyed
              ? editor.getHTML()
              : latestContentRef.current,
          }),
        };
        if (Object.keys(current).join() === checked) break;
        checked = Object.keys(current).join();
        await draftBase.assertStillBased(current);
      }
      const content = editor && !editor.isDestroyed
        ? editor.getHTML()
        : latestContentRef.current;
      const saveTitle = titleDirtyRef.current;
      // 読めない本文の間は、editor の中身で原文を上書きしない。
      // 中央が読んだ後は本文を書かない（中央が読む前の保存は通す）。
      const saveContent =
        contentDirtyRef.current &&
        !unreadableRef.current &&
        !isCenterBodyTakenOver("snippet", snippetId);
      const titleSnapshot = titleRef.current.trim() || snippet.title;
      const data: Partial<{ title: string; content: string }> = {};
      if (saveTitle) data.title = titleSnapshot;
      if (saveContent) data.content = content;
      if (!saveTitle && !saveContent) return;
      // content の捕捉（上の getHTML）と同じ同期区間で hold を開く（EAR-12）。
      // 保存の間に打たれた step は hold に預かり、editor は read-only にならない。
      const capture = saveContent
        ? openOwnSaveCapture({
            projectId: snippet.projectId,
            document: {
              projectId: snippet.projectId,
              domain: "snippet",
              entityType: "snippet",
              entityId: snippetId,
            },
          })
        : undefined;
      let outcome: Awaited<ReturnType<typeof onSave>>;
      const baseVersion = loadedVersionRef.current;
      savingContentRef.current = saveContent;
      try {
        outcome = await onSave(snippetId, data, {
          baseVersion,
          ...(loadedTimelapseAuthorityRef.current?.document
            ? {
                timelapseDocument:
                  loadedTimelapseAuthorityRef.current.document,
              }
            : {}),
          ...(context?.preexistingDraft ? { preexistingDraft: true } : {}),
          ...(capture ? { ownSaveCapture: capture } : {}),
        });
      } finally {
        savingContentRef.current = false;
        // api に届いた場合は内側で release 済み（冪等）。届かない経路の owner。
        capture?.release();
      }
      if (!outcome.persisted) {
        const error = new AlreadyNotifiedSaveError(
          `snippet detail save not persisted: ${snippetId}`,
          { cause: saveOutcomeCause(outcome) },
        );
        const conflict = centralSaveConflict({ ...documentKey, loadedVersion: baseVersion }, error);
        if (
          conflict &&
          workspaceAtStart &&
          isCurrentWorkspaceIdentity(workspaceAtStart) &&
          openDocumentRef.current === documentKey &&
          !replayingAtStart &&
          !useGlobalHistoryStore.getState().isReplaying
        ) {
          useExternalWriteStore.getState().pushConflict({
            documentKey,
            sceneId: snippetId,
            ...conflict,
          });
        }
        throw error;
      }
      loadedVersionRef.current = outcome.version;
      draftBase.load(data);
      announcePersistedBinding(documentKey, editorInstanceIdRef.current, {
        kind: "snippet",
        id: snippetId,
        loadedVersion: outcome.version,
      }, undefined, undefined, saveContent ? undefined : baseVersion, baseVersion);
      if (saveTitle) savedTitleRef.current = titleSnapshot;
      if (saveTitle && titleRef.current.trim() === titleSnapshot) {
        titleDirtyRef.current = false;
      }
      if (saveContent && content === (editor && !editor.isDestroyed ? editor.getHTML() : latestContentRef.current)) {
        contentDirtyRef.current = false;
        // 保存した本文が手元と同じなら、読み直した原文は持たない（コピーは保存後の本文から取る）。
        reloadedContentRef.current = null;
      }
      // 題の保存中に本文を打って戻すと、編集の世代は進んでも両欄とも保存済みになる。
      if (!titleDirtyRef.current && !contentDirtyRef.current) {
        useEditorSessionStore
          .getState()
          .setDocumentDirty(documentKey, false, editorInstanceIdRef.current);
      }
      if (saveContent)
        try {
          const intervalMs =
            useSettingsStore.getState().getNumber("revision.autoInterval", 5) *
            60 *
            1000;
          if (shouldAutoRevision(snippetId, intervalMs)) {
            const rev = await createRevision({
              scope: revisionScope,
              entityType: "snippet",
              entityId: snippetId,
              content,
              snapshotType: "auto",
            });
            if (rev) {
              recordAutoRevision(snippetId);
              const keepCount = useSettingsStore
                .getState()
                .getNumber("revision.keepCount", 50);
              pruneRevisions(revisionScope, "snippet", snippetId, keepCount).catch(
                console.error,
              );
            }
          }
        } catch (e) {
          debugLog.warn(
            "AutoSave",
            "revision failed (content saved)",
            errorDetail(e),
          );
        }
    }, [
      snippet.id,
      snippet.projectId,
      snippet.title,
      editor,
      documentKey,
      draftBase,
      unreadableRef,
      onSave,
      shouldAutoRevision,
      recordAutoRevision,
    ]),
    2000,
    // 題だけの下書きは、中央を止めない（流す時に評価される）。
    {
      detachedOwner: () =>
        contentDirtyRef.current ? `snippet:${snippet.id}` : null,
    },
  );
  const {
    schedule: scheduleAutoSave,
    cancel: cancelAutoSave,
    pause: pauseAutoSave,
    resume: resumeAutoSave,
    flush: flushAutoSave,
  } = autoSave;
  scheduleAutoSaveRef.current = scheduleAutoSave;
  cancelAutoSaveRef.current = cancelAutoSave;

  /** 中央が DB を読む前の保存。本文が保存できなければ reject する。 */
  const flushOwnDrafts = async () => {
    try {
      await flushAutoSave();
    } catch (error) {
      // 題だけの保存の失敗は、中央の本文を上書きしないので止めない。
      if (contentDirtyRef.current) throw error;
    }
  };
  const flushOwnDraftsRef = useRef(flushOwnDrafts);
  flushOwnDraftsRef.current = flushOwnDrafts;
  // 中央が読む前に待つ口。欄が外れた後の保存も、決着まで残る。useAutoSave より後に
  // 宣言する（外れる時に、AutoSave の保存が先に始まる）。
  useEffect(() => {
    // この保存に失敗した中央が戻り方を決めるので、タブを開く操作を記録する。
    watchOpenedTabs();
    return registerDetailBodySave("snippet", snippet.id, () =>
      flushOwnDraftsRef.current(),
    );
  }, [snippet.id]);

  const { bodyReadOnly, openInCentralTab, bodyWriteBlocked } =
    useCenterBodyHandoff({
      kind: "snippet",
      entryId: snippet.id,
      center: "none",
      reloadToken: externalReloadNonce,
      flushOwnDrafts,
      loadBodyAfterCenter: async () => {
        // 手元の版より古い行は当てずに読み直す。
        let latest: Awaited<ReturnType<typeof getSnippet>>;
        for (let attempt = 1; ; attempt += 1) {
          latest = await getSnippet(getCurrentProjectId(), snippet.id);
          if (!latest || latest.version >= loadedVersionRef.current) break;
          if (attempt === MAX_BODY_RELOADS) {
            throw new Error("snippet stayed behind the editor version");
          }
        }
        return () => {
          // 書けていない本文の下書きがあれば残し、版も進めない（保存は衝突になる）。
          if (!latest || !editor || editor.isDestroyed) return;
          if (contentDirtyRef.current) return;
          draftBase.load({
            content: latest.content,
            ...(!titleDirtyRef.current && { title: latest.title }),
          });
          if (!titleDirtyRef.current) {
            savedTitleRef.current = latest.title;
            titleRef.current = latest.title;
            setTitle(latest.title);
            loadedVersionRef.current = latest.version;
          } else if (latest.title === savedTitleRef.current) {
            loadedVersionRef.current = latest.version;
          }
          reloadedContentRef.current = latest.content;
          isApplyingExternalUpdate.current = true;
          try {
            applyDetailContent(
              editor,
              readSnippetDetailContent(latest.content),
            );
            resetEditorHistory(editor.view);
          } finally {
            isApplyingExternalUpdate.current = false;
          }
        };
      },
    });
  bodyBlockedRef.current = bodyWriteBlocked;
  useLicenseEditableSync(
    editor,
    unreadable || bodyReadOnly,
    loadedFenceDocumentKey,
    loadedFenceProjectId,
  );
  // 上の hook の反映は再描画の後。中央の登録は通知の中で入力を止める。戻すのは
  // 描画の側（bodyReadOnly が外れて hook が同期する）で、ここでは戻さない。
  useEffect(() => {
    if (!editor) return;
    return subscribeCenterBodyClaims(() => {
      if (!editor.isDestroyed && isCenterBodyClaimed("snippet", snippet.id)) {
        editor.setEditable(false, false);
      }
    });
  }, [editor, snippet.id]);

  useLayoutEffect(() => {
    if (hasExternalConflict || isReloading) pauseAutoSave();
    else resumeAutoSave();
    if (isReloading && !hasExternalConflict) return resumeAutoSave;
  }, [
    documentKey,
    hasExternalConflict,
    isReloading,
    pauseAutoSave,
    resumeAutoSave,
  ]);

  // 保存できなかった下書きを、開き直した欄へ戻す（問 90）。
  const draftField = {
    snippetId: snippet.id,
    base: draftBase,
    autoSave,
    idle: () => !titleDirtyRef.current && !contentDirtyRef.current,
  };
  useSnippetFieldDraft({
    ...draftField,
    field: "title",
    dirty: titleDirtyRef,
    value: () => titleRef.current,
    canRestore: () => true,
    show: (value) => {
      titleRef.current = value;
      setTitle(value);
      markDirty("title");
    },
  });
  useSnippetFieldDraft({
    ...draftField,
    field: "content",
    dirty: contentDirtyRef,
    value: () => latestContentRef.current,
    // 中央が本文を持つ間と、その後の読み直しまでは戻さない。
    canRestore: () =>
      !!editor &&
      !editor.isDestroyed &&
      !unreadableRef.current &&
      !isBodyBlockedNow(),
    show: (value) => {
      if (!editor) return;
      latestContentRef.current = value;
      isApplyingExternalUpdate.current = true;
      try {
        applyDetailContent(editor, readSnippetDetailContent(value));
        resetEditorHistory(editor.view);
      } finally {
        isApplyingExternalUpdate.current = false;
      }
      markDirty("content");
    },
  });

  async function handleKeepMine() {
    const centralAtPress = isBodyBlockedNow();
    const workspace = getCurrentWorkspaceIdentity();
    const projectId = getCurrentProjectId();
    const held = holdConflict(documentKey);
    function assertKeepCurrent() {
      if (centralAtPress || isBodyBlockedNow()) return;
      const { conflicts } = useExternalWriteStore.getState();
      if (
        openDocumentRef.current !== documentKey ||
        projectId !== snippet.projectId ||
        getCurrentProjectId() !== projectId ||
        !workspace ||
        !isCurrentWorkspaceIdentity(workspace) ||
        findConflict(conflicts, documentStateKey) !== sharedConflict ||
        findConflict(conflicts, draftStateKey) !== draftConflict
      ) {
        // 正常終了すると詳細欄と共通帯が後着の競合まで解除してしまう。
        throw new AlreadyNotifiedSaveError("stale snippet keep");
      }
    }

    let latest: Snippet | undefined;
    try {
      latest = await getSnippet(projectId, snippet.id);
      await held.confirmRead();
    } finally {
      // 読取り失敗も、失効した押下からは通知しない。
      assertKeepCurrent();
    }
    if (!latest) {
      throw new Error(`Snippet '${snippet.id}' no longer exists`);
    }
    loadedVersionRef.current = latest.version;
    savedTitleRef.current = latest.title;
    // 打った欄のうち、書く値が土台と違うものだけを手元で変えた欄とする。
    const titleChanged =
      titleDirtyRef.current &&
      !draftBase.same("title", titleRef.current.trim() || snippet.title);
    // 数字のルビや文字中の改行は、保存した HTML を読み直すと doc が変わる。
    const revertedToSavedHtml =
      contentDirtyRef.current &&
      !!editor &&
      !editor.isDestroyed &&
      editor.getHTML() === draftBase.saved.content;
    const contentChanged =
      contentDirtyRef.current &&
      !revertedToSavedHtml &&
      !matchesSavedBody("keep");
    for (const [field, changed] of [
      ["title", titleChanged],
      ["content", contentChanged],
    ] as const) {
      if (field === "content" && bodyBlockedRef.current) continue;
      if (changed) draftBase.restored.delete(field);
      else draftBase.restored.add(field);
    }
    // 保存中に戻した本文は、先の保存が成功すれば書き直し、失敗すれば保存先と照合する。
    const keepContent =
      contentChanged || (contentDirtyRef.current && savingContentRef.current);
    titleDirtyRef.current = titleChanged;
    if (!bodyBlockedRef.current) contentDirtyRef.current = keepContent;
    if (!titleDirtyRef.current && !contentDirtyRef.current) {
      if (!bodyBlockedRef.current) cancelAutoSave();
      useEditorSessionStore
        .getState()
        .setDocumentDirty(documentKey, false, editorInstanceIdRef.current);
      // 戻した本文の保存予約だけを取り消し、外の本文が変わっていれば帯を残す。
      if (revertedToSavedHtml && !draftBase.same("content", latest.content))
        return false;
    }
    resumeAutoSave();
    if (titleChanged || (!bodyBlockedRef.current && keepContent)) {
      scheduleAutoSave();
      await flushAutoSave();
    }
    const assertSameDocument = () => {
      if (
        openDocumentRef.current !== documentKey ||
        getCurrentProjectId() !== projectId
      ) {
        throw new AlreadyNotifiedSaveError("stale snippet keep");
      }
    };
    try {
      held.assertCurrent();
      // 題の保存を待つ間に、帯の出ない書込みが通り過ぎた可能性がある。
      if (bodyBlockedRef.current) {
        await held.confirmRead();
        assertSameDocument();
      }
      // 本文は中央が持つ。題を書き切った後に、中央に版を取り直させて保存させる。
      if (bodyBlockedRef.current) await keepMineInStandaloneEditor(documentKey);
    } catch (error) {
      assertSameDocument();
      // 照合の間に中央の帯で解決されていれば、再開の合図はもう来ない。
      // 中央の保持が取りやめた時も、帯が残るなら自動保存は止めたままにする。
      if (
        hasExternalEditConflictForStateKey(documentStateKey) ||
        hasExternalEditConflictForStateKey(draftStateKey)
      ) {
        pauseAutoSave();
      }
      throw error;
    }
  }

  /** 読めない間は editor の中身ではなく原文。 */
  function storedContent() {
    return reloadedContentRef.current ?? snippet.content;
  }

  function handleInsertAtCursor() {
    // 読めない原文は本文へ挿し込めない（文字のまま入ってしまう）。
    if (unreadableRef.current) return;
    // 保存形式の HTML（<p> のタグ）ではなく doc の JSON を渡す。読むのは store 側。
    const content = editor ? JSON.stringify(editor.getJSON()) : snippet.content;
    const source = (snippet.contentSource as "ai" | "human") ?? "human";
    const success = insertFromSnippet(
      snippet.id,
      content,
      source,
      null,
      undefined,
      snippet.sourceChatMessageId,
    );
    if (success) {
      void incrementUsageCount(snippet.id);
      toast.success(t("snippets.inserted"));
    }
  }

  async function handleCopy() {
    try {
      const raw = storedContent();
      // 開くだけで正規化される平文の改行や壊れた段落は、編集前なら原文から取り出す。
      const liveDoc =
        editor &&
        !unreadableRef.current &&
        (isStoredHtml(raw) || !holdsBodyRef.current(raw))
          ? editor.getJSON()
          : undefined;
      await copyWithAttribution(
        exportPlainText(raw, liveDoc),
        (snippet.contentSource as AuthorshipSource) ?? "human",
      );
      toast.success(t("snippets.copied"));
    } catch {
      toast.error(t("snippets.copyFailed"));
    }
  }

  const tagsFit = useFitsInline();

  const sourceKey: keyof typeof SOURCE_ICON =
    snippet.contentSource === "ai"
      ? "ai"
      : snippet.contentSource === "human"
        ? "human"
        : "unknown";
  const SourceIcon = SOURCE_ICON[sourceKey];
  const sourceLabel =
    sourceKey === "ai"
      ? t("snippets.detail.sourceAi")
      : sourceKey === "human"
        ? t("snippets.detail.sourceHuman")
        : t("snippets.detail.sourceManual");

  return (
    <div
      ref={detailRef}
      data-testid="snippet-detail-content"
      className="flex h-full flex-col"
    >
      <ExternalEditConflictBanner
        nodeId={snippet.id}
        documentKey={draftConflictKey ?? documentKey}
        editorInstanceId={editorInstanceIdRef.current}
        // 共有の帯で保持を選んだ時も、下書きの衝突を残さない。
        onKeepMine={async () => {
          const hasDraft = titleDirtyRef.current || contentDirtyRef.current;
          if (draftConflictKey && !hasDraft) {
            const { bumpReloadNonce } = useExternalWriteStore.getState();
            setIsReloading(true);
            return bumpReloadNonce(draftConflictKey);
          }
          if ((await handleKeepMine()) === false) return false;
          draft.drop();
        }}
      />
      {/* ===== Header (Codex-aligned) ===== */}
      <div className="shrink-0 px-7 pt-3">
        {/* Kicker row: [source-icon + label] ... [insert][copy][scene?][history][delete] */}
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] uppercase tracking-[0.04em] text-muted-foreground">
            <SourceIcon
              className="h-3 w-3 shrink-0 text-muted-foreground/80"
              strokeWidth={2}
            />
            <span>{sourceLabel}</span>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              data-testid="snippet-insert-at-cursor"
              onClick={handleInsertAtCursor}
              disabled={unreadable}
              className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-40"
              title={t("snippets.detail.insertAtCursor")}
            >
              <TextCursorInput className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-testid="snippet-copy-button"
              onClick={handleCopy}
              className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
              title={t("snippets.contextMenu.copy")}
            >
              <Copy className="h-3.5 w-3.5" />
            </button>
            {snippet.sceneId && (
              <button
                type="button"
                data-testid="snippet-navigate-to-scene"
                onClick={() => setActiveScene(snippet.sceneId!)}
                className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                title={t("snippets.detail.goToScene")}
              >
                <FileText className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              data-testid="snippet-detail-history"
              onClick={() => {
                const content = unreadableRef.current
                  ? storedContent()
                  : (editor?.getHTML() ?? snippet.content);
                useRevisionStore
                  .getState()
                  .openHistory("snippet", snippet.id, content);
              }}
              className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
              title={t("editor.status.revisionHistory", "Revision History")}
            >
              <Clock className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-testid="snippet-detail-delete"
              onClick={() => onDelete(snippet.id)}
              className="rounded p-1.5 text-destructive hover:bg-destructive/10"
              title={t("common.delete")}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Hero row: title + tags (no avatar column for snippets) */}
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6">
          <div className="min-w-0">
            <input
              data-testid="snippet-detail-title"
              type="text"
              value={title}
              placeholder={t("snippets.detail.titlePlaceholder")}
              onChange={(e) => {
                setTitle(e.target.value);
                draftBase.edited.add("title");
                markDirty("title");
                scheduleAutoSave();
              }}
              className="-ml-1.5 block w-full rounded border border-transparent bg-transparent px-1.5 py-0.5 text-[26px] font-bold leading-[1.1] tracking-[-0.01em] text-foreground transition-colors hover:bg-accent/40 focus:border-transparent focus:bg-transparent focus:outline-none focus:ring-2 focus:ring-primary"
              style={{ fontFamily: "inherit" }}
            />

            {/* Tags row — individual pills if they fit, otherwise grouped chip */}
            <div
              ref={tagsFit.containerRef}
              data-testid="snippet-detail-tags"
              className="relative mt-2 min-w-0"
            >
              <TagsMeasure
                ref={tagsFit.measureRef}
                tags={selectedTags}
                addLabel={t("codex.tagSelector.addTag")}
              />
              {tagsFit.fits ? (
                <TagSelector
                  entityKind="snippet"
                  entryId={snippet.id}
                  entryType="snippet"
                  selectedTags={selectedTags}
                  onTagsChange={setSelectedTags}
                />
              ) : (
                <TagsChip
                  entityKind="snippet"
                  entryId={snippet.id}
                  entryType="snippet"
                  selectedTags={selectedTags}
                  onTagsChange={setSelectedTags}
                />
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ===== Body ===== */}
      <div
        className="flex-1 space-y-3 overflow-y-auto px-7 py-3 gx-corner-scroll"
        onCopy={(e) =>
          handleCopyWithAttribution(
            e,
            (snippet.contentSource as AuthorshipSource) ?? "human",
          )
        }
      >
        <div>
          <div className="mb-1 flex items-center justify-end">
            <button
              type="button"
              data-testid="snippet-open-in-editor"
              onClick={() =>
                openEditorDocument(
                  {
                    target: { kind: "snippet", documentId: snippet.id },
                    mode: "pinned",
                    revealEditor: true,
                    focusEditor: false,
                    syncSceneContext: false,
                  },
                  defaultEditorNavigationPorts,
                )
              }
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent"
              title={t("snippets.detail.openInEditor")}
            >
              <ExternalLink className="h-3 w-3" />
              {t("snippets.detail.openInEditor")}
            </button>
          </div>
          {openInCentralTab && (
            <p
              role="status"
              data-testid="snippet-body-center-notice"
              className="mb-1 text-[11px] text-muted-foreground"
            >
              {t("codex.detail.bodyOpenInCentralEditor")}
            </p>
          )}
          <div
            className="rounded-md border border-input bg-background p-2"
            // contenteditable は spellcheck 属性を祖先から継承する
            spellCheck={spellCheck}
          >
            {unreadable && <DetailUnreadableNotice />}
            <EditorContent editor={editor} hidden={unreadable} />
          </div>
          <CodexPopover editor={editor} />
        </div>

        {/* Metadata */}
        <div className="space-y-1 text-xs text-muted-foreground">
          <div>
            {t("snippets.detail.createdAt", {
              date: formatInstant(snippet.createdAt) ?? snippet.createdAt,
            })}
          </div>
          <div>
            {t("snippets.detail.usageCount", {
              count: snippet.usageCount ?? 0,
            })}
          </div>
        </div>

        {snippet.sourceChatMessageId && (
          <div
            data-testid="snippet-source-chat-link"
            className="flex items-center gap-1.5 rounded-md bg-muted/50 px-3 py-2 text-xs text-muted-foreground"
          >
            <MessageSquare className="h-3.5 w-3.5" />
            <span>
              {t("snippets.detail.sourceChat", {
                id: snippet.sourceChatMessageId,
              })}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------- measure-only stand-in (mirrors CodexEntryHeader.TagsMeasure) ---------- */

interface TagsMeasureProps {
  ref: React.Ref<HTMLDivElement>;
  tags: CodexTag[];
  addLabel: string;
}

function TagsMeasure({ ref, tags, addLabel }: TagsMeasureProps) {
  return (
    <div
      ref={ref}
      aria-hidden="true"
      style={{ width: "max-content" }}
      className="pointer-events-none invisible absolute left-0 top-0 flex flex-nowrap items-center gap-1"
    >
      {tags.map((tag) => (
        <span
          key={tag.id}
          className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
        >
          {tag.name}
          <span className="ml-0.5">×</span>
        </span>
      ))}
      <span className="rounded-full border border-dashed px-1.5 py-0.5 text-[10px]">
        {addLabel}
      </span>
    </div>
  );
}
