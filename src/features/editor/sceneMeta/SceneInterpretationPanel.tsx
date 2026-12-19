import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import type { SceneProposalItem } from "@/application/narrative-extraction/nativeApi";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { tryAcquireChronicleAction } from "@/features/chronicle/chronicleActionLock";
import {
  discardAppliedChronicleCardResults,
  isChronicleImportUnconfirmed,
} from "@/features/chronicle/chronicleCardFeedback";
import { ChronicleBatchApplyStatus } from "@/features/chronicle/ChronicleBatchApplyStatus";
import {
  ChronicleSameBatchOutcomeNote,
  type SameBatchOutcome,
} from "@/features/chronicle/ChronicleSameBatchOutcomeNote";
import { SAME_BATCH_TEXT } from "@/features/chronicle/chronicleSameBatch";
import {
  chronicleActionResultText,
  ensureChronicleActionResultTranslations,
} from "@/features/chronicle/chronicleActionResultText";
import { reapproveInChunks } from "@/features/chronicle/chronicleReapproveAll";
import { refreshChronicleReviewAfterSceneWrite } from "@/features/chronicle/refreshChronicleReviewAfterSceneWrite";
import {
  describeReapprovalReason,
  describeRemoval,
  type ReapprovalTranslate,
} from "@/features/chronicle/chronicleReapprovalText";
import {
  approveAndApplyChronicleProposal,
  recordChronicleProposalRejectionOrHold,
  resolveChronicleProposalCandidates,
  resolveChronicleProposalDuplicate,
  retryChronicleProposalApply,
  type ChronicleProposalActionResult,
} from "@/features/chronicle/extraction/chronicleProposalActions";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { CollapsibleSection } from "@/features/layout/CollapsibleSection";
import { useProjectStore } from "@/features/project/projectStore";
import {
  getAllProjectScenesInOrder,
  useTreeStore,
} from "@/features/tree/treeStore";
import {
  getCurrentWorkspaceIdentity,
  subscribeCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  candidateAnswersOpen,
  chronicleStateText,
  currentSceneCardResult,
  duplicateNoteText,
  reapprovalTargets,
  relatedUseNote,
  reviewStateText,
  sceneCardButtons,
  sourceStateText,
  type InterpretationTranslate,
  type SceneCardAction,
  type SceneCardResult,
} from "./sceneProposalPresentation";
import { useSceneProposals } from "./useSceneProposals";
import { useSceneBatch } from "./useSceneBatch";
import { useSceneEventTitles } from "./useSceneEventTitles";
import {
  SceneEventCandidates,
  type CandidateAnswerHandler,
} from "./SceneEventCandidates";
import {
  clearSceneBatch,
  runSceneBatch,
  sceneBatchKey,
  stopSceneBatch,
} from "./sceneBatchStore";
import {
  openSameTargets,
  readSceneSameTargets,
  runSceneSameBatch,
  type SceneSameRead,
  type SceneSameTarget,
} from "./sceneSameBatch";
import { ensureSceneInterpretationTranslations } from "./sceneInterpretationTranslations";
import type { SceneInterpretationSectionProps } from "./SceneInterpretationSection";

const PREFIX = "editor.sceneDetail.interpretation";
const getWorkspacePath = () => getCurrentWorkspaceIdentity()?.path ?? null;

// Install the translations for the panel body when its chunk loads.
ensureSceneInterpretationTranslations();
ensureChronicleActionResultTranslations();
/** Quotes shown per card; the rest is said as a count, not hidden silently. */
const QUOTES_SHOWN = 2;
const BUTTON_CLASS =
  "max-w-full whitespace-normal rounded border border-border px-1.5 py-0.5 text-left [overflow-wrap:anywhere] hover:bg-muted disabled:opacity-50";

interface SceneInterpretationPanelProps extends SceneInterpretationSectionProps {
  readonly initialOpen?: boolean;
  readonly onMounted?: () => void;
}

type ReapproveState =
  | { readonly kind: "idle" }
  | { readonly kind: "running" }
  | {
      readonly kind: "done";
      readonly approved: number;
      readonly skipped: number;
      readonly failed: number;
      readonly stopped: boolean;
    }
  | { readonly kind: "failed" };

function isApprovedUnapplied(item: SceneProposalItem) {
  return (
    item.reviewState === "approved" && item.chronicleState === "not-applied"
  );
}

