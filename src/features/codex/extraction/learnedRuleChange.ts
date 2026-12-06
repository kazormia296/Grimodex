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
