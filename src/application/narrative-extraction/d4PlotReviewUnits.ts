import { resolveD4Citations } from "./d4Evidence";
import type {
  NarrativeCorpusSnapshot,
  NarrativeSourceView,
} from "@/features/narrative-extraction/source/types";
import type { ResolvedEvidenceAnchor } from "@/features/narrative-extraction/evidence/types";
import type { DocumentRef } from "@/features/narrative-extraction/temporal/nodes";
import type { PlotThreadHypothesisPayload } from "@/features/narrative-extraction/ir/inferences/plotThreadHypothesis";
import {
  adaptPlotDevelopments,
  type PlotDevelopmentAdapterInput,
} from "@/features/plot-threads/extraction/plotDevelopmentAdapter";
import { buildThreadSignalIndex } from "@/features/plot-threads/extraction/signalIndex";
import { buildPlotThreadSeedManifest } from "@/features/plot-threads/extraction/seedManifest";
import { adaptPlotHypotheses } from "@/features/plot-threads/extraction/plotHypothesisAdapter";
import {
  matchPlotThreadForReview,
  type ExistingPlotThreadCatalogRecord,
} from "@/features/plot-threads/extraction/existingThreadMatcher";
import {
  planPlotThreadProposalsWithExclusions,
  type PlanPlotThreadProposalsInput,
} from "@/features/plot-threads/extraction/proposalPlanner";
import {
  buildPlotReviewPlan,
  type PlotReviewUnit,
} from "@/features/plot-threads/extraction/plotReviewPlan";

export interface D4PlotReviewUnitsInput {
  readonly parse: PlotDevelopmentAdapterInput["parse"];
  readonly snapshot: NarrativeCorpusSnapshot;
  readonly sourceViews: readonly NarrativeSourceView[];
  readonly sceneDocumentRefs: ReadonlyMap<string, DocumentRef>;
  readonly coverage: "complete" | "partial";
  /** prominence は組み立てのための仮の値。保存しない。 */
  readonly prominence: PlotThreadHypothesisPayload["prominence"];
  readonly scopeEntry: PlotThreadHypothesisPayload["scopeEntry"];
  readonly hasStableClosureEvidence: boolean;
  readonly catalog: readonly ExistingPlotThreadCatalogRecord[];
  readonly resolveExistingMarker: NonNullable<
    PlanPlotThreadProposalsInput["resolveExistingMarker"]
  >;
  readonly createId: () => string;
}

export type D4PlotUnitDropStage =
  | "parse"
  | "evidence"
  | "signals"
  | "hypothesis"
  | "eligibility"
  | "review-unit";

export interface D4PlotReviewUnitsResult {
  readonly unadopted: readonly {
    readonly stage: D4PlotUnitDropStage;
    readonly reason: string;
    readonly index: number;
  }[];
  readonly items: readonly {
    readonly index: number;
    readonly unit: PlotReviewUnit;
    readonly anchors: readonly ResolvedEvidenceAnchor[];
  }[];
  readonly drops: readonly {
    readonly stage: D4PlotUnitDropStage;
    readonly reason: string;
    readonly index: number;
  }[];
}

