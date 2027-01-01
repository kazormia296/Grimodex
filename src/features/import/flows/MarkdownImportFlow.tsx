import { useState, useCallback, useEffect } from "react";
import {
  applyScopeDefaultAfterImport,
  type ScopeDefaultImportChoice,
} from "@/features/scene-scope-default/importApply";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { openFolderDialog } from "@/lib/dialog";
import {
  parseMarkdownSingle,
  parseMarkdownZip,
  parseMarkdownMulti,
  countFoldersInTree,
  countScenesInTree,
} from "../markdownParser";
import {
  ImportParsePreviewStep,
  type MarkdownPreview,
} from "../wizard/ImportParsePreviewStep";
import {
  importChapters,
  importTree,
  importProjectMetadata,
} from "../importApi";
import type { ImportProgress } from "../importApi";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { getProject } from "@/features/project/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { blockIfUnlicensed } from "@/features/license/gate";
import {
  ImportDropzone,
  ImportErrorList,
  ImportProgressBar,
  MetadataApplyPanel,
  type SimpleImportPhase,
  ImportInputSlot,
  ImportAnalyzingPlaceholder,
  ImportFlowFooter,
  useImportBusyChange,
  useImportFailureReset,
} from "../importShared";

import type { MarkdownImportMode } from "../importTypes";
import {
  importPrepareFailedMessage,
  importStoppedMessage,
  rethrowIfDestinationChanged,
  type ImportDestination,
} from "../importDestination";
import { prepareImportTarget, type ImportTarget } from "../importTarget";
import { ProjectCreateDeclinedError } from "@/features/project/projectCreateConfirm";
import {
  collectMarkdownFromDir,
  type CollectedFile,
} from "../markdownFolderReader";
import { readDir, readTextFile } from "@/lib/fs";
import { invoke, isTauri } from "@/lib/tauri";
import {
  hasAllowedImportExtension,
  importFileLimitViolation,
  importFolderLimitViolation,
  importLimitMessageValues,
} from "../importFileLimits";

interface Props {
  importTarget: ImportTarget;
  markdownMode: MarkdownImportMode;
  onMarkdownModeChange: (mode: MarkdownImportMode) => void;
  onClose: () => void;
  allowNativeFolderPicker?: boolean;
  enforceBrowserLimits?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onFailedChange?: (failed: boolean) => void;
  /** SDEF/1 R14: apply the Scope default to the imported scenes afterwards. */
  applyScopeDefault?: ScopeDefaultImportChoice;
}

async function readDirRecursive(
  dirPath: string,
  basePath: string,
): Promise<{ relPath: string; content: string }[]> {
  return collectMarkdownFromDir(dirPath, basePath, { readDir, readTextFile });
}

