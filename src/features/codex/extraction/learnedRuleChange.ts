import type { NarrativeProposalStatus } from "@/features/narrative-extraction/runtime/types";

/**
 * 覚えた訂正の規則が変わった項目の提案かどうか。承認とまとめて承認を止め、拒否と保留はできる。
 * 承認済みと取り込み済みは変えない（承認済みは前の結び先のまま取り込める）。
 */
export function isLearnedRuleChangeBlocked(proposal: {
  readonly learnedRuleChanged?: boolean;
  readonly status: NarrativeProposalStatus;
  readonly application?: unknown;
}): boolean {
  return (
    proposal.learnedRuleChanged === true &&
    proposal.status !== "approved" &&
    !proposal.application
  );
}

/**
 * 覚えた規則の食い違いを知らせる提案かどうか。作者がまだ決めていない提案（未確認・保留）だけに出す。
 * 覚えた規則が変わった提案には、そちらの知らせだけを出す。
 */
export function isLearnedRuleConflictShown(proposal: {
  readonly learnedRuleConflict?: boolean;
  readonly learnedRuleChanged?: boolean;
  readonly status: NarrativeProposalStatus;
  readonly application?: unknown;
}): boolean {
  return (
    proposal.learnedRuleConflict === true &&
    proposal.learnedRuleChanged !== true &&
    (proposal.status === "unreviewed" ||
      proposal.status === "deferred" ||
      proposal.status === "held") &&
    !proposal.application
  );
}
