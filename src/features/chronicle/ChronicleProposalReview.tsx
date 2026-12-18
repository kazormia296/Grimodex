import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { ChronicleEvidencePane } from "./ChronicleEvidencePane";
import {
  appliedState,
  ChronicleProposalCard,
  type ChronicleCandidateRow,
} from "./ChronicleProposalCard";
import { useChronicleEventTitles } from "./useChronicleEventTitles";
import { ChronicleBulkApproveOutcomeNote } from "./ChronicleBulkApproveOutcomeNote";
import { ChronicleReapproveOutcomeNote } from "./ChronicleReapproveOutcomeNote";
import {
  ChronicleSameBatchOutcomeNote,
  type SameBatchOutcome,
} from "./ChronicleSameBatchOutcomeNote";
import {
  sameAsBeforeEventId,
  sameCandidateIds,
  SAME_BATCH_TEXT,
} from "./chronicleSameBatch";
import { describeRemoval } from "./chronicleReapprovalText";
import { orderProposalsForReview } from "./chronicleBulkApprovalReasons";
import {
  bulkApproveChronicleProposals,
  ChronicleBulkApproveCommandError,
  refreshChronicleReview,
  reapproveChronicleProposals,
  reviseChronicleProposal,
  type ChronicleBulkApproveOutcome,
  type ChronicleReapprovalOutcome,
} from "./chronicleExtractionApi";
import {
  isBulkApprovalTarget,
  useChronicleExtractionStore,
  type ChronicleReviewEvidenceQuote,
  type ChronicleExtractionReviewProjection,
  type ChronicleReviewProposal,
  type ProbableDuplicateChoice,
} from "./chronicleExtractionStore";

import { tryAcquireChronicleAction } from "./chronicleActionLock";
import {
  applyChronicleBatch,
  type ChronicleBatchApplyTarget,
} from "./chronicleBatchApply";
import {
  discardAppliedChronicleCardResults,
  isChronicleImportUnconfirmed,
  rememberChronicleBatchResults,
} from "./chronicleCardFeedback";
import {
  ChronicleBatchApplyStatus,
  type ChronicleBatchStatus,
} from "./ChronicleBatchApplyStatus";
import { ensureChronicleActionResultTranslations } from "./chronicleActionResultText";
import {
  approveAndApplyChronicleProposal,
  getChronicleProposalActionTarget,
  recordChronicleProposalRejectionOrHold,
  resolveChronicleProposalCandidates,
  resolveChronicleProposalDuplicate,
  retryChronicleProposalApply,
  type ChronicleProposalActionRef,
  type ChronicleProposalActionResult,
} from "./extraction/chronicleProposalActions";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { getCurrentProjectId } from "@/features/project/projectStore";
import {
  getAllProjectScenesInOrder,
  useTreeStore,
} from "@/features/tree/treeStore";
import { IpcInvokeError } from "@/lib/tauri";

type DuplicateReview = Extract<
  ChronicleProposalActionResult,
  { kind: "duplicate-review-required" }
>;
type CardAction =
  | { kind: "approve" | "retry-apply" }
  | { kind: "decide"; decision: "rejected" | "held" }
  | {
      kind: "resolve";
      review: DuplicateReview;
      choice: ProbableDuplicateChoice;
      candidateEventIds?: readonly string[];
      existingEventId?: string;
    }
  | {
      /** A candidates-only card (no title match): its own origin. */
      kind: "resolve-candidates";
      ref: ChronicleProposalActionRef;
      choice: ProbableDuplicateChoice;
      candidateEventIds: readonly string[];
      existingEventId?: string;
    };
type CardFeedback = {
  result: ChronicleProposalActionResult;
  action: CardAction;
};

/**
 * One target of "前と同じ扱いにする" (U4d): what the count saw, and the action the
 * card itself would send for it. The re-read before each write compares against these.
 */
interface SameBatchItem {
  readonly proposalId: string;
  readonly ref: ChronicleProposalActionRef;
  readonly eventId: string;
  readonly hintIds: readonly string[];
  readonly action: Extract<
    CardAction,
    { kind: "resolve" | "resolve-candidates" }
  >;
}

/** A proposal whose candidate rows can show: not applied and not already satisfied. */
function isOpenProposal(proposal: ChronicleReviewProposal): boolean {
  return (
    proposal.applicability !== "already-satisfied" &&
    proposal.application === null
  );
}

/** The rows on screen: Native's order, only numbers that the timeline still has. */
function candidateRowsFor(
  proposal: ChronicleReviewProposal,
  titles: ReadonlyMap<string, string> | null,
): ChronicleCandidateRow[] {
  if (!titles || !isOpenProposal(proposal)) return [];
  return (proposal.existingEvents ?? []).flatMap((hint) => {
    const title = titles.get(hint.eventId);
    return title === undefined
      ? []
      : [{ eventId: hint.eventId, title, reasons: hint.reasons }];
  });
}

/** Passes the numbers only when a row was on screen; otherwise the call is as before. */
function duplicateAnswer(
  action: Extract<CardAction, { kind: "resolve" }>,
): Promise<ChronicleProposalActionResult> {
  if (action.candidateEventIds === undefined)
    return resolveChronicleProposalDuplicate(action.review, action.choice);
  if (action.existingEventId === undefined)
    return resolveChronicleProposalDuplicate(
      action.review,
      action.choice,
      action.candidateEventIds,
    );
  return resolveChronicleProposalDuplicate(
    action.review,
    action.choice,
    action.candidateEventIds,
    action.existingEventId,
  );
}

