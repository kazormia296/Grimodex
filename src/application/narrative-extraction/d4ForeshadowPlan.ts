import { matchForeshadowReviewHypotheses } from "@/features/foreshadow/extraction/existingForeshadowMatcher";
import { buildForeshadowReviewHypotheses } from "@/features/foreshadow/extraction/foreshadowHypothesisAdapter";
import type {
  ForeshadowReviewDrop,
  ForeshadowReviewSetup,
} from "@/features/foreshadow/extraction/foreshadowReviewInput";
import {
  buildForeshadowReviewPlan,
  type ForeshadowReviewUnit,
} from "@/features/foreshadow/extraction/foreshadowReviewPlan";
import { adaptForeshadowSignals } from "@/features/foreshadow/extraction/foreshadowSignalAdapter";
import { planForeshadowReviewProposals } from "@/features/foreshadow/extraction/proposalPlanner";
import { pairForeshadowReviewSignals } from "@/features/foreshadow/extraction/signalIndex";
import type { ResolvedEvidenceAnchor } from "@/features/narrative-extraction/evidence/types";
import { buildNarrativeSourceView } from "@/features/narrative-extraction/source/sourceView";
import type { NarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/types";
import type { ChronicleForeshadowResult } from "./chronicleForeshadowReview";
import { resolveD4Citations } from "./d4Evidence";

export type AcceptedReview = Extract<ChronicleForeshadowResult, { ok: true }>;
const createId = () => crypto.randomUUID();

// Native の閉じた形式へ変換する。仮説の内部用 core と未判定の分類は保存しない。
function payloadFor({
  planned,
  blocked,
  needsConfirmation,
  sameSceneOrderConflict,
  noPayoffFound,
}: ForeshadowReviewUnit) {
  const {
    proposal,
    item: { source },
  } = planned;
  const { core, ...thread } = proposal.threadProposal.payload;
  const classification = ({
    signalKind,
    materiality,
  }: {
    signalKind?: string;
    materiality?: string;
  }) => ({
    signalKind: signalKind ?? null,
    materiality: materiality ?? null,
  });
  return {
    thread: { ...thread, centralConcern: core.unifyingConcern },
    setups: proposal.setupProposals.map(({ payload }, i) => ({
      ...payload,
      ...classification(source.candidate.setups[i]),
    })),
    payoffs: proposal.payoffProposals.map(({ payload }, i) => ({
      ...payload,
      ...classification(source.candidate.payoffs[i]),
    })),
    links: proposal.edgeProposals.map(({ payload }, i) => ({
      ...payload,
      reversedSceneOrder: source.pairs[i].reversedSceneOrder,
    })),
    removedSameScenePairCount: source.removedSameScenePairCount,
    blocked,
    needsConfirmation,
    sameSceneOrderConflict,
    noPayoffFound,
    omittedKinds: ["core"],
  };
}

export async function prepareForeshadowReview(
  snapshot: NarrativeCorpusSnapshot,
  review: AcceptedReview,
) {
  const dropped = [...review.dropped];
  if (!review.candidates.length) return { dropped, items: [] };
  const { documents } = snapshot;
  const sourceViews = await Promise.all(
    documents.map((document, i) =>
      buildNarrativeSourceView({
        ref: `S${String(i + 1).padStart(4, "0")}`,
        document,
        documentRange: { start: 0, end: document.canonical.text.length },
      }),
    ),
  );
  const context = {
    snapshot,
    sourceViews,
    createAnchorId: () => `ev:${createId()}`,
  };
  const reasons = new Map<number, ForeshadowReviewDrop["reason"]>();
  const resolved = await Promise.all(
    review.candidates.map(async ({ setups, payoffs }, index) => {
      const resolve = async ({
        citations,
      }: Pick<ForeshadowReviewSetup, "citations">) => {
        const result = await resolveD4Citations(citations, context);
        if (result.ok) return result.anchors;
        if (result.failures.some(({ status }) => status === "ambiguous")) {
          reasons.set(index, "ambiguous-quote");
        }
        return null;
      };
      return {
        setups: await Promise.all(setups.map(resolve)),
        payoffs: await Promise.all(payoffs.map(resolve)),
      };
    }),
  );
  const signals = adaptForeshadowSignals({
    parse: review,
    resolved,
    sceneDocumentRefs: new Map(documents.map((d) => [d.origin.nodeId, d.ref])),
    readingOrder: new Map(documents.map((d) => [d.ref, d.orderIndex])),
    createSignalId: createId,
    createInferenceId: createId,
  });
  const paired = pairForeshadowReviewSignals({
    signals,
    projectIdByDocumentRef: new Map(
      documents.map((d) => [d.ref, d.origin.projectId]),
    ),
  });
  const hypotheses = buildForeshadowReviewHypotheses({
    paired,
    createThreadId: () => `foreshadow-thread:${createId()}`,
    createInferenceId: createId,
    coverage: snapshot.omissions.length ? "partial" : "complete",
  });
  const catalog = review.catalog ?? [];
  const matches = matchForeshadowReviewHypotheses({
    items: hypotheses.items,
    catalog,
    refByForeshadowId: new Map(
      review.sentForeshadowIds.map((id, i) => [id, catalog[i].ref]),
    ),
  });
  const anchors = resolved.map(({ setups, payoffs }) =>
    [...setups, ...payoffs].flatMap((a): ResolvedEvidenceAnchor[] => a ?? []),
  );
  const locations = new Map(
    anchors
      .flat()
      .map((a) => [a.id, { documentRef: a.documentRef, ...a.canonicalRange }]),
  );
  const plan = planForeshadowReviewProposals({
    items: matches,
    upstreamOutcome: hypotheses.outcome,
    knownAnchorIds: new Set(locations.keys()),
    createId,
  });
  const { units, rejected } = buildForeshadowReviewPlan({
    plan,
    anchorLocations: locations,
  });
  const items = units
    .filter(({ planned }) =>
      planned.proposal.threadProposal.payload.title.trim(),
    )
    .map((unit) => ({
      index: unit.planned.item.source.acceptedIndex,
      payload: payloadFor(unit),
      anchors: anchors[unit.planned.item.source.acceptedIndex],
    }));
  for (const { acceptedIndex } of signals.dropped) {
    if (!reasons.has(acceptedIndex)) {
      reasons.set(acceptedIndex, "invalid-quote");
    }
  }
  for (const { acceptedIndex, reason } of paired.dropped) {
    if (reason === "same-scene-only") reasons.set(acceptedIndex, reason);
  }
  for (const { acceptedIndex, reason } of plan.notEligible) {
    if (
      reason === "setup-only-not-eligible" ||
      reason === "not-meeting-new-foreshadow-minimum"
    ) {
      reasons.set(acceptedIndex, "insufficient-detail");
    }
  }
  for (const { acceptedIndex, reason } of rejected) {
    if (reason === "duplicate-child") reasons.set(acceptedIndex, reason);
  }
  const retained = new Set(items.map(({ index }) => index));
  review.candidates.forEach(({ setups, payoffs }, index) => {
    if (retained.has(index)) return;
    const scenes = new Set([...setups, ...payoffs].map((s) => s.sceneId));
    dropped.push({
      index,
      reason: reasons.get(index) ?? "invalid-candidate",
      sceneId: scenes.size === 1 ? [...scenes][0] : undefined,
    });
  });
  return { items, dropped };
}