/** U4c: the same call as the review's; `existingEventId` only for 「同じ」. */
function candidatesAnswer(
  ref: Parameters<typeof resolveChronicleProposalCandidates>[0],
  {
    choice,
    candidateEventIds,
    existingEventId,
  }: Extract<SceneCardAction, { kind: "resolve-candidates" }>,
) {
  return existingEventId === undefined
    ? resolveChronicleProposalCandidates(ref, choice, candidateEventIds)
    : resolveChronicleProposalCandidates(
        ref,
        choice,
        candidateEventIds,
        existingEventId,
      );
}

/**
 * The duplicate choice. The numbers go only when the card carries them, which is the one
 * row on screen for 「同じ」; otherwise the call is as before.
 */
function duplicateAnswer({
  review,
  choice,
  candidateEventIds,
  existingEventId,
}: Extract<SceneCardAction, { kind: "resolve" }>) {
  return candidateEventIds === undefined
    ? resolveChronicleProposalDuplicate(review, choice)
    : resolveChronicleProposalDuplicate(
        review,
        choice,
        candidateEventIds,
        existingEventId,
      );
}

/**
 * SRA/1 段 6 PR 2: the section 「この場面の解釈」 of the Scene detail pane.
 *
 * Closed by default; nothing is read until it is opened (S1). It lists the
 * proposals whose evidence is in this Scene (S2), each with three separate,
 * worded states (S3), and says when Native keeps one out of 関連する過去シーン
 * (S4). It shows Native's judgements as they are.
 */
