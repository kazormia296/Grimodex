import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { ChronicleEventHint } from "@/application/narrative-extraction/nativeApi";
import { describeBulkApprovalReasons } from "./chronicleBulkApprovalReasons";
import {
  describeReapprovalReason,
  describeRemoval,
  type ReapprovalTranslate,
} from "./chronicleReapprovalText";
import type {
  ChronicleReviewProposal,
  ProbableDuplicateChoice,
} from "./chronicleExtractionStore";
import { isBulkApprovalTarget } from "./chronicleExtractionStore";
import { useTreeStore } from "@/features/tree/treeStore";
import type { ChronicleProposalActionResult } from "./extraction/chronicleProposalActions";
import { chronicleActionResultText } from "./chronicleActionResultText";

export interface ChronicleProposalCardProps {
  readonly proposal: ChronicleReviewProposal;
  readonly selected?: boolean;
  readonly onSelect?: () => void;
  readonly onDecide?: (status: "approved" | "rejected" | "held") => void;
  readonly onRetryApply?: () => void;
  readonly onRecover?: () => void;
  readonly result?: ChronicleProposalActionResult;
  readonly duplicate?: Extract<
    ChronicleProposalActionResult,
    { kind: "duplicate-review-required" }
  > | null;
  readonly reloadDisabled?: boolean;
  readonly duplicateCandidateName?: string;
  /** The candidate rows on screen, in Native's order, with their titles read. */
  readonly candidates?: readonly ChronicleCandidateRow[];
  /**
   * `candidateEventIds` is the candidate numbers on screen; `existingEventId`
   * is the one answered "same". Both are omitted when no row is on screen.
   */
  readonly onDuplicateChoice?: (
    choice: ProbableDuplicateChoice,
    candidateEventIds?: readonly string[],
    existingEventId?: string,
  ) => void;
  /** SRD/1 RA7: re-approve this one proposal (Native decides if it can). */
  readonly onReapprove?: () => void;
  readonly disabled?: boolean;
}

/** One candidate row: an existing timeline Event that may be the same as this proposal. */
export interface ChronicleCandidateRow {
  readonly eventId: string;
  readonly title: string;
  readonly reasons: readonly ChronicleEventHint["reasons"][number][];
}

// The reason signs the screen can name (the table in chronicleActionResultText).
const KNOWN_EVENT_REASONS: ReadonlySet<string> = new Set([
  "same-title",
  "same-imported-title",
  "same-quote",
  "previously-same",
  "previously-different",
]);

/**
 * How an applied proposal stands now (SRD/1 RD1/RD2, Native's values only):
 * still applied, taken off because its event was removed, or not confirmed
 * because the re-read failed. `null` for a proposal that is not applied.
 */
export type AppliedState = "applied" | "removed" | "unverified";

export function appliedState(
  proposal: ChronicleReviewProposal,
): AppliedState | null {
  if (proposal.application === null) return null;
  if (proposal.redecide === "unverified") return "unverified";
  if (proposal.redecide?.rejectedBy === "event-removed") return "removed";
  return "applied";
}

function statusGlyph(proposal: ChronicleReviewProposal): string {
  const applied = appliedState(proposal);
  if (applied === "removed") return "☒";
  if (applied === "unverified") return "?";
  if (applied === "applied") return "✓";
  if (proposal.applicability === "already-satisfied") return "✓";
  if (proposal.match.status === "probable-duplicate") return "⚠";
  if (proposal.status === "approved") return "☑";
  if (proposal.status === "rejected") return "☒";
  if (proposal.status === "deferred" || proposal.status === "held") return "…";
  return "□";
}

/**
 * Compact list-row card with review actions and their results.
 */
