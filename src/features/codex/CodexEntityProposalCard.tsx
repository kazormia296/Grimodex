import { useTranslation } from "react-i18next";
import type { CodexEntityReviewProposal } from "./codexStructureExtractionStore";
import { isSafeForCodexEntityBulkApprove } from "./codexStructureExtractionStore";
import type { NarrativeProposalStatus } from "@/features/narrative-extraction/runtime/types";
import {
  BLOCKED_REASON_IDENTITY_RULE_EXCLUDED,
  BLOCKED_REASON_LEARNED_RULE_CHANGED,
  localizeBlockedReason,
} from "./extraction/blockedReasons";
import "./identityCorrection/learnedRulesTranslations";
import {
  isLearnedRuleChangeBlocked,
  isLearnedRuleConflictShown,
} from "./extraction/learnedRuleChange";
import type { ProposalSceneNote } from "./extraction/proposalSceneNotes";

export interface CodexEntityProposalCardProps {
  readonly proposal: CodexEntityReviewProposal;
  readonly selected?: boolean;
  readonly applying?: boolean;
  /** 結び先 Entry の名前（既存への結び付けのとき）。無ければ不透明な ref を出す。 */
  readonly targetName?: string;
  /** 同じ名前の提案が複数ある時の、場面の注記（一覧の行で見分けるため）。 */
  readonly sceneNote?: ProposalSceneNote;
  readonly onSelect?: () => void;
  readonly onDecide?: (
    status: Exclude<NarrativeProposalStatus, "unreviewed">,
  ) => void;
}

function statusGlyph(proposal: CodexEntityReviewProposal): string {
  // 適用できない提案と覚えた規則が変わった提案も、拒否・保留した後はその判断の印を出す。
  if (proposal.status === "rejected") return "☒";
  if (proposal.status === "deferred" || proposal.status === "held") return "…";
  if (proposal.applicability === "blocked") return "⊘";
  if (
    isLearnedRuleChangeBlocked(proposal) &&
    proposal.status === "unreviewed"
  ) {
    return "⊘";
  }
  if (proposal.status === "approved") return "☑";
  return "□";
}

function bindingLabel(
  proposal: CodexEntityReviewProposal,
  targetName: string | undefined,
  existingLabel: (name: string) => string,
  createNewLabel: string,
  unresolvedLabel: string,
): string {
  const binding = proposal.proposal.payload.binding;
  if (binding.kind === "create-new") return createNewLabel;
  if (binding.kind === "bind-existing") {
    return existingLabel(targetName ?? binding.entityRef);
  }
  return unresolvedLabel;
}

/**
 * Compact list-row card for Codex Entity Binding proposals.
 */