export function SceneInterpretationPanel({
  projectId,
  sceneId,
  sceneTitleOf,
  refreshKey,
  initialOpen,
  onMounted,
}: SceneInterpretationPanelProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(initialOpen ?? false);
  const [results, setResults] = useState<ReadonlyMap<string, SceneCardResult>>(
    new Map(),
  );
  const workspacePath = useSyncExternalStore(
    subscribeCurrentWorkspaceIdentity,
    getWorkspacePath,
  );
  const { key, batch, anotherBatch, batchActive } = useSceneBatch(
    workspacePath,
    projectId,
    sceneId,
    open,
    setResults,
  );
  const proposals = useSceneProposals({
    workspacePath,
    projectId,
    sceneId,
    enabled: open,
    refreshKey,
    completedBatchVersion:
      batch?.status.kind === "done" && projectId === getCurrentProjectId()
        ? batch.version
        : undefined,
  });
  const [reapprove, setReapprove] = useState<ReapproveState>({ kind: "idle" });
  const [busy, setBusy] = useState(false);
  const writesDisabled = busy || batchActive || anotherBatch;
  const generation = useRef<symbol | null>(null);
  const onMountedRef = useRef(onMounted);
  onMountedRef.current = onMounted;
  useLayoutEffect(() => {
    generation.current = Symbol();
    setReapprove({ kind: "idle" });
    setBusy(false);
    return () => {
      generation.current = null;
    };
  }, [workspacePath, projectId, sceneId]);
  useEffect(() => {
    onMountedRef.current?.();
  }, []);
  const { items, status, hasMore, loadingMore, error } = proposals;
  useLayoutEffect(() => {
    if (!results.size) return;
    const next = discardAppliedChronicleCardResults(
      results,
      items
        .filter((item) => item.chronicleState === "applied")
        .map((item) => item.proposalId),
    );
    if (next !== results)
      setResults((current) => (current === results ? next : current));
  }, [items, results]);

  const eventTitles = useSceneEventTitles({
    workspacePath,
    projectId,
    sceneId,
    enabled: open,
    items,
  });

  // U4d (scene): the "前と同じ扱いにする" count. It is read only while the section is
  // open, after the whole list is read (sceneSameBatch.ts). Nothing shows until a read
  // ends; a read that stops or fails shows nothing at all.
  const [sameRead, setSameRead] = useState<{
    readonly key: string;
    readonly items: readonly SceneProposalItem[];
    readonly read: SceneSameRead;
  } | null>(null);
  const [sameOutcome, setSameOutcome] = useState<SameBatchOutcome | null>(null);
  // Counts the scene again after a press whose list read failed (the list may still show it open).
  const [sameGeneration, setSameGeneration] = useState(0);
  const sameReadToken = useRef<symbol | null>(null);
  const sameKey =
    workspacePath && projectId && sceneId
      ? sceneBatchKey(workspacePath, projectId, sceneId)
      : null;
  const listReady = status === "ready";
  // The press's result belongs to the scene it was pressed in: a change of the scene drops it.
  useEffect(() => {
    setSameOutcome(null);
  }, [sameKey]);
  useEffect(() => {
    // Nothing is shown while the count is not read: closed, no scene, or the list is loading.
    if (!open || !sameKey || !projectId || !sceneId || !listReady) {
      setSameRead(null);
      return;
    }
    const token = Symbol();
    sameReadToken.current = token;
    setSameRead(null);
    void readSceneSameTargets({
      projectId,
      sceneId,
      shouldStop: () =>
        sameReadToken.current !== token || getCurrentProjectId() !== projectId,
    }).then((read) => {
      if (sameReadToken.current === token)
        setSameRead({ key: sameKey, items, read });
    });
    return () => {
      if (sameReadToken.current === token) sameReadToken.current = null;
    };
    // A change of the list is a change of the count: the whole list is read again. So is a
    // press whose list read failed (`sameGeneration`).
  }, [open, sameKey, projectId, sceneId, listReady, items, sameGeneration]);
  // A count made for an earlier list is not shown, even for the one render before the read ends.
  const sameTargets =
    sameKey !== null &&
    sameRead?.key === sameKey &&
    sameRead.items === items &&
    sameRead.read.kind === "ready"
      ? openSameTargets(sameRead.read.targets, results)
      : null;

  if (!projectId || !sceneId) return null;

  const text: InterpretationTranslate = (key, fallback, values) =>
    t(key, fallback, values);
  const resultText = (result: ChronicleProposalActionResult) =>
    chronicleActionResultText(
      t,
      result,
      result.kind === "failed" && result.evidenceChanged
        ? result.changedSceneIds.flatMap((id) => sceneTitleOf(id) || [])
        : [],
    );
  let batchDetails;
  if (batch?.status.kind === "done") {
    const loaded = new Set(items.map((item) => item.proposalId));
    batchDetails = batch.status.result.items.flatMap(({ ref, result }) => {
      if (result.kind !== "failed" || loaded.has(ref.proposalId)) return [];
      return [{ id: ref.proposalId, text: resultText(result) }];
    });
  }
  const targets = reapprovalTargets(items);
  const canApplyItem = (item: SceneProposalItem) =>
    isApprovedUnapplied(item) &&
    !isChronicleImportUnconfirmed(results.get(item.proposalId));
  const canApply = hasMore || items.some(canApplyItem);

  const countText =
    status === "ready" || items.length > 0
      ? hasMore
        ? t(`${PREFIX}.countMore`, "{{count}} 件以上", { count: items.length })
        : t(`${PREFIX}.count`, "{{count}} 件", { count: items.length })
      : null;

  const run = async (
    operation: (
      isCurrent: () => boolean,
      release: () => void,
      isProjectCurrent: () => boolean,
    ) => Promise<void>,
    trigger?: HTMLButtonElement,
  ) => {
    if (!open) return;
    const started = generation.current;
    const authority = captureMutationAuthority(projectId, getCurrentProjectId);
    const isProjectCurrent = () => isCurrentMutationAuthority(authority);
    const isCurrent = () =>
      started !== null && generation.current === started && isProjectCurrent();
    if (!isCurrent()) return;
    const release = tryAcquireChronicleAction(projectId);
    if (!release) return;
    try {
      if (trigger && document.activeElement === trigger) {
        // A candidate answer sits in a row that cannot take focus, so the
        // section's own heading takes it (U4c).
        const target = trigger.closest("[data-scene-candidates]")
          ? trigger
              .closest("[data-collapsible-body]")
              ?.parentElement?.querySelector<HTMLButtonElement>(
                "button[aria-expanded]",
              )
          : trigger.closest("li");
        target?.focus({ preventScroll: true });
      }
      if (!isCurrent()) return;
      setBusy(true);
      await operation(isCurrent, release, isProjectCurrent);
    } finally {
      if (generation.current === started) setBusy(false);
      release();
    }
  };

  // U4d (scene): one press writes the counted proposals under the section's one lock
  // (`run`), the same lock the other batch uses.
  const pressSameBatch = (targets: readonly SceneSameTarget[]) =>
    void run(async (isCurrent, _release, isProjectCurrent) => {
      setSameOutcome(null);
      const counts = await runSceneSameBatch({
        projectId,
        targets,
        isProjectCurrent,
        isCurrent,
        onResult: (proposalId, result, action) => {
          if (isCurrent())
            setResults((previous) =>
              new Map(previous).set(proposalId, { result, action }),
            );
        },
        reloadList: () => proposals.reload(true),
      });
      // The note's `runId` field holds the scene's id here: this scene's press is the one shown.
      if (counts && isCurrent()) {
        setSameOutcome({ runId: sceneId, ...counts });
        // The list could not be read again, so it may still show the written proposals as open:
        // the count is read again from the chronicle, which holds the writes.
        if (!counts.refreshed)
          setSameGeneration((generation) => generation + 1);
      }
    });

  const applyApproved = () =>
    void run(async (_, release, isProjectCurrent) => {
      // Reopening the original project must not resume a batch that lost authority.
      let authorityLost = false;
      const checkAuthority = () => {
        authorityLost ||= !isProjectCurrent();
      };
      const stopProjectWatch = useProjectStore.subscribe(checkAuthority);
      const stopWorkspaceWatch =
        subscribeCurrentWorkspaceIdentity(checkAuthority);
      try {
        await runSceneBatch({
          projectId,
          sceneId,
          sceneIdsInReadingOrder: getAllProjectScenesInOrder(
            useTreeStore
              .getState()
              .nodes.filter((node) => node.projectId === projectId),
          ).map(({ id }) => id),
          canApplyItem,
          isProjectCurrent: () => !authorityLost && isProjectCurrent(),
          release,
        });
      } finally {
        stopProjectWatch();
        stopWorkspaceWatch();
      }
    });

  const press = () =>
    void run(async (isCurrent) => {
      if (targets.length === 0) return;
      setReapprove({ kind: "running" });
      try {
        const result = await reapproveInChunks(
          projectId,
          targets.map(({ proposalId, revisionId }) => ({
            proposalId,
            revisionId,
          })),
          isCurrent,
        );
        if (!isCurrent()) return;
        setReapprove(
          "error" in result
            ? { kind: "failed" }
            : {
                kind: "done",
                approved: result.approved,
                skipped: result.skipped.length,
                failed: result.failed.length,
                stopped: result.stopped,
              },
        );
      } catch {
        if (isCurrent()) setReapprove({ kind: "failed" });
      } finally {
        await refreshChronicleReviewAfterSceneWrite(
          projectId,
          targets.map(({ runId }) => runId),
        );
      }
      if (isCurrent()) await proposals.reload(true);
    });

  const handleCardAction = (
    item: SceneProposalItem,
    action: SceneCardAction,
    trigger: HTMLButtonElement,
  ) =>
    void run(async (isCurrent) => {
      const { runId, proposalId, revisionId } = item;
      const ref = { projectId, runId, proposalId, revisionId };
      if (action.kind === "reload") {
        const refreshed = await proposals.reload();
        if (isCurrent() && refreshed) {
          setResults((previous) => {
            const next = new Map(previous);
            next.delete(proposalId);
            return next;
          });
        }
        return;
      }
      let result: ChronicleProposalActionResult;
      try {
        result = await (action.kind === "resolve"
          ? duplicateAnswer(action)
          : action.kind === "resolve-candidates"
            ? candidatesAnswer(ref, action)
            : action.kind === "decide"
              ? recordChronicleProposalRejectionOrHold(ref, action.decision)
              : action.kind === "apply"
                ? retryChronicleProposalApply(ref)
                : approveAndApplyChronicleProposal(ref));
      } catch {
        result = {
          kind: "failed",
          ref,
          stage: "target",
          code: "UNKNOWN",
          applied: "unknown",
          approvalRecorded: "unknown",
          retry: "reload",
          evidenceChanged: false,
          changedSceneIds: [],
        };
      } finally {
        await refreshChronicleReviewAfterSceneWrite(projectId, [runId]);
      }
      if (!isCurrent()) return;
      await proposals.reload(true);
      if (!isCurrent()) return;
      setResults((previous) =>
        new Map(previous).set(proposalId, { result, action }),
      );
    }, trigger);

  // U4c: a candidate row's answer goes through handleCardAction, like the card's.
  const answerCandidates =
    (item: SceneProposalItem): CandidateAnswerHandler =>
    (answer, trigger) =>
      handleCardAction(
        item,
        { kind: "resolve-candidates", ...answer },
        trigger,
      );

  return (
    <CollapsibleSection
      title={t(`${PREFIX}.title`, "この場面の解釈")}
      open={open}
      onToggle={() => setOpen(!open)}
      actions={
        status === "loading" && items.length === 0 ? (
          <Loader2
            className="h-3 w-3 animate-spin text-muted-foreground"
            aria-label={t(`${PREFIX}.loading`, "読み込み中…")}
          />
        ) : countText ? (
          <span
            data-testid="scene-interpretation-count"
            className="text-[10px] text-muted-foreground"
          >
            {countText}
          </span>
        ) : null
      }
    >
      <div className="min-w-0 py-1 text-[11px] [overflow-wrap:anywhere]">
        {sameTargets && (
          <div className="flex flex-col gap-1 px-3 py-1">
            <button
              type="button"
              data-testid="scene-same-batch"
              disabled={sameTargets.length === 0 || writesDisabled}
              className={BUTTON_CLASS}
              onClick={() => pressSameBatch(sameTargets)}
            >
              {text(
                "chronicle.extract.sameBatch.button",
                SAME_BATCH_TEXT.button,
                { count: sameTargets.length },
              )}
            </button>
            {sameTargets.length > 0 && (
              <p
                className="text-[10px] leading-snug text-muted-foreground"
                data-testid="scene-same-batch-description"
              >
                {text(
                  "chronicle.extract.sameBatch.description",
                  SAME_BATCH_TEXT.description,
                )}
              </p>
            )}
          </div>
        )}
        {sameOutcome !== null && sameOutcome.runId === sceneId && (
          <div className="px-3 py-1">
            <ChronicleSameBatchOutcomeNote outcome={sameOutcome} />
          </div>
        )}
        {anotherBatch && (
          <p role="status" className="px-3 py-1 text-muted-foreground">
            {t(
              `${PREFIX}.anotherBatch`,
              "別の場面のまとめて取り込みが進行中です",
            )}
          </p>
        )}
        {status === "loading" && items.length === 0 && (
          <p className="px-3 py-2 text-muted-foreground">
            {t(`${PREFIX}.loading`, "読み込み中…")}
          </p>
        )}
        {status === "error" && (
          <div role="alert" className="px-3 py-2">
            <p className="text-destructive">
              {t(`${PREFIX}.loadFailed`, "提案を読み込めませんでした")}
            </p>
            <button
              type="button"
              className={`mt-1 ${BUTTON_CLASS}`}
              onClick={() => void proposals.reload()}
            >
              {t(`${PREFIX}.retry`, "再読み込み")}
            </button>
          </div>
        )}
        {status === "ready" && items.length === 0 && (
          <p className="px-3 py-2 text-muted-foreground">
            {t(`${PREFIX}.empty`, "この場面を根拠にする提案はありません")}
          </p>
        )}
        {items.length > 0 && (
          <ul>
            {items.map((item) => {
              const entry = results.get(item.proposalId);
              const result =
                entry && currentSceneCardResult(item, entry.result);
              const buttons = sceneCardButtons(item, entry, eventTitles);
              return (
                <SceneProposalCard
                  key={item.proposalId}
                  item={item}
                  sceneTitleOf={sceneTitleOf}
                  text={text}
                  eventTitles={eventTitles}
                  showDuplicateNote={
                    result?.kind !== "duplicate-review-required"
                  }
                  onAnswer={
                    candidateAnswersOpen(item, entry)
                      ? answerCandidates(item)
                      : undefined
                  }
                  answerDisabled={writesDisabled}
                >
                  {result && (
                    <p role="status" className="text-muted-foreground">
                      {resultText(result)}
                      {result.kind === "failed" &&
                        result.retry === "duplicate-choice" &&
                        ` ${t("chronicle.actionResult.retryDuplicate")}`}
                    </p>
                  )}
                  {buttons.length > 0 && (
                    <div className="flex min-w-0 flex-wrap gap-1">
                      {buttons.map(({ label, action }) => (
                        <button
                          key={label}
                          type="button"
                          disabled={writesDisabled}
                          className={BUTTON_CLASS}
                          onClick={(event) =>
                            handleCardAction(item, action, event.currentTarget)
                          }
                        >
                          {t(`chronicle.actionResult.${label}`)}
                        </button>
                      ))}
                    </div>
                  )}
                </SceneProposalCard>
              );
            })}
          </ul>
        )}
        {status === "ready" && error != null && (
          <p role="status" className="px-3 py-1 text-muted-foreground">
            {t(
              `${PREFIX}.refreshFailed`,
              "最新の状態を読み込めませんでした。表示は前に読んだものです",
            )}
          </p>
        )}
        {hasMore && (
          <div className="px-3 py-1">
            <button
              type="button"
              disabled={loadingMore || busy || batchActive}
              className={BUTTON_CLASS}
              onClick={() => void proposals.loadMore()}
            >
              {t(`${PREFIX}.loadMore`, "続きを読み込む")}
            </button>
          </div>
        )}
        {(canApply || batch) && (
          <div className="min-w-0 space-y-1 border-t border-border px-3 py-2">
            {canApply && (
              <button
                type="button"
                disabled={!key || writesDisabled || loadingMore}
                className={BUTTON_CLASS}
                onClick={applyApproved}
              >
                {t("chronicle.actionResult.batch.button")}
              </button>
            )}
            <ChronicleBatchApplyStatus
              status={batch?.status ?? null}
              stopping={batch?.stopping ?? false}
              onStop={() => key && batch && stopSceneBatch(key, batch.version)}
              details={batchDetails}
            />
            {key && batch?.status.kind === "scanFailed" && (
              <button
                type="button"
                className={BUTTON_CLASS}
                disabled={writesDisabled}
                onClick={() => {
                  void proposals.reload().then((refreshed) => {
                    if (refreshed) clearSceneBatch(key, batch.version);
                  });
                }}
              >
                {t("chronicle.actionResult.reload")}
              </button>
            )}
          </div>
        )}
        {targets.length > 0 && (
          <div className="border-t border-border px-3 py-2">
            <button
              type="button"
              data-testid="scene-interpretation-reapprove"
              disabled={writesDisabled}
              className={BUTTON_CLASS}
              onClick={press}
            >
              {t(
                `${PREFIX}.reapprove.button`,
                "この場面の分を承認し直す（対象 {{count}} 件）",
                { count: targets.length },
              )}
            </button>
            {hasMore && (
              <p className="mt-1 text-muted-foreground">
                {t(
                  `${PREFIX}.reapprove.partial`,
                  "読み込んだ分だけが対象です。続きを読み込むと、対象が増えることがあります。",
                )}
              </p>
            )}
          </div>
        )}
        <ReapproveNote state={reapprove} text={text} />
      </div>
    </CollapsibleSection>
  );
}

