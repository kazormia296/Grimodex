import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useAiGate } from "@/features/ai-policy/useAiGate";
import type { AiOperationAuthority } from "@/features/ai-audit/projectScope";
import {
  confirmBeforeProjectCreate,
  ProjectCreateDeclinedError,
} from "@/features/project/projectCreateConfirm";
import {
  getCurrentProjectLanguage,
  useProjectStore,
} from "@/features/project/projectStore";
import { blockIfUnlicensed } from "@/features/license/gate";
import { useWorkspaceStore } from "@/features/workspace/store";
import { AiImportConfirmStep } from "../ai/AiImportConfirmStep";
import { AiImportReviewStep } from "../ai/AiImportReviewStep";
import {
  createAiImportReview,
  selectedCandidates,
  type AiImportReview,
} from "../ai/aiImportReview";
import {
  AiImportRun,
  estimateAiImportSends,
  INVALID_REPLY,
  NOT_SENT,
  type AiImportRunSnapshot,
} from "../ai/aiImportRun";
import {
  aiImportRecipients,
  captureAiImportAuthority,
  createAiImportSendPort,
  isAiImportAuthorityCurrent,
} from "../ai/aiImportSend";
import {
  AI_IMPORT_ACCEPT,
  AiImportLimitError,
  readAiImportSource,
} from "../ai/aiImportSource";
import type {
  AiImportCandidates,
  AiImportRoleChoice,
  AiImportSource,
} from "../ai/aiImportTypes";
import {
  AiImportPublishUnknownError,
  applyAiImport,
} from "../ai/applyAiImport";
import { listScenes } from "../ai/aiImportPartition";
import { importLimitMessageValues } from "../importFileLimits";
import {
  ImportAnalyzingPlaceholder,
  ImportDropzone,
  ImportFlowFooter,
  ImportInputSlot,
  ImportProgressBar,
} from "../importShared";

type Phase =
  | "pick"
  | "reading"
  | "confirm"
  | "analyzing"
  | "analyzed"
  | "review"
  | "importing"
  | "stopped";

interface Props {
  onClose: () => void;
  /** Leave even though the dialog is locked: the author pressed a button. */
  onComplete: () => void;
  onBusyChange?: (busy: boolean) => void;
}

const SECONDARY = "rounded px-3 py-1.5 text-sm hover:bg-accent";
const PRIMARY =
  "rounded bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:bg-primary/90 disabled:opacity-50";

function countOf(candidates: AiImportCandidates): number {
  return (
    listScenes(candidates.tree).length +
    candidates.codex.length +
    candidates.notes.length +
    candidates.snippets.length +
    candidates.threads.length +
    candidates.foreshadows.length
  );
}

