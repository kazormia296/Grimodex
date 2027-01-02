import { X } from "lucide-react";
import { useState, useEffect, useCallback } from "react";
import { AnimatedOverlay } from "@/components/ui/animated-overlay";
import { useTranslation } from "react-i18next";
import { useEditor, EditorContent, type JSONContent } from "@tiptap/react";
import { toast } from "sonner";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { useRevisionStore } from "./revisionStore";
import { getRecorderSessionId } from "@/features/timelapse/recorder";
import { guardInlineAiPending } from "@/features/editor/inlineAi/pendingGuard";
import { getReadonlyEditorExtensions } from "@/features/editor/extensions";
import { EditorContentSkeleton } from "@/features/editor/EditorContentSkeleton";
import { RevisionRowSkeletonList } from "@/components/ui/skeleton-patterns";
import type { RevisionMeta } from "./api";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { scheduleCommittedSceneIndex } from "@/features/semantic-search/sceneIndexAfterSave";
import { getNode } from "@/features/tree/api";
import { countSceneBodyCharsFromJson } from "@/features/editor/charCountForBody";
import { extractPlacedBeatPreviewFromString } from "@/features/editor/beat/placedBeatPreview";
import { restoreSceneRevisionNative } from "./revisionRestoreNative";
import { useTreeStore } from "@/features/tree/treeStore";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { isFileBackedNode } from "@/features/external-mount/externalRootStore";
import {
  readOverwritableSceneFile,
  writeRestoredSceneFile,
} from "@/features/external-mount/sceneFileRestore";
import { flushWriteBacksForScenes } from "@/features/external-mount/writeBack";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

interface RevisionListItemProps {
  revision: RevisionMeta;
  isSelected: boolean;
  onClick: () => void;
}