function candidatesAnswer(
  action: Extract<CardAction, { kind: "resolve-candidates" }>,
): Promise<ChronicleProposalActionResult> {
  if (action.existingEventId === undefined)
    return resolveChronicleProposalCandidates(
      action.ref,
      action.choice,
      action.candidateEventIds,
    );
  return resolveChronicleProposalCandidates(
    action.ref,
    action.choice,
    action.candidateEventIds,
    action.existingEventId,
  );
}

export interface ChronicleProposalReviewProps {
  readonly proposals?: readonly ChronicleReviewProposal[];
  readonly selectedProposalId?: string | null;
  readonly onSelectProposal?: (proposalId: string) => void;
  readonly onEvidenceClick?: (evidence: ChronicleReviewEvidenceQuote) => void;
  /** When true, reads/writes the chronicleExtractionStore. */
  readonly boundToStore?: boolean;
  readonly onImported?: () => void;
  readonly renderFooter?: (applyButton: ReactNode) => ReactNode;
  readonly writesDisabled?: boolean;
}

const EMPTY_PROPOSALS: readonly ChronicleReviewProposal[] = [];

function approvedUnapplied({ proposals }: ChronicleExtractionReviewProjection) {
  return proposals.filter(
    (row) =>
      row.applicability === "applicable" &&
      row.status === "approved" &&
      row.application === null &&
      row.revisionId !== null,
  );
}

/**
 * Proposal list + detail split layout (spec §16).
 * Bound mode persists approve/edit/bulk via Native before updating Zustand.
 */
