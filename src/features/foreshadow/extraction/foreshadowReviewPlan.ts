import type {
  ForeshadowReviewPlanned,
  ForeshadowReviewPlanResult,
  ForeshadowReviewProposal,
} from "./proposalPlanner";

export interface ForeshadowReviewUnit {
  readonly planned: ForeshadowReviewPlanned;
  readonly blocked: boolean;
  readonly sameSceneOrderConflict: boolean;
  readonly sameSceneOrderConflicts: readonly {
    readonly reason: "same-scene-order";
    readonly setupSignalId: string;
    readonly payoffSignalId: string;
  }[];
  readonly bridgeKindRequired: readonly {
    readonly reason: "bridge-kind-required";
    readonly setupSignalId: string;
    readonly payoffSignalId: string;
  }[];
  readonly needsConfirmation: boolean;
  readonly noPayoffFound: boolean;
  readonly intent?: "create-new-chosen";
}

export interface ForeshadowReviewUnitResult {
  readonly outcome: ForeshadowReviewPlanResult["outcome"];
  readonly units: readonly ForeshadowReviewUnit[];
  readonly rejected: readonly {
    acceptedIndex: number;
    reason:
      | "foreign-child"
      | "duplicate-child"
      | "root-only"
      | "unknown-location";
  }[];
}

type AnchorLocations = ReadonlyMap<
  string,
  {
    readonly documentRef: string;
    readonly start: number;
    readonly end: number;
  }
>;
type Marker = ForeshadowReviewProposal[
  | "setupProposals"
  | "payoffProposals"][number];

function locate<T extends Marker>(
  markers: readonly T[],
  locations: AnchorLocations,
) {
  const seen = new Set<string>();
  const rows = [];
  let duplicate = false;
  for (const marker of markers) {
    const { payload } = marker;
    const positions = new Set<string>();
    let start = Infinity;
    for (const id of payload.evidenceAnchorIds) {
      const location = locations.get(id);
      if (
        !location ||
        location.documentRef !== payload.documentRef ||
        id === "ev:stub"
      )
        return;
      positions.add(
        JSON.stringify([location.documentRef, location.start, location.end]),
      );
      start = Math.min(start, location.start);
    }
    // 引用の列挙順や別 ID で同じ位置の集合を区別しない。
    const key = JSON.stringify([...positions].sort());
    if (seen.has(key)) duplicate = true;
    seen.add(key);
    rows.push({ marker, start });
  }
  return { rows, duplicate };
}

function reviewUnit(
  planned: ForeshadowReviewPlanned,
  locations: AnchorLocations,
):
  | ForeshadowReviewUnit
  | ForeshadowReviewUnitResult["rejected"][number]["reason"] {
  const { proposal, item } = planned;
  const { setupProposals, payoffProposals, edgeProposals, hypothesisId } =
    proposal;
  const children = [
    ...setupProposals,
    ...payoffProposals,
    ...edgeProposals,
    ...proposal.codexLinkProposals,
    proposal.qualityReport,
  ];
  const root = proposal.threadProposal.payload;
  if (
    root.threadHypothesisId !== hypothesisId ||
    children.some(({ payload }) => payload.threadHypothesisId !== hypothesisId)
  )
    return "foreign-child";

  const setups = locate(setupProposals, locations);
  const payoffs = locate(payoffProposals, locations);
  if (
    !setups ||
    !payoffs ||
    edgeProposals.some(({ payload }) =>
      payload.evidenceAnchorIds.some(
        (id) => id === "ev:stub" || !locations.has(id),
      ),
    )
  )
    return "unknown-location";
  if (setups.duplicate || payoffs.duplicate) return "duplicate-child";
  if (
    !setupProposals.length &&
    !payoffProposals.length &&
    root.binding.kind !== "already-satisfied"
  ) {
    return "root-only";
  }

  // Native の validate_items と同じく、対応から外れた組も全て調べる。
  const sameSceneOrderConflicts: ForeshadowReviewUnit["sameSceneOrderConflicts"][number][] =
    [];
  for (const { marker: setup, start: setupStart } of setups.rows) {
    for (const { marker: payoff, start: payoffStart } of payoffs.rows) {
      if (
        setup.payload.documentRef === payoff.payload.documentRef &&
        setupStart >= payoffStart
      ) {
        sameSceneOrderConflicts.push({
          reason: "same-scene-order",
          setupSignalId: setup.payload.setupSignalId,
          payoffSignalId: payoff.payload.payoffSignalId,
        });
      }
    }
  }
  const sameSceneOrderConflict = sameSceneOrderConflicts.length > 0;
  // 対応の種類が無い組（null）は、作者が種類を選ぶまで取り込めない。
  const bridgeKindRequired = edgeProposals
    .filter(({ payload }) => payload.bridgeKind === null)
    .map(({ payload }) => ({
      reason: "bridge-kind-required" as const,
      setupSignalId: payload.setupSignalId,
      payoffSignalId: payload.payoffSignalId,
    }));
  const { existingResolution } = item.hypothesis;
  const { candidate } = item.source;
  return {
    planned,
    blocked:
      proposal.blocked ||
      sameSceneOrderConflict ||
      bridgeKindRequired.length > 0,
    sameSceneOrderConflict,
    sameSceneOrderConflicts,
    bridgeKindRequired,
    needsConfirmation:
      existingResolution.status === "ambiguous" ||
      (existingResolution.status === "resolved" &&
        existingResolution.method !== "user-confirmed") ||
      setupProposals.some(
        ({ payload }) =>
          payload.existing.status === "same-scene-different-anchor",
      ),
    noPayoffFound: !candidate.payoffs.length && !candidate.links.length,
    ...(item.authorChoice && { intent: item.authorChoice }),
  };
}

export function buildForeshadowReviewPlan({
  plan,
  anchorLocations,
}: {
  readonly plan: ForeshadowReviewPlanResult;
  readonly anchorLocations: AnchorLocations;
}): ForeshadowReviewUnitResult {
  const units: ForeshadowReviewUnit[] = [];
  const rejected: ForeshadowReviewUnitResult["rejected"][number][] = [];
  for (const planned of plan.planned) {
    const unit = reviewUnit(planned, anchorLocations);
    if (typeof unit === "string") {
      rejected.push({
        acceptedIndex: planned.item.source.acceptedIndex,
        reason: unit,
      });
    } else {
      units.push(unit);
    }
  }
  return {
    outcome:
      plan.outcome === "accepted" && !units.length
        ? "all-dropped"
        : plan.outcome,
    units,
    rejected,
  };
}