function RevisionListItem({
  revision,
  isSelected,
  onClick,
}: RevisionListItemProps) {
  const { t } = useTranslation();
  const isManual = revision.snapshotType === "manual";

  return (
    <button
      type="button"
      onClick={onClick}
      className={[
        "w-full text-left px-3 py-2 flex items-center gap-2 rounded text-sm transition-colors",
        isSelected
          ? "bg-primary/20 text-primary"
          : "hover:bg-muted text-foreground",
      ].join(" ")}
    >
      {/* dot marker for manual */}
      <span
        className={[
          "w-2 h-2 rounded-full flex-shrink-0",
          isManual ? "bg-primary" : "bg-transparent",
        ].join(" ")}
        aria-hidden="true"
      />
      <span className="flex-1 min-w-0">
        <span className="block truncate">
          {formatTimestamp(revision.createdAt)}
        </span>
        <span className="text-xs text-muted-foreground">
          {isManual ? t("revision.manual") : t("revision.auto")} · v
          {revision.versionNumber}
        </span>
      </span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Block-level diff helpers
// ---------------------------------------------------------------------------

function extractNodeText(node: JSONContent): string {
  if (node.type === "text") return node.text ?? "";
  if (node.type === "ruby") {
    return typeof node.attrs?.base === "string" ? node.attrs.base : "";
  }
  return (node.content ?? []).map(extractNodeText).join("");
}

function extractTopLevelTexts(contentString: string): string[] {
  try {
    const json = JSON.parse(contentString) as JSONContent;
    return (json.content ?? []).map(extractNodeText);
  } catch {
    return [];
  }
}

/** LCS-based block diff. Returns indices of unmatched blocks in each version. */
function computeBlockDiff(
  prevBlocks: string[],
  currBlocks: string[],
): { prevChanged: Set<number>; currChanged: Set<number> } {
  const m = prevBlocks.length;
  const n = currBlocks.length;
  const dp = Array.from({ length: m + 1 }, () =>
    new Array<number>(n + 1).fill(0),
  );
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] =
        prevBlocks[i - 1] === currBlocks[j - 1]
          ? dp[i - 1][j - 1] + 1
          : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  const prevMatched = new Set<number>();
  const currMatched = new Set<number>();
  let i = m,
    j = n;
  while (i > 0 && j > 0) {
    if (prevBlocks[i - 1] === currBlocks[j - 1]) {
      prevMatched.add(i - 1);
      currMatched.add(j - 1);
      i--;
      j--;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      i--;
    } else {
      j--;
    }
  }
  return {
    prevChanged: new Set(
      Array.from({ length: m }, (_, k) => k).filter((k) => !prevMatched.has(k)),
    ),
    currChanged: new Set(
      Array.from({ length: n }, (_, k) => k).filter((k) => !currMatched.has(k)),
    ),
  };
}

// ---------------------------------------------------------------------------
// Preview Panel
// ---------------------------------------------------------------------------

interface PreviewPanelProps {
  content: string | null;
  prevContent: string | null;
  isLoading: boolean;
  showDiff: boolean;
}

function PreviewPanel({
  content,
  prevContent,
  isLoading,
  showDiff,
}: PreviewPanelProps) {
  const { t } = useTranslation();
  const currentEditor = useEditor({
    extensions: getReadonlyEditorExtensions(),
    editable: false,
    content: "",
  });

  const prevEditor = useEditor({
    extensions: getReadonlyEditorExtensions(),
    editable: false,
    content: "",
  });

  useEffect(() => {
    if (!currentEditor) return;
    if (!content) {
      currentEditor.commands.setContent("");
      return;
    }
    try {
      currentEditor.commands.setContent(JSON.parse(content) as object);
    } catch {
      currentEditor.commands.setContent(content);
    }
  }, [currentEditor, content]);

  useEffect(() => {
    if (!prevEditor) return;
    if (!prevContent) {
      prevEditor.commands.setContent("");
      return;
    }
    try {
      prevEditor.commands.setContent(JSON.parse(prevContent) as object);
    } catch {
      prevEditor.commands.setContent(prevContent);
    }
  }, [prevEditor, prevContent]);

  // Apply block-level diff highlights after content is set
  useEffect(() => {
    if (!showDiff || !content || !prevContent || !currentEditor || !prevEditor)
      return;
    const prevTexts = extractTopLevelTexts(prevContent);
    const currTexts = extractTopLevelTexts(content);
    const { prevChanged, currChanged } = computeBlockDiff(prevTexts, currTexts);
    // setTimeout(0) ensures ProseMirror has finished updating the DOM
    const handle = window.setTimeout(() => {
      Array.from(prevEditor.view.dom.children).forEach((el, idx) => {
        (el as HTMLElement).classList.toggle(
          "diff-block-remove",
          prevChanged.has(idx),
        );
      });
      Array.from(currentEditor.view.dom.children).forEach((el, idx) => {
        (el as HTMLElement).classList.toggle(
          "diff-block-add",
          currChanged.has(idx),
        );
      });
    }, 0);
    return () => window.clearTimeout(handle);
  }, [currentEditor, prevEditor, content, prevContent, showDiff]);

  if (isLoading) {
    return (
      <div
        className="flex h-full items-center justify-center p-4"
        data-testid="revision-preview-loading"
      >
        <EditorContentSkeleton />
      </div>
    );
  }

  if (!content) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground text-sm">
        {t("revision.selectRevision")}
      </div>
    );
  }

  if (showDiff && prevContent) {
    return (
      <div className="flex h-full overflow-hidden">
        <div className="flex flex-col flex-1 overflow-hidden border-r border-border">
          <div className="px-3 py-1 text-xs text-muted-foreground bg-muted/30 border-b border-border flex-shrink-0">
            {t("revision.prevVersion")}
          </div>
          <div className="flex-1 overflow-auto p-4 prose prose-sm dark:prose-invert max-w-none">
            <EditorContent editor={prevEditor} />
          </div>
        </div>
        <div className="flex flex-col flex-1 overflow-hidden">
          <div className="px-3 py-1 text-xs text-muted-foreground bg-muted/30 border-b border-border flex-shrink-0">
            {t("revision.thisVersion")}
          </div>
          <div className="flex-1 overflow-auto p-4 prose prose-sm dark:prose-invert max-w-none">
            <EditorContent editor={currentEditor} />
          </div>
        </div>
      </div>
    );
  }

  if (showDiff && !prevContent) {
    return (
      <div className="flex flex-col h-full overflow-hidden">
        <div className="px-3 py-1.5 text-xs text-muted-foreground bg-muted/30 border-b border-border flex-shrink-0">
          {t("revision.noPrevVersion")}
        </div>
        <div className="flex-1 overflow-auto p-4 prose prose-sm dark:prose-invert max-w-none">
          <EditorContent editor={currentEditor} />
        </div>
      </div>
    );
  }

  return (
    <div className="h-full overflow-auto p-4 prose prose-sm dark:prose-invert max-w-none">
      <EditorContent editor={currentEditor} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main Modal
// ---------------------------------------------------------------------------

export function RevisionHistoryModal() {
  const { t } = useTranslation();
  const {
    isOpen,
    entityType,
    entityId,
    currentContent,
    revisions,
    selectedRevisionId,
    selectedContent,
    isLoadingContent,
    isLoadingRevisions,
    hasMore,
    closeHistory,
    loadMore,
    selectRevision,
  } = useRevisionStore();

  const [showDiff, setShowDiff] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [prevRevisionContent, setPrevRevisionContent] = useState<string | null>(
    null,
  );

  // Reset local state when modal opens/closes
  useEffect(() => {
    if (!isOpen) {
      setShowDiff(false);
      setConfirmRestore(false);
      setPrevRevisionContent(null);
    }
  }, [isOpen]);

  // Fetch previous revision content for diff display
  useEffect(() => {
    if (!showDiff) {
      setPrevRevisionContent(null);
      return;
    }
    let cancelled = false;
    async function fetchPrev() {
      if (selectedRevisionId === null) {
        // Current version: compare against latest saved revision
        if (revisions.length > 0) {
          const { getRevision } = await import("./api");
          const rev = await getRevision(revisions[0].id);
          if (!cancelled) setPrevRevisionContent(rev?.content ?? null);
        } else {
          if (!cancelled) setPrevRevisionContent(null);
        }
      } else {
        const idx = revisions.findIndex((r) => r.id === selectedRevisionId);
        const prevRevision = revisions[idx + 1];
        if (prevRevision) {
          const { getRevision } = await import("./api");
          const rev = await getRevision(prevRevision.id);
          if (!cancelled) setPrevRevisionContent(rev?.content ?? null);
        } else {
          if (!cancelled) setPrevRevisionContent(null);
        }
      }
    }
    fetchPrev().catch(console.error);
    return () => {
      cancelled = true;
    };
  }, [showDiff, selectedRevisionId, revisions]);

  // ---- Restore logic ----
  const selectedRevisionMeta = revisions.find(
    (r) => r.id === selectedRevisionId,
  );

  const handleRestoreClick = () => {
    setConfirmRestore(true);
  };

  const handleRestoreConfirm = useCallback(async () => {
    if (!selectedContent || !selectedRevisionId || !entityId || !entityType) {
      return;
    }
    // Gate C1 intentionally exposes only the typed Scene aggregate. Other
    // revision surfaces remain read-only until they gain equivalent Native
    // authority instead of falling back to renderer-composed writes.
    if (entityType !== "scene") {
      toast.error(t("revision.restoreFailed"));
      return;
    }
    if (guardInlineAiPending()) return;

    setIsRestoring(true);
    try {
      // 書き戻し待ちを先に済ませる（終わると場面の版が変わる）。
      await flushWriteBacksForScenes([entityId]);
      const node = await getNode(entityId);
      const fileUri = isFileBackedNode(node?.sourceUri)
        ? node!.sourceUri!
        : null;
      // 開いている画面と同じ key で、未保存の確認と再読込をする。
      const documentKey = {
        kind: "tree" as const,
        id: entityId,
        storage: fileUri ? ("file" as const) : ("database" as const),
      };
      if (
        !node ||
        node.projectId !== getCurrentProjectId() ||
        typeof node.content !== "string"
      ) {
        throw new Error("Revision restore scene authority is unavailable");
      }
      if (useEditorSessionStore.getState().isDocumentDirty(documentKey)) {
        throw new Error("Save the current scene before restoring a revision");
      }
      const checkedFile = fileUri
        ? await readOverwritableSceneFile(entityId, fileUri, node.content)
        : null;
      if (fileUri && checkedFile === null) {
        toast.error(t("revision.restoreFileChanged"));
        return;
      }
      await restoreSceneRevisionNative({
        requestId: crypto.randomUUID(),
        sessionId: getRecorderSessionId(),
        projectId: node.projectId,
        entityType: "scene",
        entityId,
        revisionId: selectedRevisionId,
        content: selectedContent,
        currentContent: node.content,
        expectedVersion: node.version,
        charCount: countSceneBodyCharsFromJson(selectedContent),
        placedBeatPreview: (() => {
          const preview = extractPlacedBeatPreviewFromString(selectedContent);
          return preview === "[]" ? null : preview;
        })(),
      });

      // file の正常時は書き戻し側が予約する。失敗しても DB の復元は確定済み。
      const schedule = () => {
        if (node.projectId === getCurrentProjectId())
          scheduleCommittedSceneIndex(entityId);
      };
      if (!fileUri) schedule();
      // 開いている画面は、Native の確定の後に文書ごとの再読込で変える。主の
      // エディタへ直接入れると、分割表示で別の場面の画面を書き換える。
      notifySameRendererDocumentWrite(documentKey, {
        domain: "revision",
        opType: "content.restore",
        entityId,
      });
      let fileWritten = true;
      if (fileUri) {
        try {
          // 復元は、破棄した設置の印を外して書く。file も DB に入った本文から書く。
          const restored = await getNode(entityId);
          if (typeof restored?.content !== "string")
            throw new Error("The restored body could not be read");
          await writeRestoredSceneFile(
            entityId,
            fileUri,
            restored.content,
            checkedFile!,
          );
        } catch (writeError) {
          fileWritten = false;
          schedule();
          debugLog.error(
            "RevisionHistory",
            "restored file was not written",
            errorDetail(writeError),
          );
        }
      }
      try {
        await useTreeStore.getState().reloadTreeOrThrow(node.projectId);
      } catch (projectionError) {
        // Native already committed. Never report the domain operation as
        // failed (which could invite a duplicate restore).
        debugLog.error(
          "RevisionHistory",
          "restore committed but renderer resync failed",
          errorDetail(projectionError),
        );
      }

      setConfirmRestore(false);
      if (fileWritten) toast.success(t("revision.restored"));
      else toast.error(t("revision.restoredFileNotWritten"));
      closeHistory();
    } catch (err) {
      debugLog.error("RevisionHistory", "restore failed", errorDetail(err));
      toast.error(t("revision.restoreFailed"));
    } finally {
      setIsRestoring(false);
    }
  }, [
    selectedContent,
    entityId,
    entityType,
    selectedRevisionId,
    closeHistory,
    t,
  ]);

  const isCurrentVersionSelected = selectedRevisionId === null;
  const canRestore = !isCurrentVersionSelected && !!selectedContent;

  return (
    <>
      {isOpen && confirmRestore && selectedRevisionMeta && (
        <div
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center"
          data-blocking-confirm="snapshot-restore"
        >
          <div className="bg-background rounded-lg border border-border shadow-xl p-6 w-[440px] max-w-[95vw]">
            <h2 className="text-base font-semibold mb-3">
              {t("revision.restoreTitle")}
            </h2>
            <p className="text-sm text-muted-foreground mb-6">
              {formatTimestamp(selectedRevisionMeta.createdAt)}{" "}
              {t("revision.restoreConfirmMsg")}
              <br />
              {t("revision.restoreNote")}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="px-3 py-1.5 text-sm rounded border border-border hover:bg-muted transition-colors"
                onClick={() => setConfirmRestore(false)}
                disabled={isRestoring}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="px-3 py-1.5 text-sm rounded bg-primary text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50"
                onClick={handleRestoreConfirm}
                disabled={isRestoring}
              >
                {isRestoring
                  ? t("revision.restoring")
                  : t("revision.restoreAction")}
              </button>
            </div>
          </div>
        </div>
      )}
      <AnimatedOverlay
        open={isOpen && !confirmRestore}
        onClose={closeHistory}
        className={[
          "bg-background rounded-lg border border-border shadow-xl h-[70vh] flex flex-col",
          showDiff ? "w-[1200px] max-w-[98vw]" : "w-[900px] max-w-[95vw]",
        ].join(" ")}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-border flex-shrink-0">
          <h2 className="text-base font-semibold">
            {t("revision.historyTitle")}
          </h2>
          <button
            type="button"
            aria-label={t("common.close")}
            className="text-muted-foreground hover:text-foreground transition-colors"
            onClick={closeHistory}
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>

        {/* Body: left preview + right list */}
        <div className="flex flex-1 overflow-hidden">
          {/* Left: preview */}
          <div className="flex flex-col flex-1 border-r border-border overflow-hidden">
            {/* Diff toggle */}
            <div className="flex items-center gap-2 px-4 py-2 border-b border-border flex-shrink-0">
              <label className="flex items-center gap-1.5 text-sm cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={showDiff}
                  onChange={(e) => setShowDiff(e.target.checked)}
                  className="rounded"
                />
                {t("revision.showDiff")}
              </label>
            </div>

            {/* Preview content */}
            <div className="flex-1 overflow-hidden">
              <PreviewPanel
                content={
                  isCurrentVersionSelected ? currentContent : selectedContent
                }
                prevContent={prevRevisionContent}
                isLoading={isLoadingContent}
                showDiff={showDiff}
              />
            </div>
          </div>

          {/* Right: revision list */}
          <div className="w-72 flex flex-col flex-shrink-0 overflow-hidden">
            <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
              {/* Current version entry */}
              <button
                type="button"
                onClick={() => selectRevision(null)}
                className={[
                  "w-full text-left px-3 py-2 flex items-center gap-2 rounded text-sm transition-colors",
                  isCurrentVersionSelected
                    ? "bg-primary/20 text-primary"
                    : "hover:bg-muted text-foreground",
                ].join(" ")}
              >
                <span className="w-2 h-2 rounded-full flex-shrink-0 bg-transparent" />
                <span>
                  <span className="block font-medium">
                    {t("revision.currentVersion")}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {t("revision.unsavedChanges")}
                  </span>
                </span>
              </button>

              {/* Saved revisions */}
              {isLoadingRevisions ? (
                <RevisionRowSkeletonList testId="revision-list-loading" />
              ) : (
                revisions.map((rev) => (
                  <RevisionListItem
                    key={rev.id}
                    revision={rev}
                    isSelected={selectedRevisionId === rev.id}
                    onClick={() => selectRevision(rev.id)}
                  />
                ))
              )}

              {/* Load more */}
              {!isLoadingRevisions && hasMore && (
                <button
                  type="button"
                  className="w-full text-center py-2 text-xs text-muted-foreground hover:text-foreground transition-colors"
                  onClick={loadMore}
                >
                  {t("revision.loadMore")}
                </button>
              )}

              {!isLoadingRevisions && revisions.length === 0 && (
                <p className="text-xs text-muted-foreground px-3 py-4 text-center">
                  {t("revision.noRevisions")}
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-border flex-shrink-0">
          <button
            type="button"
            className="px-3 py-1.5 text-sm rounded border border-border hover:bg-muted transition-colors"
            onClick={closeHistory}
          >
            {t("common.close")}
          </button>
          <button
            type="button"
            className="px-3 py-1.5 text-sm rounded bg-primary text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            onClick={handleRestoreClick}
            disabled={!canRestore}
          >
            {t("revision.restoreToThis")}
          </button>
        </div>
      </AnimatedOverlay>
    </>
  );
}