export function CodexEntityProposalCard({
  proposal,
  selected = false,
  applying = false,
  targetName,
  sceneNote,
  onSelect,
  onDecide,
}: CodexEntityProposalCardProps) {
  const { t } = useTranslation();
  const blocked = proposal.applicability === "blocked";
  const applied = Boolean(proposal.application);
  const ruleChanged = isLearnedRuleChangeBlocked(proposal);
  const ruleConflict = isLearnedRuleConflictShown(proposal);
  // 結び付けが未解決の提案は、承認はできないが拒否と保留はできる。
  const unresolvedBinding =
    proposal.proposal.payload.binding.kind === "unresolved";
  // 覚えた「別人」の規則で候補が変わり、まとめて承認から外れた確認待ちの提案。
  const ruleChangedCandidates =
    proposal.identityRuleExclusionApplied === true &&
    proposal.status === "unreviewed" &&
    !applied &&
    !ruleChanged;
  const safeHint =
    !ruleChanged &&
    !blocked &&
    !applied &&
    proposal.status === "unreviewed" &&
    isSafeForCodexEntityBulkApprove(proposal.safety);

  return (
    <div
      className={`flex flex-col gap-1.5 border-b border-border px-2 py-2 last:border-b-0 ${
        selected ? "bg-accent/50" : "hover:bg-accent/30"
      }`}
      data-testid={`codex-entity-proposal-card-${proposal.proposalId}`}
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
          <span className="block text-[10px] text-muted-foreground">
            {bindingLabel(
              proposal,
              targetName,
              (name) => t("codex.structureReview.bindingExisting", { name }),
              t("codex.structureReview.entityCard.createNew"),
              t("codex.structureReview.entityCard.unresolved"),
            )}
          </span>
          {sceneNote && (
            <span
              className="block truncate text-[10px] text-muted-foreground"
              data-testid="codex-entity-scene-note"
            >
              {sceneNote.more > 0
                ? t("codex.structureReview.entityCard.sceneMore", {
                    title: sceneNote.title,
                    count: sceneNote.more,
                  })
                : t("codex.structureReview.entityCard.sceneOne", {
                    title: sceneNote.title,
                  })}
            </span>
          )}
          {blocked && (
            <span className="block text-[10px] text-amber-700 dark:text-amber-400">
              {localizeBlockedReason(proposal.blockedReason, t) ??
                t("codex.structureReview.entityCard.needsResolution")}
            </span>
          )}
          {ruleChanged && (
            <span
              className="block text-[10px] text-amber-700 dark:text-amber-400"
              data-testid="codex-entity-rule-changed-note"
            >
              {localizeBlockedReason(
                proposal.identityRuleExcluded
                  ? BLOCKED_REASON_IDENTITY_RULE_EXCLUDED
                  : BLOCKED_REASON_LEARNED_RULE_CHANGED,
                t,
              )}
            </span>
          )}
          {ruleChangedCandidates && (
            <span
              className="block text-[10px] text-amber-700 dark:text-amber-400"
              data-testid="codex-entity-rule-candidates-note"
            >
              {t("codex.structureReview.entityCard.ruleChangedCandidates")}
            </span>
          )}
          {ruleConflict && (
            <span
              className="block text-[10px] text-amber-700 dark:text-amber-400"
              data-testid="codex-entity-rule-conflict-note"
            >
              {t("codex.structureReview.entityCard.ruleConflict")}
            </span>
          )}
          {applied && (
            <span className="block text-[10px] text-muted-foreground">
              {t("codex.structureReview.entityCard.appliedReadonly")}
            </span>
          )}
          {proposal.staleBind && (
            <span
              className="block text-[10px] text-amber-700 dark:text-amber-400"
              data-testid="codex-entity-stale-bind-note"
            >
              {proposal.staleBindCause === "target-missing"
                ? t("codex.structureReview.staleBindTargetMissing")
                : t("codex.structureReview.staleBind")}
            </span>
          )}
          {proposal.carriedOver && (
            <span
              className="block text-[10px] text-muted-foreground"
              data-testid="codex-entity-carryover-note"
            >
              {t("codex.structureReview.carryover.mark")}
            </span>
          )}
          {safeHint && (
            <span className="block text-[10px] text-emerald-700 dark:text-emerald-400">
              {proposal.proposal.payload.binding.kind === "bind-existing"
                ? t("codex.structureReview.safeHintBind")
                : t("codex.structureReview.safeHintCreate")}
            </span>
          )}
        </span>
      </button>

      {(!blocked || unresolvedBinding) && !applied && (
        <div className="flex flex-wrap gap-1 pl-6">
          {!blocked && (
            <button
              type="button"
              className="rounded px-1.5 py-0.5 text-[10px] text-primary hover:bg-primary/10 disabled:opacity-40"
              disabled={
                applying || ruleChanged || proposal.status === "approved"
              }
              onClick={() => onDecide?.("approved")}
            >
              {t("codex.structureReview.entityCard.approve")}
            </button>
          )}
          <button
            type="button"
            className="rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-accent disabled:opacity-40"
            disabled={applying || proposal.status === "rejected"}
            onClick={() => onDecide?.("rejected")}
          >
            {t("codex.structureReview.entityCard.reject")}
          </button>
          <button
            type="button"
            className="rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-accent disabled:opacity-40"
            disabled={
              applying ||
              proposal.status === "deferred" ||
              proposal.status === "held"
            }
            onClick={() => onDecide?.("deferred")}
          >
            {t("codex.structureReview.entityCard.defer")}
          </button>
        </div>
      )}
    </div>
  );
}