export async function buildD4PlotReviewUnits(
  input: D4PlotReviewUnitsInput,
): Promise<D4PlotReviewUnitsResult> {
  const resolved: (readonly (readonly ResolvedEvidenceAnchor[] | null)[])[] =
    [];
  const anchorsByCandidate: ResolvedEvidenceAnchor[][] =
    input.parse.candidates.map(() => []);
  for (const [candidateIndex, candidate] of input.parse.candidates.entries()) {
    const candidateResolutions: (readonly ResolvedEvidenceAnchor[] | null)[] =
      [];
    for (const development of candidate.developments) {
      const result = await resolveD4Citations(development.citations, {
        snapshot: input.snapshot,
        sourceViews: input.sourceViews,
        createAnchorId: input.createId,
      });
      const anchors = result.ok ? result.anchors : null;
      candidateResolutions.push(anchors);
      if (anchors) anchorsByCandidate[candidateIndex].push(...anchors);
    }
    resolved.push(candidateResolutions);
  }

  const adapted = adaptPlotDevelopments({
    parse: input.parse,
    resolved,
    sceneDocumentRefs: input.sceneDocumentRefs,
    createInferenceId: input.createId,
  });
  const unadopted: D4PlotReviewUnitsResult["unadopted"][number][] = [];
  const drops: D4PlotReviewUnitsResult["drops"][number][] =
    input.parse.dropped.map(({ index, reason }) => ({
      stage: "parse",
      reason,
      index,
    }));
  for (const { acceptedIndex, reason } of adapted.dropped) {
    const stage = reason === "unresolved-citation" ? "evidence" : "signals";
    drops.push({ stage, reason, index: acceptedIndex });
  }
  const unadoptedKeys = new Set<string>();
  for (const [index, candidate] of input.parse.candidates.entries()) {
    for (const development of candidate.developments) {
      if (
        development.materiality === "minor" &&
        development.centrality === "secondary"
      ) {
        const key = `signals:non-material-development:${index}`;
        if (unadoptedKeys.has(key)) continue;
        unadoptedKeys.add(key);
        unadopted.push({
          stage: "signals",
          reason: "non-material-development",
          index,
        });
      }
    }
  }

  const candidateIndexByDevelopmentId = new Map<string, number>();
  const developmentsById = new Map<
    string,
    (typeof adapted.candidates)[number]["developments"][number]["inference"]["payload"]
  >();
  const inferenceIdsByDevelopmentId = new Map<
    string,
    (typeof adapted.candidates)[number]["developments"][number]["inference"]["inferenceId"]
  >();
  const anchorsByDevelopmentId = new Map<
    string,
    readonly ResolvedEvidenceAnchor[]
  >();
  const allInferences = adapted.candidates.flatMap(
    ({ acceptedIndex, developments }) =>
      developments.map(({ inference, anchors }) => {
        candidateIndexByDevelopmentId.set(
          inference.payload.developmentId,
          acceptedIndex,
        );
        developmentsById.set(
          inference.payload.developmentId,
          inference.payload,
        );
        inferenceIdsByDevelopmentId.set(
          inference.payload.developmentId,
          inference.inferenceId,
        );
        anchorsByDevelopmentId.set(inference.payload.developmentId, anchors);
        return inference;
      }),
  );
  const signalIndex = buildThreadSignalIndex(allInferences, {
    resolveClusterKey: (payload) =>
      String(candidateIndexByDevelopmentId.get(payload.developmentId)),
  });
  const candidateByCluster = new Map(
    input.parse.candidates.map((candidate, index) => [
      String(index),
      candidate,
    ]),
  );
  const manifest = buildPlotThreadSeedManifest(signalIndex, {
    createId: input.createId,
    resolveHasCoreConcern: (clusterKey) =>
      (candidateByCluster.get(clusterKey)?.centralConcern.trim() ?? "") !== "",
    resolveExactEvidenceSites: (clusterKey) => {
      const anchors = anchorsByCandidate[Number(clusterKey)] ?? [];
      return new Set(
        anchors.map(
          ({ documentRef, canonicalRange }) =>
            `${documentRef}:${canonicalRange.start}:${canonicalRange.end}`,
        ),
      ).size;
    },
  });

  const hypotheses: PlotThreadHypothesisPayload[] = [];
  const candidateIndexByHypothesisId = new Map<string, number>();
  for (const seed of manifest.entries) {
    const candidateIndex = Number(seed.clusterKey);
    const candidate = candidateByCluster.get(seed.clusterKey);
    if (!candidate) continue;
    const result = adaptPlotHypotheses({
      clusters: [
        {
          seed,
          candidate,
          scopeEntry: input.scopeEntry,
          hasStableClosureEvidence: input.hasStableClosureEvidence,
          prominence: input.prominence,
          coverage: input.coverage,
        },
      ],
      developmentsById,
      inferenceIdsByDevelopmentId,
      anchorsByDevelopmentId,
      readingOrderByDocumentRef: new Map(
        input.snapshot.documents.map(({ ref, orderIndex }) => [
          ref,
          orderIndex,
        ]),
      ),
      createThreadId: () => `plot-thread:${input.createId()}`,
    });
    if (result.hypotheses.length === 0) {
      drops.push({
        stage: "hypothesis",
        reason: "no-hypothesis",
        index: candidateIndex,
      });
      continue;
    }
    for (const hypothesis of result.hypotheses) {
      const matched = matchPlotThreadForReview(
        {
          nameSuggestion: hypothesis.nameSuggestion,
          coreKind: "composite",
          markerDocumentRefs: hypothesis.markerCandidates.map(
            ({ documentRef }) => documentRef,
          ),
        },
        input.catalog,
      );
      hypotheses.push({
        ...hypothesis,
        prominence: input.prominence,
        coverage: input.coverage,
        existingResolution: matched,
      });
      candidateIndexByHypothesisId.set(hypothesis.threadId, candidateIndex);
    }
  }

  const plan = planPlotThreadProposalsWithExclusions({
    hypotheses,
    resolveExistingMarker: input.resolveExistingMarker,
    createId: input.createId,
  });
  for (const { hypothesisId, reason } of plan.notEligible) {
    drops.push({
      stage: "eligibility",
      reason,
      index: candidateIndexByHypothesisId.get(hypothesisId)!,
    });
  }
  const review = buildPlotReviewPlan(plan, new Set());
  for (const { hypothesisId, reason } of review.rejected) {
    drops.push({
      stage: "review-unit",
      reason,
      index: candidateIndexByHypothesisId.get(hypothesisId)!,
    });
  }
  const items = review.units.map((unit) => {
    const index = candidateIndexByHypothesisId.get(unit.hypothesisId)!;
    return { index, unit, anchors: anchorsByCandidate[index] };
  });
  return { items, drops, unadopted };
}