export function ChronicleProposalReview({
  proposals: proposalsProp,
  selectedProposalId: selectedProp,
  onSelectProposal,
  onEvidenceClick,
  boundToStore = true,
  onImported,
  renderFooter,
  writesDisabled = false,
}: ChronicleProposalReviewProps) {
  const storeProjection = useChronicleExtractionStore((s) => s.projection);
  const storeSelected = useChronicleExtractionStore(
    (s) => s.selectedProposalId,
  );
  const selectProposal = useChronicleExtractionStore((s) => s.selectProposal);
  const reviewGeneration = useChronicleExtractionStore(
    (s) => s.reviewGeneration,
  );
  const reviewNeedsReload = useChronicleExtractionStore(
    (s) => s.reviewNeedsReload,
  );
  const reviewMutationInFlight = useChronicleExtractionStore(
    (s) => s.reviewMutationCount > 0,
  );
  const applyMutationInFlight = useChronicleExtractionStore(
    (s) => s.applyMutationInFlight,
  );

  ensureChronicleActionResultTranslations();
  const { t } = useTranslation();
  const proposals = useMemo(
    () => proposalsProp ?? storeProjection?.proposals ?? EMPTY_PROPOSALS,
    [proposalsProp, storeProjection?.proposals],
  );
  // Display order only: proposals with a "show the author" reason go first.
  // The store's order is unchanged (DR-BAO-9).
  const displayProposals = useMemo(
    () => orderProposalsForReview(proposals),
    [proposals],
  );
  // The candidate numbers of the open cards, in display order. Titles are read only
  // while some open card has candidates (the hook reads nothing for an empty list).
  const openCandidateEventIds = useMemo(
    () => [
      ...new Set(
        displayProposals.flatMap((proposal) =>
          isOpenProposal(proposal)
            ? (proposal.existingEvents ?? []).map((hint) => hint.eventId)
            : [],
        ),
      ),
    ],
    [displayProposals],
  );
  const eventTitles = useChronicleEventTitles(
    storeProjection?.projectId,
    openCandidateEventIds,
  );
  const selectedProposalId =
    selectedProp !== undefined
      ? selectedProp
      : boundToStore
        ? storeSelected
        : (proposals[0]?.proposalId ?? null);

  const selected = useMemo(
    () =>
      proposals.find(
        (proposal) => proposal.proposalId === selectedProposalId,
      ) ?? null,
    [proposals, selectedProposalId],
  );

  const [draftTitle, setDraftTitle] = useState<string | null>(null);
  const [draftNote, setDraftNote] = useState<string | null>(null);
  const [persistError, setPersistError] = useState<string | null>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [feedback, setFeedback] = useState<{
    generation: number;
    cards: ReadonlyMap<string, CardFeedback>;
  }>({ generation: reviewGeneration, cards: new Map() });
  const cards =
    feedback.generation === reviewGeneration ? feedback.cards : null;
  useLayoutEffect(() => {
    if (!cards?.size) return;
    const next = discardAppliedChronicleCardResults(
      cards,
      proposals
        .filter((row) => row.application !== null)
        .map((row) => row.proposalId),
    );
    if (next !== cards)
      setFeedback((current) =>
        current === feedback ? { ...current, cards: next } : current,
      );
  }, [cards, feedback, proposals]);
  const rememberResults = (
    update: (
      cards: ReadonlyMap<string, CardFeedback>,
    ) => ReadonlyMap<string, CardFeedback>,
  ) =>
    setFeedback((previous) => ({
      generation: reviewGeneration,
      cards: update(
        previous.generation === reviewGeneration ? previous.cards : new Map(),
      ),
    }));
  const rememberResult = (proposalId: string, next: CardFeedback | null) =>
    rememberResults((previous) => {
      const cards = new Map(previous);
      if (next) cards.set(proposalId, next);
      else cards.delete(proposalId);
      return cards;
    });
  const [bulkOutcome, setBulkOutcome] =
    useState<ChronicleBulkApproveOutcome | null>(null);
  const [sameOutcome, setSameOutcome] = useState<SameBatchOutcome | null>(null);
  // U4d: the "前と同じ扱いにする" targets. The count, the press and the re-read use
  // this one list, so the number shown is the number that can be written (問383).
  // A card whose last result for this proposal is stale or failed is not a target until it
  // is reloaded or answered again.
  const sameBatchItems = useMemo((): readonly SameBatchItem[] => {
    if (!boundToStore || !storeProjection) return [];
    const { projectId, runId, proposalSetId } = storeProjection;
    if (!proposalSetId) return [];
    return displayProposals.flatMap((proposal): SameBatchItem[] => {
      const revisionId = proposal.revisionId;
      if (!revisionId || !isOpenProposal(proposal)) return [];
      const previous = cards?.get(proposal.proposalId)?.result;
      const matches = previous?.ref.revisionId === revisionId;
      const result: ChronicleProposalActionResult | undefined =
        previous?.kind === "failed" && previous.retry !== "reload" && !matches
          ? { kind: "stale", ref: previous.ref }
          : previous;
      const duplicate =
        result?.kind === "duplicate-review-required" && matches ? result : null;
      if (result?.kind === "stale" || result?.kind === "failed") return [];
      const rows = candidateRowsFor(proposal, eventTitles);
      const eventId = sameAsBeforeEventId({
        unapplied: proposal.application === null,
        currentChoice: proposal.probableDuplicateChoice,
        candidates: proposal.existingEvents ?? [],
      });
      if (eventId === null || !rows.some((row) => row.eventId === eventId)) {
        return [];
      }
      const ref = {
        projectId,
        runId,
        proposalSetId,
        proposalId: proposal.proposalId,
        revisionId,
      };
      const candidateEventIds = rows.map((row) => row.eventId);
      // The entry the card uses: a title-matched card answers with its duplicate
      // origin, a candidates-only card with its own origin (see the card's choice()).
      const titleMatched =
        proposal.match.status === "probable-duplicate" || duplicate !== null;
      const action: SameBatchItem["action"] = titleMatched
        ? {
            kind: "resolve",
            choice: "skip-as-same",
            candidateEventIds,
            existingEventId: eventId,
            review: duplicate ?? {
              kind: "duplicate-review-required",
              origin: "review",
              ref,
              applied: false,
              approvalRecorded: proposal.status === "approved",
            },
          }
        : {
            kind: "resolve-candidates",
            ref,
            choice: "skip-as-same",
            candidateEventIds,
            existingEventId: eventId,
          };
      return [
        {
          proposalId: proposal.proposalId,
          ref,
          eventId,
          hintIds: (proposal.existingEvents ?? []).map((hint) => hint.eventId),
          action,
        },
      ];
    });
  }, [boundToStore, storeProjection, displayProposals, cards, eventTitles]);
  const [batch, setBatch] = useState<ChronicleBatchStatus | null>(null);
  const stopRequested = useRef(false);
  const [stopping, setStopping] = useState(false);
  const [reapproveOutcome, setReapproveOutcome] = useState<{
    readonly runId: string | undefined;
    readonly outcome: ChronicleReapprovalOutcome;
  } | null>(null);

  const titleValue =
    draftTitle ?? selected?.payload?.title ?? selected?.displayTitle ?? "";
  const noteValue = draftNote ?? selected?.payload?.note ?? "";

  const handleSelect = (proposalId: string) => {
    setDraftTitle(null);
    setDraftNote(null);
    setPersistError(null);
    if (onSelectProposal) onSelectProposal(proposalId);
    else if (boundToStore) selectProposal(proposalId);
  };

  const runPersist = async (
    action: (
      canReport: () => boolean,
      isCurrent: () => boolean,
      release: () => void,
    ) => Promise<void>,
    reload = false,
  ) => {
    if (!boundToStore || !storeProjection || writesDisabled || !mounted.current)
      return;
    const state = useChronicleExtractionStore.getState();
    const { projectId } = storeProjection;
    const authority = captureMutationAuthority(projectId, getCurrentProjectId);
    const isCurrent = () =>
      isCurrentMutationAuthority(authority) &&
      useChronicleExtractionStore.getState().reviewGeneration ===
        reviewGeneration;
    if (!isCurrent() || (!reload && state.reviewNeedsReload)) return;
    const release = tryAcquireChronicleAction(projectId);
    if (!release) return;
    if (!state.tryBeginReviewMutation()) {
      release();
      return;
    }
    const canReport = () => mounted.current && isCurrent();
    setPersistError(null);
    try {
      await action(canReport, isCurrent, release);
    } catch {
      if (isCurrent()) await refreshChronicleReview(isCurrent);
      if (canReport()) {
        setBatch(null);
        setPersistError(t("chronicle.actionResult.refreshFailed"));
      }
    } finally {
      if (mounted.current && !isCurrent()) setBatch(null);
      state.endReviewMutation();
      release();
    }
  };

  const handleCardAction = (
    proposal: ChronicleReviewProposal,
    action: CardAction,
  ) => {
    const { proposalId, revisionId } = proposal;
    if (!storeProjection || !revisionId) return;
    const { projectId, runId, proposalSetId } = storeProjection;
    const ref: ChronicleProposalActionRef = {
      projectId,
      runId,
      proposalSetId: proposalSetId ?? undefined,
      proposalId,
      revisionId,
    };
    void runPersist(async (canReport, isCurrent) => {
      let result: ChronicleProposalActionResult;
      try {
        result = await (action.kind === "resolve"
          ? duplicateAnswer(action)
          : action.kind === "resolve-candidates"
            ? candidatesAnswer(action)
            : action.kind === "decide"
              ? recordChronicleProposalRejectionOrHold(ref, action.decision)
              : action.kind === "retry-apply"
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
      }
      if (!isCurrent()) return;
      await refreshChronicleReview(isCurrent);
      if (!isCurrent()) return;
      if (canReport()) {
        setBulkOutcome(null);
        rememberResult(proposalId, { result, action });
      }
      const observed = useChronicleExtractionStore
        .getState()
        .projection?.proposals.find((row) => row.proposalId === proposalId);
      if (
        result.kind === "applied" ||
        result.kind === "already-applied" ||
        observed?.application
      )
        onImported?.();
    });
  };

  const handleReload = (proposalId?: string) => {
    void runPersist(async (canReport, isCurrent) => {
      const alreadyObserved = new Set(
        storeProjection?.proposals
          .filter((row) => row.application)
          .map((row) => row.proposalId),
      );
      const outcome = await refreshChronicleReview(isCurrent);
      if (!isCurrent() || outcome !== "applied") return;
      if (
        useChronicleExtractionStore
          .getState()
          .projection?.proposals.some(
            (row) => row.application && !alreadyObserved.has(row.proposalId),
          )
      )
        onImported?.();
      if (canReport()) {
        if (proposalId) rememberResult(proposalId, null);
        else {
          setFeedback((state) => ({
            ...state,
            cards: new Map(
              [...state.cards].filter(
                ([, entry]) =>
                  entry.result.kind !== "stale" &&
                  !(
                    entry.result.kind === "failed" &&
                    entry.result.retry === "reload"
                  ),
              ),
            ),
          }));
        }
      }
    }, true);
  };

  const handleRevise = (
    proposalId: string,
    patch: { title?: string; note?: string | null },
    clearDraft: () => void,
  ) => {
    void runPersist(async (canReport, isCurrent) => {
      try {
        await reviseChronicleProposal({ proposalId, patch });
      } catch (error) {
        if (isCurrent()) {
          await refreshChronicleReview(isCurrent);
          if (canReport())
            setPersistError(
              t(
                error instanceof IpcInvokeError && error.outcome === "unknown"
                  ? "chronicle.actionResult.editUnknown"
                  : "chronicle.actionResult.failure.revision",
              ),
            );
        }
        return;
      }
      if (!canReport()) return;
      clearDraft();
      rememberResult(proposalId, null);
      setBulkOutcome(null);
    });
  };

  // Native's judgement is the only source of the count (BAO/1, B3).
  const bulkTargetCount = proposals.filter(isBulkApprovalTarget).length;
  // A proposal still to review whose judgement is unknown (the read failed or
  // is not in yet): "no targets" would be a guess.
  const bulkUnknownCount = proposals.filter(
    (proposal) =>
      proposal.applicability === "applicable" &&
      proposal.application === null &&
      proposal.status === "unreviewed" &&
      (proposal.bulkApproval === null || proposal.bulkApproval === undefined),
  ).length;
  const bulkJudgementLoading = useChronicleExtractionStore(
    (state) => state.bulkJudgementReads > 0,
  );
  const busy = reviewMutationInFlight || applyMutationInFlight;
  const reviewControlsDisabled = busy || reviewNeedsReload || writesDisabled;
  const selectedResult = selected && cards?.get(selected.proposalId)?.result;
  const editDisabled =
    reviewControlsDisabled ||
    selectedResult?.kind === "stale" ||
    (selectedResult?.kind === "failed" &&
      (selectedResult.retry === "reload" ||
        selectedResult.ref.revisionId !== selected?.revisionId));

  // SRD/1 RA7: Native's RD1/RD2 only; the screen never decides.
  const removedCount = proposals.filter(
    (proposal) => appliedState(proposal) === "removed",
  ).length;
  const reapproveCount = proposals.filter(
    (proposal) =>
      appliedState(proposal) === "removed" &&
      proposal.redecide !== null &&
      proposal.redecide !== "unverified" &&
      proposal.redecide.reapproval.available,
  ).length;

  const handleReapprove = (proposalIds?: readonly string[]) => {
    if (!boundToStore) return;
    const runId = storeProjection?.runId;
    void runPersist(async (isCurrent) => {
      try {
        const outcome = await reapproveChronicleProposals(proposalIds);
        if (!isCurrent()) return;
        setBulkOutcome(null);
        setReapproveOutcome({ runId, outcome });
      } catch (error) {
        const listRefreshed =
          error instanceof ChronicleBulkApproveCommandError &&
          error.listRefreshed;
        if (!isCurrent()) return;
        setPersistError(
          listRefreshed
            ? t(
                "chronicle.extract.reapproveFailed",
                "承認し直しに失敗しました。一覧を読み直しました。もう一度試してください。",
              )
            : t(
                "chronicle.extract.reapproveFailedNoRefresh",
                "承認し直しに失敗しました。一覧も読み直せませんでした。画面を開き直してください。",
              ),
        );
      }
    });
  };

  const applyCandidates = storeProjection
    ? approvedUnapplied(storeProjection).filter(
        (row) => !isChronicleImportUnconfirmed(cards?.get(row.proposalId)),
      )
    : [];
  const handleBatch = (approveFirst: boolean) => {
    if (!storeProjection) return;
    const { projectId, runId, proposalSetId } = storeProjection;
    const rows = new Map(
      storeProjection.proposals.map((row) => [row.proposalId, row]),
    );
    const target = (
      proposalId: string,
      revisionId: string,
    ): ChronicleBatchApplyTarget => ({
      ref: {
        projectId,
        runId,
        proposalSetId: proposalSetId ?? undefined,
        proposalId,
        revisionId,
      },
      evidenceSceneIds:
        rows
          .get(proposalId)
          ?.evidence.flatMap(({ sceneId }) => sceneId ?? []) ?? [],
    });
    void runPersist(async (canReport, isCurrent, release) => {
      stopRequested.current = false;
      setStopping(false);
      setBulkOutcome(null);
      let approval: ChronicleBulkApproveOutcome | undefined;
      let targets: ChronicleBatchApplyTarget[];
      if (approveFirst) {
        setBatch({ kind: "approving" });
        try {
          approval = await bulkApproveChronicleProposals();
        } catch (error) {
          const listRefreshed =
            error instanceof ChronicleBulkApproveCommandError
              ? error.listRefreshed
              : isCurrent() &&
                (await refreshChronicleReview(isCurrent)) !== "failed";
          if (!canReport()) return;
          setBatch(null);
          setPersistError(
            t(
              listRefreshed
                ? "chronicle.extract.bulkApproveFailed"
                : "chronicle.extract.bulkApproveFailedNoRefresh",
            ),
          );
          return;
        }
        if (!canReport()) return;
        if (approval.stopped || approval.approvedRows.length === 0) {
          setBatch(null);
          setBulkOutcome(approval);
          return;
        }
        targets = approval.approvedRows.flatMap(({ proposalId, revisionId }) =>
          isChronicleImportUnconfirmed(cards?.get(proposalId))
            ? []
            : [target(proposalId, revisionId)],
        );
      } else {
        targets = applyCandidates.flatMap(({ proposalId, revisionId }) =>
          revisionId ? [target(proposalId, revisionId)] : [],
        );
        if (targets.length === 0) return;
      }
      const sceneIdsInReadingOrder = getAllProjectScenesInOrder(
        useTreeStore
          .getState()
          .nodes.filter((node) => node.projectId === projectId),
      ).map(({ id }) => id);
      setBatch({ kind: "progress", index: 1, total: targets.length });
      const result = await applyChronicleBatch({
        projectId,
        targets,
        sceneIdsInReadingOrder,
        release,
        shouldStop: () => stopRequested.current || !canReport(),
        onProgress: ({ index, total }) => {
          if (canReport())
            setBatch({
              kind: "progress",
              index: Math.min(index + 1, total),
              total,
            });
        },
      });
      if (!isCurrent()) return;
      const refreshed = await refreshChronicleReview(isCurrent);
      if (!isCurrent()) return;
      onImported?.();
      if (!canReport()) return;
      const projection = useChronicleExtractionStore.getState().projection;
      rememberResults((previous) =>
        rememberChronicleBatchResults(previous, result, {
          kind: "retry-apply",
        }),
      );
      if (approval) setBulkOutcome(approval);
      setBatch({
        kind: "done",
        result,
        remaining:
          refreshed === "applied" && projection
            ? approvedUnapplied(projection).length
            : undefined,
      });
      if (refreshed === "failed")
        setPersistError(t("chronicle.actionResult.refreshFailed"));
    });
  };

  /**
   * One target, read again and written only when it is still the one that was counted:
   * the same candidate numbers and the same "same as before" event. Otherwise nothing is
   * written and the target counts as changed since loading.
   */
  const answerSameItem = async (
    item: SameBatchItem,
  ): Promise<ChronicleProposalActionResult> => {
    try {
      const loaded = await getChronicleProposalActionTarget(item.ref);
      if (loaded.kind !== "target") return loaded;
      const { proposal } = loaded.target;
      const latest = proposal.latestDecision;
      const currentChoice =
        latest &&
        latest.proposalId === item.ref.proposalId &&
        latest.revisionId === item.ref.revisionId
          ? latest.decisionJson?.probableDuplicateChoice
          : null;
      const hints = proposal.existingEvents ?? [];
      const eventId = sameAsBeforeEventId({
        unapplied: proposal.application === null,
        currentChoice: typeof currentChoice === "string" ? currentChoice : null,
        candidates: hints,
      });
      if (
        eventId !== item.eventId ||
        !sameCandidateIds(
          hints.map((hint) => hint.eventId),
          item.hintIds,
        )
      ) {
        return { kind: "stale", ref: item.ref };
      }
      // Awaited inside the try, so a rejected write reaches the catch as a failed result
      // (the same as handleCardAction) instead of stopping the batch.
      return await (item.action.kind === "resolve"
        ? duplicateAnswer(item.action)
        : candidatesAnswer(item.action));
    } catch {
      return {
        kind: "failed",
        ref: item.ref,
        stage: "target",
        code: "UNKNOWN",
        applied: "unknown",
        approvalRecorded: "unknown",
        retry: "reload",
        evidenceChanged: false,
        changedSceneIds: [],
      };
    }
  };

  /**
   * "前と同じ扱いにする" (U4d): one press writes the counted targets one by one under
   * one review lock, through the same per-proposal entries the cards use, then reads
   * the list once. Each result goes to its card as a card result would.
   */
  const handleSameBatch = (items: readonly SameBatchItem[]) => {
    if (!storeProjection || items.length === 0) return;
    const { runId } = storeProjection;
    void runPersist(async (canReport, isCurrent) => {
      setBulkOutcome(null);
      setSameOutcome(null);
      const counts = { written: 0, stale: 0, failed: 0 };
      for (const item of items) {
        if (!isCurrent()) return;
        // The screen is gone: write no more (the approved batch stops the same way).
        // The last re-read below still runs while the project is the same.
        if (!canReport()) break;
        const result = await answerSameItem(item);
        if (result.kind === "decision-recorded") counts.written += 1;
        else if (result.kind === "failed") counts.failed += 1;
        else counts.stale += 1;
        if (canReport())
          rememberResult(item.proposalId, { result, action: item.action });
      }
      if (!isCurrent()) return;
      const refreshed = await refreshChronicleReview(isCurrent);
      if (!canReport()) return;
      setSameOutcome({ runId, ...counts, refreshed: refreshed !== "failed" });
    });
  };

  const review = (
    <div
      className="grid min-h-[220px] grid-cols-1 gap-2 overflow-hidden rounded border border-border md:grid-cols-[minmax(180px,38%)_1fr]"
      data-testid="chronicle-proposal-review"
    >
      <div className="flex max-h-80 flex-col border-b border-border md:border-b-0 md:border-r">
        <div className="flex flex-col gap-1 border-b border-border px-2 py-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">
              Proposal一覧
            </span>
            {boundToStore && (
              <button
                type="button"
                className="rounded px-1.5 py-0.5 text-[10px] text-primary hover:bg-primary/10 disabled:cursor-not-allowed disabled:opacity-40"
                disabled={bulkTargetCount === 0 || reviewControlsDisabled}
                onClick={() => handleBatch(true)}
                data-testid="chronicle-bulk-approve-safe"
              >
                {t(
                  "chronicle.extract.bulkApprove",
                  "条件を満たす提案をまとめて承認",
                )}
                {bulkTargetCount > 0 ? ` (${bulkTargetCount})` : ""}
              </button>
            )}
          </div>
          {boundToStore && removedCount > 0 && (
            <div className="flex justify-end">
              <button
                type="button"
                className="rounded px-1.5 py-0.5 text-[10px] text-primary hover:bg-primary/10 disabled:cursor-not-allowed disabled:opacity-40"
                disabled={reapproveCount === 0 || reviewControlsDisabled}
                onClick={() => handleReapprove()}
                data-testid="chronicle-reapprove-all"
              >
                {t(
                  "chronicle.extract.reapproveAll",
                  "出来事を消して外れた提案をまとめて承認し直す",
                )}
                {reapproveCount > 0 ? ` (${reapproveCount})` : ""}
              </button>
            </div>
          )}
          {boundToStore && bulkUnknownCount > 0 && bulkJudgementLoading && (
            <p
              className="text-[10px] leading-snug text-muted-foreground"
              data-testid="chronicle-bulk-approve-loading"
            >
              {t(
                "chronicle.extract.bulkApproveLoading",
                "まとめて承認の対象を確かめています。",
              )}
            </p>
          )}
          {boundToStore && bulkUnknownCount > 0 && !bulkJudgementLoading && (
            <p
              className="text-[10px] leading-snug text-muted-foreground"
              data-testid="chronicle-bulk-approve-unknown"
            >
              {t(
                "chronicle.extract.bulkApproveUnknown",
                "まとめて承認の対象を確かめられませんでした。画面を開き直してください。",
              )}
            </p>
          )}
          {boundToStore && bulkUnknownCount === 0 && bulkTargetCount === 0 && (
            <p
              className="text-[10px] leading-snug text-muted-foreground"
              data-testid="chronicle-bulk-approve-description"
            >
              {t(
                "chronicle.extract.bulkApproveNone",
                "まとめて承認の対象はありません。",
              )}
            </p>
          )}
          {boundToStore && bulkUnknownCount === 0 && bulkTargetCount > 0 && (
            <p
              className="text-[10px] leading-snug text-muted-foreground"
              data-testid="chronicle-bulk-approve-description"
            >
              {t(
                "chronicle.extract.bulkApproveDescription",
                "条件を満たす提案 {{count}} 件の秘密の印を外して承認します。承認した提案は、後の場面の関連する過去シーンに出ることがあります。出典の場面に Scope が設定されていれば、後の場面が Scope に合う時だけ出ます。関連する過去シーンには根拠の抜粋が出ます（本文は「根拠の本文を開く」から読めます）。年表だけに入れたい提案は、1 件ずつ承認してください。",
                { count: bulkTargetCount },
              )}{" "}
              {t("chronicle.actionResult.batch.approveDescription")}
            </p>
          )}
          {boundToStore && (
            <div className="flex flex-col gap-1">
              <button
                type="button"
                className="self-start rounded px-1.5 py-0.5 text-[10px] text-primary hover:bg-primary/10 disabled:cursor-not-allowed disabled:opacity-40"
                disabled={sameBatchItems.length === 0 || reviewControlsDisabled}
                onClick={() => handleSameBatch(sameBatchItems)}
                data-testid="chronicle-same-batch"
              >
                {t(
                  "chronicle.extract.sameBatch.button",
                  SAME_BATCH_TEXT.button,
                  {
                    count: sameBatchItems.length,
                  },
                )}
              </button>
              {sameBatchItems.length > 0 && (
                <p
                  className="text-[10px] leading-snug text-muted-foreground"
                  data-testid="chronicle-same-batch-description"
                >
                  {t(
                    "chronicle.extract.sameBatch.description",
                    SAME_BATCH_TEXT.description,
                  )}
                </p>
              )}
            </div>
          )}
          {boundToStore &&
            sameOutcome !== null &&
            sameOutcome.runId === storeProjection?.runId && (
              <ChronicleSameBatchOutcomeNote outcome={sameOutcome} />
            )}
          {boundToStore &&
            bulkOutcome &&
            bulkOutcome.runId === storeProjection?.runId && (
              <ChronicleBulkApproveOutcomeNote outcome={bulkOutcome} />
            )}
          {boundToStore &&
            reapproveOutcome &&
            reapproveOutcome.runId === storeProjection?.runId && (
              <ChronicleReapproveOutcomeNote
                outcome={reapproveOutcome.outcome}
              />
            )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {proposals.length === 0 ? (
            <p className="px-3 py-3 text-xs text-muted-foreground">
              抽出できるイベントが見つかりませんでした。
            </p>
          ) : (
            displayProposals.map((proposal) => {
              const entry = cards?.get(proposal.proposalId);
              const previousResult = entry?.result;
              const matches =
                previousResult?.ref.revisionId === proposal.revisionId;
              const result: ChronicleProposalActionResult | undefined =
                previousResult?.kind === "failed" &&
                previousResult.retry !== "reload" &&
                !matches
                  ? { kind: "stale", ref: previousResult.ref }
                  : previousResult;
              const duplicate =
                result?.kind === "duplicate-review-required" && matches
                  ? result
                  : null;
              const reload =
                result?.kind === "stale" ||
                (result?.kind === "failed" && result.retry === "reload");
              const blocked = reload || reviewControlsDisabled || !boundToStore;
              const action = (next: CardAction) =>
                handleCardAction(proposal, next);
              // A title-matched card (probable, or a duplicate result) answers with
              // the duplicate origin; a candidates-only card with its own origin.
              const titleMatched =
                proposal.match.status === "probable-duplicate" ||
                duplicate !== null;
              const choice = (
                choice: ProbableDuplicateChoice,
                candidateEventIds?: readonly string[],
                existingEventId?: string,
              ) => {
                const { proposalId, revisionId } = proposal;
                if (!revisionId || !storeProjection) return;
                const { projectId, runId, proposalSetId } = storeProjection;
                if (!proposalSetId) return;
                if (!titleMatched) {
                  action({
                    kind: "resolve-candidates",
                    ref: {
                      projectId,
                      runId,
                      proposalSetId,
                      proposalId,
                      revisionId,
                    },
                    choice,
                    candidateEventIds: candidateEventIds ?? [],
                    existingEventId,
                  });
                  return;
                }
                action({
                  kind: "resolve",
                  choice,
                  candidateEventIds,
                  existingEventId,
                  review: duplicate ?? {
                    kind: "duplicate-review-required",
                    origin: "review",
                    ref: {
                      projectId,
                      runId,
                      proposalSetId,
                      proposalId,
                      revisionId,
                    },
                    applied: false,
                    approvalRecorded: proposal.status === "approved",
                  },
                });
              };
              const failedAction = entry?.action;
              const recovery = () => {
                if (reload) return () => handleReload(proposal.proposalId);
                if (
                  result?.kind !== "failed" ||
                  proposal.application ||
                  !failedAction
                )
                  return;
                switch (result.retry) {
                  case "approve":
                    return () => action({ kind: "approve" });
                  case "apply-only":
                    if (proposal.status === "approved")
                      return () => action({ kind: "retry-apply" });
                    return;
                  case "record-decision":
                    if (failedAction.kind === "decide")
                      return () => action(failedAction);
                    return;
                  case "duplicate-choice":
                    // A candidates-only card starts again from its choices, with its own origin.
                    if (failedAction.kind === "resolve-candidates")
                      return () => rememberResult(proposal.proposalId, null);
                    if (failedAction.kind === "resolve")
                      return () =>
                        rememberResult(proposal.proposalId, {
                          result: {
                            ...failedAction.review,
                            ref: {
                              ...failedAction.review.ref,
                              revisionId: result.ref.revisionId,
                            },
                            approvalRecorded: result.approvalRecorded === true,
                          },
                          action: failedAction,
                        });
                    return;
                }
              };
              const candidateRef =
                proposal.match.status === "probable-duplicate"
                  ? proposal.match.candidates[0]
                  : undefined;
              const candidateName =
                storeProjection?.existingEventsCatalog?.find(
                  (event) => event.ref === candidateRef,
                )?.title;
              return (
                <ChronicleProposalCard
                  key={proposal.proposalId}
                  proposal={proposal}
                  selected={proposal.proposalId === selectedProposalId}
                  onSelect={() => handleSelect(proposal.proposalId)}
                  onDecide={(decision) =>
                    action(
                      decision === "approved"
                        ? { kind: "approve" }
                        : { kind: "decide", decision },
                    )
                  }
                  onRetryApply={() => action({ kind: "retry-apply" })}
                  onDuplicateChoice={choice}
                  onReapprove={() => handleReapprove([proposal.proposalId])}
                  onRecover={recovery()}
                  duplicateCandidateName={candidateName}
                  candidates={candidateRowsFor(proposal, eventTitles)}
                  result={result}
                  duplicate={duplicate}
                  disabled={blocked}
                  reloadDisabled={busy || !boundToStore}
                />
              );
            })
          )}
        </div>
      </div>

      <div className="flex max-h-80 min-w-0 flex-col gap-3 overflow-y-auto px-3 py-2">
        {reviewNeedsReload && (
          <div role="status" className="text-xs text-destructive">
            <p>{t("chronicle.actionResult.refreshFailed")}</p>
            <button
              type="button"
              disabled={busy}
              onClick={() => handleReload()}
              className="underline"
            >
              {t("chronicle.actionResult.reload")}
            </button>
          </div>
        )}
        <span className="text-xs font-medium text-foreground">詳細</span>
        {persistError ? (
          <p
            className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-destructive"
            data-testid="chronicle-proposal-persist-error"
          >
            {persistError}
          </p>
        ) : null}
        {!selected ? (
          <p className="text-xs text-muted-foreground">
            提案を選択してください
          </p>
        ) : selected.application !== null ? (
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">{selected.displayTitle}</p>
            <p
              className="text-xs text-muted-foreground"
              data-testid="chronicle-proposal-applied-detail"
            >
              {appliedState(selected) === "removed" &&
              selected.redecide !== null &&
              selected.redecide !== "unverified"
                ? `${t(
                    "chronicle.extract.removedDetail",
                    "取り込んだ出来事が年表から消えたため、この提案の承認は外れています。編集・判断・再適用はできません。承認し直すと、取り込み済みに戻ります。",
                  )}（${describeRemoval(
                    selected.redecide,
                    (key, fallback, values) => t(key, fallback, values),
                  )}）`
                : appliedState(selected) === "unverified"
                  ? t(
                      "chronicle.extract.appliedUnverifiedDetail",
                      "このProposalは取り込み済みですが、取り込んだ出来事が今も年表にあるかを確かめられませんでした。編集・判断・再適用はできません。",
                    )
                  : "このProposalは取り込み済みです。編集・判断・再適用はできません。"}
            </p>
            <ChronicleEvidencePane
              proposal={selected}
              onEvidenceClick={onEvidenceClick}
            />
          </div>
        ) : selected.applicability === "already-satisfied" ? (
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">{selected.displayTitle}</p>
            <p className="text-xs text-muted-foreground">
              既に同じEventが登録されています。適用不要・完了扱いです。
            </p>
            <ChronicleEvidencePane
              proposal={selected}
              onEvidenceClick={onEvidenceClick}
            />
          </div>
        ) : (
          <>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">タイトル</span>
              <input
                className="rounded border border-border bg-background px-2 py-1 text-sm focus:outline-none"
                value={titleValue}
                disabled={!boundToStore || editDisabled}
                onChange={(event) => setDraftTitle(event.target.value)}
                onBlur={() => {
                  if (!boundToStore || draftTitle === null) return;
                  const title = draftTitle;
                  handleRevise(selected.proposalId, { title }, () => {
                    if (
                      useChronicleExtractionStore.getState()
                        .selectedProposalId === selected.proposalId
                    )
                      setDraftTitle((draft) =>
                        draft === title ? null : draft,
                      );
                  });
                }}
                data-testid="chronicle-proposal-title-input"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">補足</span>
              <textarea
                className="min-h-[52px] rounded border border-border bg-background px-2 py-1 text-sm focus:outline-none"
                value={noteValue}
                disabled={!boundToStore || editDisabled}
                onChange={(event) => setDraftNote(event.target.value)}
                onBlur={() => {
                  if (!boundToStore || draftNote === null) return;
                  const note = draftNote;
                  handleRevise(selected.proposalId, { note }, () => {
                    if (
                      useChronicleExtractionStore.getState()
                        .selectedProposalId === selected.proposalId
                    )
                      setDraftNote((draft) => (draft === note ? null : draft));
                  });
                }}
                data-testid="chronicle-proposal-note-input"
              />
            </label>
            <ChronicleEvidencePane
              proposal={selected}
              onEvidenceClick={onEvidenceClick}
            />
          </>
        )}
      </div>
    </div>
  );

  return (
    <>
      {review}
      <ChronicleBatchApplyStatus
        status={batch}
        stopping={stopping}
        onStop={() => {
          stopRequested.current = true;
          setStopping(true);
        }}
      />
      {renderFooter?.(
        boundToStore && applyCandidates.length > 0 ? (
          <button
            type="button"
            onClick={() => handleBatch(false)}
            disabled={reviewControlsDisabled}
            className="max-w-full whitespace-normal rounded bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground [overflow-wrap:anywhere] hover:bg-primary/90 disabled:opacity-50"
          >
            {t("chronicle.actionResult.batch.button")}
          </button>
        ) : null,
      )}
    </>
  );
}