function ReapproveNote({
  state,
  text,
}: {
  readonly state: ReapproveState;
  readonly text: InterpretationTranslate;
}) {
  if (state.kind === "idle") return null;
  let message: string;
  if (state.kind === "running") {
    message = text(`${PREFIX}.reapprove.running`, "承認し直しています…", {});
  } else if (state.kind === "failed") {
    message = text(
      `${PREFIX}.reapprove.failed`,
      "承認し直せませんでした。時間をおいて、もう一度お試しください",
      {},
    );
  } else {
    message = text(
      `${PREFIX}.reapprove.done`,
      "{{approved}} 件を承認し直しました",
      { approved: state.approved },
    );
    if (state.skipped > 0 || state.failed > 0 || state.stopped) {
      message += text(
        `${PREFIX}.reapprove.doneRest`,
        "（対象外 {{skipped}} 件、失敗 {{failed}} 件{{stopped}}）",
        {
          skipped: state.skipped,
          failed: state.failed,
          stopped: state.stopped
            ? text(`${PREFIX}.reapprove.stopped`, "。途中で止まりました", {})
            : "",
        },
      );
    }
  }
  return (
    <p
      role="status"
      data-testid="scene-interpretation-reapprove-note"
      className="px-3 pb-2 text-muted-foreground"
    >
      {message}
    </p>
  );
}