export function ChronicleProposalCard({
  proposal,
  selected = false,
  onSelect,
  onDecide,
  onRetryApply,
  onRecover,
  result,
  duplicate,
  reloadDisabled,
  duplicateCandidateName,
  candidates,
  onDuplicateChoice,
  onReapprove,
  disabled = false,
}: ChronicleProposalCardProps) {
  const { t } = useTranslation();
  const uid = useId();
  const nodes = useTreeStore((state) =>
    result?.kind === "failed" && result.changedSceneIds.length > 0
      ? state.nodes
      : undefined,
  );
  const resultText =
    result &&
    chronicleActionResultText(
      t,
      result,
      result.kind === "failed" && result.evidenceChanged
        ? result.changedSceneIds.flatMap((id) => {
            const name = nodes?.find(
              (node) =>
                node.id === id &&
                node.projectId === result.ref.projectId &&
                node.nodeType === "scene",
            )?.title;
            return name ? [name] : [];
          })
        : [],
    );
  const retry = result?.kind === "failed" ? result.retry : null;
  const reload = retry === "reload" || result?.kind === "stale";
  const recoveryLabel = reload
    ? "reload"
    : retry === "approve"
      ? "retryApprove"
      : retry === "record-decision"
        ? "retryDecision"
        : retry === "apply-only"
          ? "retryApply"
          : "retryDuplicate";
  const alreadySatisfied = proposal.applicability === "already-satisfied";
  const applied = proposal.application !== null;
  const appliedNow = appliedState(proposal);
  const redecide =
    proposal.redecide !== null && proposal.redecide !== "unverified"
      ? proposal.redecide
      : null;
  const translate: ReapprovalTranslate = (key, fallback, values) =>
    t(key, fallback, values);
  const reapprovable =
    appliedNow === "removed" && redecide?.reapproval.available === true;
  const reapproveBlocked =
    appliedNow === "removed" && !reapprovable
      ? (describeReapprovalReason(redecide?.reapproval.reason, translate) ??
        t(
          "chronicle.extract.reapproveReason.unknown",
          "確かめられませんでした",
        ))
      : null;
  const probable =
    proposal.match.status === "probable-duplicate" ? proposal.match : null;
  // Native's judgement only (BAO/1, B3): the card never computes it.
  const bulkTarget =
    !alreadySatisfied && !applied && isBulkApprovalTarget(proposal);
  const approved = proposal.status === "approved";
  const actionable = !alreadySatisfied && !applied;
  // Candidate rows show only while the proposal is still open (`actionable`).
  const candidateRows = actionable ? (candidates ?? []) : [];
  const rowsShown = candidateRows.length > 0;
  // This revision was answered "different": the candidate question is not asked again.
  const answeredDifferent =
    proposal.probableDuplicateChoice === "create-as-new";
  // A title-matched card (probable, or a duplicate result) keeps its card-level choices.
  const titleMatched = probable !== null || duplicate != null;
  const showDuplicateChoices =
    actionable &&
    (duplicate ||
      (probable && !retry && !reload) ||
      (rowsShown && !retry && !reload && !answeredDifferent));
  // Two or more candidates: no card-level "same" choice; each row carries its own.
  const choiceKinds: readonly ProbableDuplicateChoice[] =
    candidateRows.length >= 2
      ? ["create-as-new", "hold"]
      : ["create-as-new", "skip-as-same", "hold"];
  // The rows' "same" follows the card's choices: a candidates-only card answered
  // "different" shows no choices, so it has no row "same" either.
  const rowSkipShown = showDuplicateChoices && candidateRows.length >= 2;
  // The heading the card already shows: the probable note, or the duplicate result's text.
  const headingShown =
    (probable !== null && actionable && !duplicate) ||
    result?.kind === "duplicate-review-required";
  const showCandidateHeading = rowsShown && !headingShown;
  // What a choice sends: the candidate numbers on screen, and the "same" one.
  // With no row on screen the call is the same as before (no numbers).
  const answer = (
    choice: ProbableDuplicateChoice,
    existingEventId?: string,
  ) => {
    if (!rowsShown) {
      onDuplicateChoice?.(choice);
      return;
    }
    // A title-matched "hold" keeps its record without numbers. A candidates-only
    // "hold" sends the numbers on screen, since an empty list is refused as stale.
    if (choice === "hold" && titleMatched) {
      onDuplicateChoice?.(choice);
      return;
    }
    const ids = candidateRows.map((row) => row.eventId);
    if (existingEventId === undefined) onDuplicateChoice?.(choice, ids);
    else onDuplicateChoice?.(choice, ids, existingEventId);
  };
  const reasonSentences =
    alreadySatisfied || applied || bulkTarget
      ? []
      : describeBulkApprovalReasons(
          proposal.bulkApproval,
          (key, fallback) => t(key, fallback),
          { omitDuplicate: probable !== null },
        );

  return (
    <div
      className={`flex flex-col gap-1.5 border-b border-border px-2 py-2 last:border-b-0 ${
        selected ? "bg-accent/50" : "hover:bg-accent/30"
      }`}
      data-testid={`chronicle-proposal-card-${proposal.proposalId}`}
      data-selected={selected ? "true" : "false"}
    >
      <button
        type="button"
        className="flex w-full items-start gap-2 text-left"
        onClick={onSelect}
      >
        <span className="mt-0.5 w-4 shrink-0 text-xs" aria-hidden>
          {statusGlyph(proposal)}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">
            {proposal.displayTitle}
          </span>
          {alreadySatisfied && (
            <span className="block text-[10px] text-muted-foreground">
              既に同じEventが登録されています（適用不要）
            </span>
          )}
          {appliedNow === "applied" && (
            <span className="block text-[10px] text-emerald-700 dark:text-emerald-400">
              取り込み済み（再適用しません）
            </span>
          )}
          {appliedNow === "removed" && redecide && (
            <span
              className="block text-[10px] text-amber-700 dark:text-amber-400"
              data-testid={`chronicle-proposal-removed-${proposal.proposalId}`}
            >
              {t(
                "chronicle.extract.removedRejection",
                "却下（出来事を消したため）",
              )}
              {" — "}
              {describeRemoval(redecide, translate)}
            </span>
          )}
          {appliedNow === "unverified" && (
            <span
              className="block text-[10px] text-muted-foreground"
              data-testid={`chronicle-proposal-unverified-${proposal.proposalId}`}
            >
              {t(
                "chronicle.extract.appliedUnverified",
                "取り込んだ出来事の状態を確かめられませんでした",
              )}
            </span>
          )}
          {probable && actionable && !duplicate && (
            <span className="block text-[10px] text-amber-700 dark:text-amber-400">
              {t("chronicle.actionResult.duplicate")}
            </span>
          )}
          {actionable &&
            (proposal.status === "deferred" || proposal.status === "held") && (
              <span className="block text-[10px] text-muted-foreground">
                {t("chronicle.actionResult.hold")}
              </span>
            )}
          {bulkTarget && (
            <span
              className="block text-[10px] text-emerald-700 dark:text-emerald-400"
              data-testid={`chronicle-proposal-bulk-target-${proposal.proposalId}`}
            >
              {t("chronicle.extract.bulkTarget", "まとめて承認の対象")}
            </span>
          )}
          {reasonSentences.length > 0 && (
            <span
              className="block text-[10px] text-muted-foreground"
              data-testid={`chronicle-proposal-reasons-${proposal.proposalId}`}
            >
              {reasonSentences.join("　")}
            </span>
          )}
        </span>
      </button>

      {appliedNow === "removed" && (
        <div className="flex flex-wrap items-center gap-1 pl-6">
          <button
            type="button"
            className="rounded px-1.5 py-0.5 text-[10px] text-primary hover:bg-primary/10 disabled:opacity-40"
            disabled={disabled || !reapprovable}
            onClick={() => onReapprove?.()}
            data-testid={`chronicle-proposal-reapprove-${proposal.proposalId}`}
          >
            {t("chronicle.extract.reapprove", "承認し直す")}
          </button>
          {reapproveBlocked && (
            <span
              className="text-[10px] text-muted-foreground"
              data-testid={`chronicle-proposal-reapprove-blocked-${proposal.proposalId}`}
            >
              {reapproveBlocked}
            </span>
          )}
        </div>
      )}

      {resultText && (
        <p
          role="status"
          className="break-words pl-6 text-[11px] text-muted-foreground"
          data-testid={`chronicle-action-result-${proposal.proposalId}`}
        >
          {resultText}
        </p>
      )}
      {onRecover && (
        <div className="pl-6">
          <button
            type="button"
            className="rounded px-1.5 py-0.5 text-[10px] text-primary underline disabled:opacity-40"
            onClick={onRecover}
            disabled={reload ? reloadDisabled : disabled}
          >
            {t(`chronicle.actionResult.${recoveryLabel}`)}
          </button>
        </div>
      )}

      {showCandidateHeading && (
        <p className="pl-6 text-[10px] text-amber-700 dark:text-amber-400">
          {t("chronicle.actionResult.duplicate")}
        </p>
      )}
      {rowsShown && (
        <ul
          className="flex flex-col gap-0.5 pl-6"
          data-testid={`chronicle-candidate-rows-${proposal.proposalId}`}
        >
          {candidateRows.map((row, index) => {
            const titleId = `${uid}-candidate-${index}`;
            const reasonText = row.reasons
              .filter((reason) => KNOWN_EVENT_REASONS.has(reason))
              .map((reason) =>
                t(`chronicle.actionResult.eventReasons.${reason}`),
              )
              .join(t("chronicle.actionResult.sceneSeparator"));
            return (
              <li
                key={row.eventId}
                className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[11px]"
                data-testid={`chronicle-candidate-row-${proposal.proposalId}-${row.eventId}`}
              >
                <span
                  id={titleId}
                  className="min-w-0 text-foreground [overflow-wrap:anywhere]"
                >
                  {row.title.trim() ||
                    t("chronicle.reapproveAll.noTitle", "（題なし）")}
                </span>
                {reasonText && (
                  <span className="text-[10px] text-muted-foreground">
                    {reasonText}
                  </span>
                )}
                {rowSkipShown && (
                  <button
                    type="button"
                    className={`rounded border px-1.5 py-0.5 text-[10px] disabled:opacity-40 ${
                      proposal.probableDuplicateChoice === "skip-as-same"
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border text-muted-foreground hover:bg-accent"
                    }`}
                    aria-describedby={titleId}
                    disabled={disabled}
                    onClick={() => answer("skip-as-same", row.eventId)}
                  >
                    {t("chronicle.actionResult.choices.skip-as-same")}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {actionable && (!showDuplicateChoices || (approved && !duplicate)) && (
        <div className="flex flex-wrap gap-1 pl-6">
          {(!retry || retry === "reload") && (
            <button
              type="button"
              className="rounded px-1.5 py-0.5 text-[10px] text-primary hover:bg-primary/10 disabled:opacity-40"
              disabled={disabled}
              onClick={() =>
                approved ? onRetryApply?.() : onDecide?.("approved")
              }
            >
              {t(
                approved
                  ? "chronicle.actionResult.add"
                  : "chronicle.actionResult.approve",
              )}
            </button>
          )}
          {!showDuplicateChoices && (
            <>
              <button
                type="button"
                className="rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-accent disabled:opacity-40"
                disabled={
                  disabled ||
                  proposal.status === "rejected" ||
                  (probable !== null && retry !== "reextract-or-reject")
                }
                onClick={() => onDecide?.("rejected")}
              >
                {t("chronicle.actionResult.reject")}
              </button>
              <button
                type="button"
                className="rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-accent disabled:opacity-40"
                disabled={
                  disabled ||
                  proposal.status === "deferred" ||
                  proposal.status === "held" ||
                  probable !== null
                }
                onClick={() => onDecide?.("held")}
              >
                {t("chronicle.actionResult.hold")}
              </button>
            </>
          )}
        </div>
      )}

      {showDuplicateChoices && (
        <div
          className="flex flex-col gap-1 pl-6"
          data-testid={`chronicle-duplicate-choices-${proposal.proposalId}`}
        >
          {duplicateCandidateName && !rowsShown && (
            <p className="text-[10px] text-muted-foreground">
              {t("chronicle.actionResult.duplicateCandidate", {
                name: duplicateCandidateName,
              })}
            </p>
          )}
          <div className="flex flex-wrap gap-1">
            {choiceKinds.map((choice) => (
              <button
                key={choice}
                type="button"
                className={`rounded border px-1.5 py-0.5 text-[10px] ${
                  proposal.probableDuplicateChoice === choice
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-border text-muted-foreground hover:bg-accent"
                }`}
                onClick={() =>
                  answer(
                    choice,
                    choice === "skip-as-same"
                      ? candidateRows[0]?.eventId
                      : undefined,
                  )
                }
                disabled={disabled}
              >
                {t(`chronicle.actionResult.choices.${choice}`)}
              </button>
            ))}
            {rowsShown && !titleMatched && (
              <button
                type="button"
                className="rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-accent disabled:opacity-40"
                disabled={disabled || proposal.status === "rejected"}
                onClick={() => onDecide?.("rejected")}
              >
                {t("chronicle.actionResult.reject")}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