/** Files → what would be sent → analysis → candidates → a new project. */
export function AiImportFlow({ onClose, onComplete, onBusyChange }: Props) {
  const { t } = useTranslation();
  const gate = useAiGate("analysis");
  const [phase, setPhase] = useState<Phase>("pick");
  const [source, setSource] = useState<AiImportSource | null>(null);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [roles, setRoles] = useState<ReadonlyMap<string, AiImportRoleChoice>>(
    new Map(),
  );
  const [language, setLanguage] = useState<"ja" | "en">(() =>
    getCurrentProjectLanguage() === "en" ? "en" : "ja",
  );
  const [snapshot, setSnapshot] = useState<AiImportRunSnapshot | null>(null);
  const [review, setReview] = useState<AiImportReview | null>(null);
  const [title, setTitle] = useState("");
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [error, setError] = useState<string | null>(null);
  const runRef = useRef<AiImportRun | null>(null);
  /** Settles when the last analysis has nothing in flight any more. */
  const settledRef = useRef<Promise<void>>(Promise.resolve());
  const authorityRef = useRef<AiOperationAuthority | null>(null);

  // An outside click must not throw away an analysis the author paid for.
  const locked = !["pick", "confirm", "stopped"].includes(phase);
  useEffect(() => {
    onBusyChange?.(locked);
  }, [locked, onBusyChange]);
  useEffect(
    () => () => {
      runRef.current?.cancel();
      onBusyChange?.(false);
    },
    [onBusyChange],
  );

  // Another project or workspace has another AI policy and audit trail.
  const watching =
    phase === "analyzing" || phase === "analyzed" || phase === "review";
  useEffect(() => {
    if (!watching) return;
    const check = (): void => {
      const authority = authorityRef.current;
      if (!authority || isAiImportAuthorityCurrent(authority)) return;
      runRef.current?.cancel();
      setReview(null);
      setError(t("import.ai.stoppedBySwitch"));
      setPhase("stopped");
    };
    const stops = [
      useProjectStore.subscribe(check),
      useWorkspaceStore.subscribe(check),
    ];
    return () => stops.forEach((stop) => stop());
  }, [t, watching]);

  const chosen = useMemo(
    () => source?.files.filter(({ key }) => !excluded.has(key)) ?? [],
    [excluded, source],
  );
  const sends = useMemo(
    () => estimateAiImportSends(chosen, roles),
    [chosen, roles],
  );
  const selected = useMemo(
    () => (review ? selectedCandidates(review) : null),
    [review],
  );

  const read = useCallback(
    async (input: readonly File[]) => {
      setError(null);
      setPhase("reading");
      try {
        const next = await readAiImportSource(input);
        if (next.files.length === 0) {
          setError(t("import.ai.noFiles"));
          setPhase("pick");
          return;
        }
        setSource(next);
        setTitle(next.suggestedTitle);
        setPhase("confirm");
      } catch (cause) {
        setError(
          cause instanceof AiImportLimitError
            ? t(
                `import.limits.${cause.violation}`,
                importLimitMessageValues(cause.violation, cause.context),
              )
            : t("import.ai.readFailed"),
        );
        setPhase("pick");
      }
    },
    [t],
  );

  const showReview = useCallback(
    (run: AiImportRun) => {
      try {
        setReview(
          createAiImportReview(
            run.result((number) => t("import.ai.untitledScene", { number })),
            chosen,
          ),
        );
        setPhase("review");
      } catch (cause) {
        console.error("AI import result could not be built", cause);
        setError(t("import.ai.resultFailed"));
        setPhase("stopped");
      }
    },
    [chosen, t],
  );

  const follow = useCallback(
    async (run: AiImportRun, work: () => Promise<void>) => {
      setSnapshot(run.snapshot());
      setPhase("analyzing");
      // A stopped analysis may still be waiting for its reply: one at a time.
      const current = settledRef.current.then(work);
      settledRef.current = current;
      await current;
      if (run.isCancelled || runRef.current !== run) return;
      if (run.snapshot().failed.length > 0) {
        setPhase("analyzed");
        return;
      }
      showReview(run);
    },
    [showReview],
  );

  const analyze = useCallback(() => {
    if (blockIfUnlicensed()) return;
    setError(null);
    let authority: AiOperationAuthority;
    try {
      authority = captureAiImportAuthority();
    } catch {
      setError(t("import.ai.needsProject"));
      return;
    }
    authorityRef.current = authority;
    const run: AiImportRun = new AiImportRun({
      files: chosen,
      roles,
      send: createAiImportSendPort({
        language,
        authority,
        isCancelled: () => run.isCancelled,
      }),
      onChange: (next) => {
        if (runRef.current === run) setSnapshot(next);
      },
    });
    runRef.current = run;
    void follow(run, () => run.start());
  }, [chosen, follow, language, roles, t]);

  const stop = useCallback(() => {
    runRef.current?.cancel();
    runRef.current = null;
    setSnapshot(null);
    setPhase("confirm");
  }, []);

  const openReview = useCallback(() => {
    const run = runRef.current;
    if (!run) return;
    showReview(run);
  }, [showReview]);

  const save = useCallback(async () => {
    const authority = authorityRef.current;
    if (!review || !selected || !authority) return;
    setError(null);
    try {
      await confirmBeforeProjectCreate();
    } catch (cause) {
      if (
        !(cause instanceof ProjectCreateDeclinedError) &&
        isAiImportAuthorityCurrent(authority)
      ) {
        setError(t("import.ai.saveFailed"));
      }
      return;
    }
    // The question above can outlast the project it was asked in.
    if (!isAiImportAuthorityCurrent(authority)) return;
    setPhase("importing");
    try {
      const saved = await applyAiImport({
        title: title.trim() || t("import.ai.defaultTitle"),
        language,
        files: chosen,
        selected,
        model: review.result.model,
        notesFolderTitle: t("import.ai.notesFolder"),
        isCurrent: () => isAiImportAuthorityCurrent(authority),
        onProgress: (done, total) => setProgress({ done, total }),
      });
      const counts = {
        scenes: saved.scenes,
        codex: saved.codex,
        notes: saved.notes,
        snippets: saved.snippets,
        threads: saved.threads,
        foreshadows: saved.foreshadows,
      };
      if (saved.openError) toast.warning(t("import.ai.savedNotOpened", counts));
      else toast.success(t("import.ai.saved", counts));
      onComplete();
    } catch (cause) {
      if (cause instanceof AiImportPublishUnknownError) {
        // Saving again after an unknown outcome could make a second copy.
        setError(t("import.ai.saveUnknown"));
        setPhase("stopped");
      } else if (!isAiImportAuthorityCurrent(authority)) {
        setError(t("import.ai.stoppedBySwitch"));
        setPhase("stopped");
      } else {
        setError(t("import.ai.saveFailed"));
        setPhase("review");
      }
    }
  }, [chosen, language, onComplete, review, selected, t, title]);

  const canAnalyze =
    gate.presentation === "enabled" && chosen.length > 0 && sends > 0;
  const gateText =
    gate.presentation === "enabled"
      ? null
      : (gate.tooltip ?? t("import.ai.policyOff"));

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {phase === "pick" && (
        <>
          <p className="text-sm text-muted-foreground">
            {t("import.ai.description")}
          </p>
          <ImportInputSlot>
            <ImportDropzone
              accept={AI_IMPORT_ACCEPT}
              hint={t("import.ai.dropzoneHint")}
              label={t("import.ai.dropzone")}
              multiple
              onFile={(file) => void read([file])}
              onFiles={(files) => void read([...files])}
            />
            <label
              className={`${SECONDARY} cursor-pointer self-start border border-border`}
            >
              {t("import.ai.pickFolder")}
              <input
                type="file"
                className="sr-only"
                data-testid="ai-import-folder"
                {...{ webkitdirectory: "" }}
                multiple
                onChange={(event) => {
                  const files = [...(event.target.files ?? [])];
                  event.target.value = "";
                  if (files.length > 0) void read(files);
                }}
              />
            </label>
          </ImportInputSlot>
        </>
      )}
      {phase === "reading" && <ImportAnalyzingPlaceholder />}

      {phase === "confirm" && source && (
        <AiImportConfirmStep
          source={source}
          excluded={excluded}
          roles={roles}
          sends={sends}
          recipients={aiImportRecipients(t)}
          language={language}
          onToggle={(key) =>
            setExcluded((current) => {
              const next = new Set(current);
              if (!next.delete(key)) next.add(key);
              return next;
            })
          }
          onRole={(key, role) =>
            setRoles((current) => new Map(current).set(key, role))
          }
          onLanguage={setLanguage}
        />
      )}

      {phase === "analyzing" && snapshot && (
        <>
          <ImportProgressBar
            progress={{
              done: snapshot.done,
              total: snapshot.total,
              currentName: snapshot.current || t("import.ai.classifying"),
            }}
          />
          <p className="text-xs text-muted-foreground">
            {t("import.ai.analyzingNote")}
          </p>
        </>
      )}

      {phase === "analyzed" && snapshot && (
        <div
          role="alert"
          className="space-y-2 rounded-md border border-border p-3 text-sm"
        >
          <p className="font-medium">
            {t("import.ai.someFailed", { count: snapshot.failed.length })}
          </p>
          <ul className="max-h-40 space-y-1 overflow-y-auto text-xs text-muted-foreground">
            {snapshot.failed.map((piece, index) => (
              <li key={index} className="break-all">
                {t(`import.ai.piece.${piece.kind}`)}: {piece.path} (
                {piece.error === INVALID_REPLY
                  ? t("import.ai.invalidReply")
                  : piece.error === NOT_SENT
                    ? t("import.ai.notSent")
                    : piece.error}
                )
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">
            {t("import.ai.someFailedNote")}
          </p>
        </div>
      )}

      {phase === "review" && review && (
        <>
          <label className="flex items-center gap-2 text-sm">
            {t("import.ai.projectTitle")}
            <input
              className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 text-sm"
              value={title}
              placeholder={t("import.ai.defaultTitle")}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <p className="text-xs text-muted-foreground">
            {t("import.ai.reviewNote")}
          </p>
          <AiImportReviewStep
            review={review}
            files={chosen}
            onChange={setReview}
          />
        </>
      )}

      {phase === "importing" && (
        <ImportProgressBar
          progress={{ ...progress, currentName: t("import.importing") }}
        />
      )}

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {phase === "confirm" && gateText && (
        <p className="text-sm text-destructive">{gateText}</p>
      )}

      <ImportFlowFooter>
        {(phase === "pick" || phase === "stopped") && (
          <button type="button" className={SECONDARY} onClick={onClose}>
            {t("import.close")}
          </button>
        )}
        {phase === "confirm" && (
          <>
            <button
              type="button"
              className={SECONDARY}
              onClick={() => {
                setSource(null);
                setExcluded(new Set());
                setRoles(new Map());
                setPhase("pick");
              }}
            >
              {t("import.ai.pickAgain")}
            </button>
            <button
              type="button"
              className={PRIMARY}
              disabled={!canAnalyze}
              onClick={analyze}
            >
              {t("import.ai.start")}
            </button>
          </>
        )}
        {phase === "analyzing" && (
          <button type="button" className={SECONDARY} onClick={stop}>
            {t("import.ai.stop")}
          </button>
        )}
        {phase === "analyzed" && (
          <>
            <button type="button" className={SECONDARY} onClick={stop}>
              {t("import.ai.discard")}
            </button>
            <button type="button" className={SECONDARY} onClick={openReview}>
              {t("import.ai.continueWithout")}
            </button>
            <button
              type="button"
              className={PRIMARY}
              disabled={gate.presentation !== "enabled"}
              onClick={() => {
                const run = runRef.current;
                if (run) void follow(run, () => run.retryFailed());
              }}
            >
              {t("import.ai.retry")}
            </button>
          </>
        )}
        {phase === "review" && selected && (
          <>
            <button type="button" className={SECONDARY} onClick={onComplete}>
              {t("import.ai.discard")}
            </button>
            <button
              type="button"
              className={PRIMARY}
              disabled={countOf(selected) === 0}
              onClick={() => void save()}
            >
              {t("import.ai.save", { count: countOf(selected) })}
            </button>
          </>
        )}
      </ImportFlowFooter>
    </div>
  );
}