export function MarkdownImportFlow({
  importTarget,
  markdownMode,
  onMarkdownModeChange,
  onClose,
  allowNativeFolderPicker = true,
  enforceBrowserLimits = false,
  onBusyChange,
  onFailedChange,
  applyScopeDefault = false,
}: Props) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<MarkdownImportMode>(markdownMode);
  const [phase, setPhase] = useState<SimpleImportPhase>("idle");
  const [parsed, setParsed] = useState<MarkdownPreview | null>(null);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [applyMetadata, setApplyMetadata] = useState(false);
  const [outlineMode, setOutlineMode] = useState<
    "overwrite" | "append" | "skip"
  >("skip");
  const [hasExistingOutline, setHasExistingOutline] = useState(false);

  const reloadTree = useTreeStore((s) => s.loadTree);

  useImportBusyChange(phase, onBusyChange);
  useImportFailureReset(onFailedChange);

  useEffect(() => {
    setMode(markdownMode);
  }, [markdownMode]);

  useEffect(() => {
    if (importTarget === "newProject") {
      setHasExistingOutline(false);
      return;
    }
    void getProject(getCurrentProjectId()).then((p) => {
      setHasExistingOutline(Boolean(p?.outline?.trim()));
    });
  }, [importTarget]);

  const showPreview = useCallback((result: MarkdownPreview) => {
    setParsed(result);
    setPhase("preview");
  }, []);

  const handleSingleFile = useCallback(
    async (file: File) => {
      if (!hasAllowedImportExtension(file.name, ["md", "markdown"])) {
        toast.error(t("import.invalidMarkdown"));
        return;
      }
      const limitViolation = enforceBrowserLimits
        ? importFileLimitViolation(file, "text")
        : null;
      if (limitViolation) {
        toast.error(
          t(
            `import.limits.${limitViolation}`,
            importLimitMessageValues(limitViolation, "text"),
          ),
        );
        return;
      }
      setPhase("analyzing");
      try {
        const text = await file.text();
        showPreview({ ...parseMarkdownSingle(text), fileName: file.name });
      } catch {
        toast.error(t("import.invalidMarkdown"));
        setPhase("idle");
      }
    },
    [enforceBrowserLimits, showPreview, t],
  );

  const handleMultiZip = useCallback(
    async (file: File) => {
      const validExtension = enforceBrowserLimits
        ? hasAllowedImportExtension(file.name, ["zip"])
        : file.name.endsWith(".zip");
      if (!validExtension) {
        toast.error(t("import.invalidZip"));
        return;
      }
      const limitViolation = enforceBrowserLimits
        ? importFileLimitViolation(file, "archive")
        : null;
      if (limitViolation) {
        toast.error(
          t(
            `import.limits.${limitViolation}`,
            importLimitMessageValues(limitViolation, "archive"),
          ),
        );
        return;
      }
      setPhase("analyzing");
      try {
        const buffer = await file.arrayBuffer();
        showPreview(parseMarkdownZip(new Uint8Array(buffer)));
      } catch {
        toast.error(t("import.invalidZip"));
        setPhase("idle");
      }
    },
    [enforceBrowserLimits, showPreview, t],
  );

  const handleFolderPick = useCallback(async () => {
    // Tauri: フォルダピック + 走査を Rust 側 (import_pick_folder_markdown) で
    // 完結させる。renderer に fs:read capability を与えないため plugin-fs の
    // readDir/readTextFile は使わない（設計は src-tauri/src/commands/import_fs.rs）。
    if (isTauri()) {
      let files: CollectedFile[] | null;
      try {
        files = await invoke<CollectedFile[] | null>(
          "import_pick_folder_markdown",
        );
      } catch {
        toast.error(t("import.markdown.folderError"));
        return;
      }
      if (files === null) return; // ユーザーキャンセル
      setPhase("analyzing");
      if (files.length === 0) {
        toast.error(t("import.markdown.noFiles"));
        setPhase("idle");
        return;
      }
      showPreview(parseMarkdownMulti(files));
      return;
    }
    // Electron / browser: 従来どおりダイアログ + fs ラッパー経由で走査する。
    const path = await openFolderDialog();
    if (!path) return;
    setPhase("analyzing");
    try {
      const files = await readDirRecursive(path, path);
      if (files.length === 0) {
        toast.error(t("import.markdown.noFiles"));
        setPhase("idle");
        return;
      }
      showPreview(parseMarkdownMulti(files));
    } catch {
      toast.error(t("import.markdown.folderError"));
      setPhase("idle");
    }
  }, [showPreview, t]);

  const handleWebkitFiles = useCallback(
    async (files: FileList) => {
      const markdownFiles = Array.from(files).filter((file) =>
        enforceBrowserLimits
          ? hasAllowedImportExtension(file.name, ["md", "markdown"])
          : file.name.endsWith(".md") || file.name.endsWith(".markdown"),
      );
      if (!enforceBrowserLimits && markdownFiles.length === 0) {
        toast.error(t("import.markdown.noFiles"));
        return;
      }
      const limitViolation = enforceBrowserLimits
        ? importFolderLimitViolation(markdownFiles)
        : null;
      if (limitViolation) {
        toast.error(
          t(
            `import.limits.${limitViolation}`,
            importLimitMessageValues(limitViolation, "folder"),
          ),
        );
        return;
      }
      setPhase("analyzing");
      try {
        const entries: { relPath: string; content: string }[] = [];
        for (const file of markdownFiles) {
          const relPath = file.webkitRelativePath || file.name;
          entries.push({ relPath, content: await file.text() });
        }
        showPreview(parseMarkdownMulti(entries));
      } catch {
        toast.error(t("import.invalidMarkdown"));
        setPhase("idle");
      }
    },
    [enforceBrowserLimits, showPreview, t],
  );

  const runImport = useCallback(async () => {
    if (!parsed) return;
    if (blockIfUnlicensed()) return;
    setPhase("importing");
    setErrors([]);

    let destination: ImportDestination;
    try {
      destination = await prepareImportTarget(importTarget, {
        title: parsed.projectTitle,
      });
    } catch (error) {
      if (!(error instanceof ProjectCreateDeclinedError)) {
        toast.error(importPrepareFailedMessage(t, error));
      }
      setPhase("preview");
      return;
    }

    const allErrors: string[] = [];
    try {
      if (importTarget === "currentProject" && applyMetadata) {
        try {
          await importProjectMetadata(destination, {
            title: parsed.projectTitle,
          });
        } catch (err) {
          rethrowIfDestinationChanged(destination, err);
          allErrors.push(String(err));
        }
      }

      const importResult =
        parsed.chapters.length > 0
          ? await importChapters(destination, parsed.chapters, setProgress)
          : await importTree(destination, parsed.tree, setProgress);

      allErrors.push(...importResult.errors);
      await applyScopeDefaultAfterImport(
        destination,
        applyScopeDefault,
        importResult.sceneIds,
      );
      setErrors(allErrors);
      await reloadTree(getCurrentProjectId());

      const folders =
        parsed.chapters.length > 0
          ? parsed.chapters.length
          : countFoldersInTree(parsed.tree);
      const scenes =
        parsed.chapters.length > 0
          ? parsed.chapters.reduce((s, c) => s + c.scenes.length, 0)
          : countScenesInTree(parsed.tree);

      toast.success(
        t("import.markdown.success", {
          folders,
          scenes,
          imported: importResult.imported,
        }),
      );
      setPhase("done");
    } catch (error) {
      const stopped = importStoppedMessage(t, error, destination);
      setErrors([...allErrors, stopped ?? String(error)]);
      setProgress(null);
      toast.error(stopped ?? t("import.failed"));
      onFailedChange?.(true);
      setPhase("failed");
    }
  }, [
    parsed,
    importTarget,
    applyMetadata,
    t,
    reloadTree,
    onFailedChange,
    applyScopeDefault,
  ]);

  const clearLocalState = useCallback(() => {
    setPhase("idle");
    setParsed(null);
    setProgress(null);
    setErrors([]);
  }, []);

  const folderCount =
    parsed && parsed.chapters.length > 0
      ? parsed.chapters.length
      : parsed
        ? countFoldersInTree(parsed.tree)
        : 0;
  const sceneCount =
    parsed && parsed.chapters.length > 0
      ? parsed.chapters.reduce((s, c) => s + c.scenes.length, 0)
      : parsed
        ? countScenesInTree(parsed.tree)
        : 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {(phase === "idle" || phase === "preview") && (
        <ImportInputSlot>
          <div
            className="flex shrink-0 gap-1"
            role="tablist"
            aria-label={t("import.markdown.modeLabel")}
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === "single"}
              data-testid="import-markdown-single"
              onClick={() => {
                if (mode === "single") return;
                setMode("single");
                onMarkdownModeChange("single");
                clearLocalState();
              }}
              className={`rounded px-2 py-1 text-xs ${
                mode === "single"
                  ? "bg-primary text-primary-foreground"
                  : "bg-muted text-muted-foreground hover:bg-accent"
              }`}
            >
              {t("import.markdown.singleFile")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "multi"}
              data-testid="import-markdown-multi"
              onClick={() => {
                if (mode === "multi") return;
                setMode("multi");
                onMarkdownModeChange("multi");
                clearLocalState();
              }}
              className={`rounded px-2 py-1 text-xs ${
                mode === "multi"
                  ? "bg-primary text-primary-foreground"
                  : "bg-muted text-muted-foreground hover:bg-accent"
              }`}
            >
              {t("import.markdown.folderOrZip")}
            </button>
          </div>

          {mode === "single" ? (
            <>
              <ImportDropzone
                accept=".md,.markdown,text/markdown"
                onFile={(f) => void handleSingleFile(f)}
              />
              <p className="text-xs text-muted-foreground">
                {t("import.markdown.headingRule")}
              </p>
            </>
          ) : (
            <div className="flex flex-col gap-2">
              <ImportDropzone
                accept=".zip"
                hint={t("import.markdown.folderOrZipHint")}
                onFile={(f) => void handleMultiZip(f)}
              />
              <div className="flex flex-wrap items-center gap-2">
                <label className="cursor-pointer rounded border border-border px-3 py-1.5 text-sm hover:bg-accent">
                  {t("import.markdown.pickFolderBrowser")}
                  <input
                    type="file"
                    accept=".md,.markdown"
                    className="hidden"
                    {...({ webkitdirectory: "", multiple: true } as object)}
                    onChange={(e) => {
                      const files = e.target.files;
                      if (files?.length) void handleWebkitFiles(files);
                      e.target.value = "";
                    }}
                  />
                </label>
                {allowNativeFolderPicker && (
                  <button
                    type="button"
                    onClick={() => void handleFolderPick()}
                    className="rounded border border-border px-3 py-1.5 text-sm hover:bg-accent"
                  >
                    {t("import.markdown.pickFolder")}
                  </button>
                )}
              </div>
            </div>
          )}
        </ImportInputSlot>
      )}

      {phase === "analyzing" && <ImportAnalyzingPlaceholder />}

      {phase === "preview" && parsed && (
        <>
          <ImportParsePreviewStep
            markdown={parsed}
            folderCount={folderCount}
            sceneCount={sceneCount}
          />
          {importTarget === "newProject" ? (
            <p className="text-xs text-muted-foreground">
              {t("import.target.newProjectMetadataHint")}
            </p>
          ) : (
            <MetadataApplyPanel
              applyMetadata={applyMetadata}
              onApplyMetadataChange={setApplyMetadata}
              outlineMode={outlineMode}
              onOutlineModeChange={setOutlineMode}
              hasExistingOutline={hasExistingOutline}
            />
          )}
        </>
      )}

      {phase === "importing" && progress && (
        <ImportProgressBar progress={progress} />
      )}

      {phase === "done" && errors.length === 0 && (
        <div className="rounded-md border border-border p-4 text-sm text-muted-foreground">
          {t("import.doneSuccess")}
        </div>
      )}

      {(phase === "done" || phase === "failed") && (
        <ImportErrorList errors={errors} />
      )}

      {phase !== "importing" && (
        <ImportFlowFooter>
          {phase !== "done" && phase !== "failed" && (
            <button
              type="button"
              onClick={onClose}
              className="rounded px-3 py-1.5 text-sm hover:bg-accent"
            >
              {t("import.cancel")}
            </button>
          )}
          {phase === "preview" && (
            <button
              type="button"
              onClick={() => void runImport()}
              className="rounded bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:bg-primary/90"
            >
              {t("import.importButton")}
            </button>
          )}
          {(phase === "done" || phase === "failed") && (
            <button
              type="button"
              onClick={onClose}
              className="rounded bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:bg-primary/90"
            >
              {t("import.close")}
            </button>
          )}
        </ImportFlowFooter>
      )}

      {phase === "importing" && (
        <div className="flex justify-end">
          <span className="text-sm text-muted-foreground">
            {t("import.importing")}
          </span>
        </div>
      )}
    </div>
  );
}