function StateChip({
  label,
  value,
}: {
  readonly label: string;
  readonly value: string;
}) {
  // The category is words, not a colour: "確認 承認済み".
  return (
    <span className="max-w-full rounded border border-border px-1.5 py-0.5 text-[10px]">
      <span className="text-muted-foreground">{label}</span>{" "}
      <span className="text-foreground">{value}</span>
    </span>
  );
}

function SceneProposalCard({
  item,
  sceneTitleOf,
  text,
  eventTitles,
  showDuplicateNote,
  onAnswer,
  answerDisabled = false,
  children,
}: {
  readonly item: SceneProposalItem;
  readonly sceneTitleOf: (sceneId: string) => string | null;
  readonly text: InterpretationTranslate;
  readonly eventTitles: ReadonlyMap<string, string> | null;
  readonly showDuplicateNote: boolean;
  readonly onAnswer?: CandidateAnswerHandler;
  readonly answerDisabled?: boolean;
  readonly children: React.ReactNode;
}) {
  const reapprovalText: ReapprovalTranslate = (key, fallback, values) =>
    text(key, fallback, values);
  const unknownScene = text(`${PREFIX}.unknownScene`, "（名前のない場面）");
  const quotes = item.evidence.slice(0, QUOTES_SHOWN);
  const moreQuotes =
    item.evidence.length > quotes.length || item.evidenceTruncated;
  const others = item.otherSceneIds.map(
    (sceneId) => sceneTitleOf(sceneId) ?? unknownScene,
  );
  const related = relatedUseNote(item.relatedUse, text);
  const duplicate =
    showDuplicateNote && duplicateNoteText(item.probableDuplicate, text);
  const removed = item.rejectedBy === "event-removed";
  const whyNot = removed
    ? describeReapprovalReason(
        item.reapproval.available ? null : item.reapproval.reason,
        reapprovalText,
      )
    : null;

  return (
    <li
      data-testid="scene-interpretation-card"
      tabIndex={-1}
      className="min-w-0 space-y-1 border-t border-border px-3 py-2"
    >
      <p className="break-words font-medium text-foreground">
        {item.title ?? text(`${PREFIX}.untitled`, "（題なし）")}
      </p>
      {quotes.map((quote, index) => (
        <figure key={index} className="m-0 min-w-0">
          <blockquote className="m-0 break-words border-l-2 border-border pl-2 text-muted-foreground">
            {quote.quote}
          </blockquote>
          <figcaption className="break-words pl-2 text-[10px] text-muted-foreground">
            {sceneTitleOf(quote.sceneId) ?? unknownScene}
          </figcaption>
        </figure>
      ))}
      {moreQuotes && (
        <p className="text-[10px] text-muted-foreground">
          {text(`${PREFIX}.moreQuotes`, "ほかにも引用があります")}
        </p>
      )}
      {others.length > 0 && (
        <p className="break-words text-[10px] text-muted-foreground">
          {text(
            `${PREFIX}.alsoSpans`,
            "ほかの場面にもまたがります：{{scenes}}",
            { scenes: others.join("、") },
          )}
        </p>
      )}
      <div className="flex flex-wrap gap-1">
        <StateChip
          label={text(`${PREFIX}.review.label`, "確認")}
          value={reviewStateText(item.reviewState, text)}
        />
        <StateChip
          label={text(`${PREFIX}.source.label`, "参照元")}
          value={sourceStateText(item.sourceState, text)}
        />
        <StateChip
          label={text(`${PREFIX}.chronicle.label`, "年表")}
          value={chronicleStateText(item.chronicleState, text)}
        />
      </div>
      {duplicate && <p className="break-words">{duplicate}</p>}
      <SceneEventCandidates
        item={item}
        titles={eventTitles}
        text={text}
        showHeading={showDuplicateNote && !duplicate}
        onAnswer={onAnswer}
        answerDisabled={answerDisabled}
      />
      {removed && (
        <p className="break-words text-muted-foreground">
          {describeRemoval(item, reapprovalText)}
          {whyNot ? `：${whyNot}` : ""}
        </p>
      )}
      {related && (
        <div className="break-words text-muted-foreground">
          <p>{related.head}</p>
          <ul className="list-disc pl-4">
            {related.reasons.map((reason, index) => (
              <li key={index}>{reason}</li>
            ))}
          </ul>
        </div>
      )}
      {children}
    </li>
  );
}
