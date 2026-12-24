import type {
  PlannedPlotThreadProposal,
  planPlotThreadProposalsWithExclusions,
} from "./proposalPlanner";

type ProposalPlan = ReturnType<typeof planPlotThreadProposalsWithExclusions>;
type UnappliedReason =
  | ProposalPlan["notEligible"][number]["reason"]
  | "unknown-hypothesis"
  | "duplicate-marker"
  | "bind-existing"
  | "unresolved";

export interface PlotReviewUnit extends PlannedPlotThreadProposal {
  readonly intent?: "create-new-chosen";
}

export function buildPlotReviewPlan(
  { planned, notEligible }: ProposalPlan,
  createNewChosen: ReadonlySet<string>,
) {
  const units: PlotReviewUnit[] = [];
  const rejected: { hypothesisId: string; reason: "duplicate-marker" }[] = [];
  // 指定順を保ち、実際に intent を付ける指定だけを取り除く。
  const pending = new Map<string, UnappliedReason>();
  for (const id of createNewChosen) pending.set(id, "unknown-hypothesis");
  for (const { hypothesisId, reason } of notEligible) {
    if (pending.has(hypothesisId)) pending.set(hypothesisId, reason);
  }

  for (const proposal of planned) {
    const { hypothesisId, threadProposal, markerProposals } = proposal;
    const selected = pending.has(hypothesisId);
    const documents = new Set(
      markerProposals.map((m) => m.payload.documentRef),
    );
    if (documents.size !== markerProposals.length) {
      rejected.push({ hypothesisId, reason: "duplicate-marker" });
      if (selected) pending.set(hypothesisId, "duplicate-marker");
      continue;
    }

    // absent だけが追加候補。same は既存参照を保ち、phase の違いは根ごと確認する。
    const phaseConflict = markerProposals.some(
      (m) => m.payload.existing.status === "same-scene-different-phase",
    );
    const { kind } = threadProposal.payload.binding;
    if (selected) {
      if (kind === "create-new") pending.delete(hypothesisId);
      else pending.set(hypothesisId, kind);
    }
    units.push({
      ...proposal,
      ...(phaseConflict && {
        blocked: true,
        blockedReason: proposal.blockedReason ?? "same-scene-different-phase",
      }),
      ...(selected && kind === "create-new" && { intent: "create-new-chosen" }),
    });
  }

  const unappliedChoices = Array.from(pending, ([hypothesisId, reason]) => ({
    hypothesisId,
    reason,
  }));
  return { units, rejected, unappliedChoices };
}
