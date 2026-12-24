import type { ResolvedEvidenceAnchor } from "@/features/narrative-extraction/evidence/types";
import type {
  PlotThreadHypothesisPayload,
  PlotThreadMarkerCandidate,
} from "@/features/narrative-extraction/ir/inferences/plotThreadHypothesis";
import type { ThreadDevelopmentInferencePayload } from "@/features/narrative-extraction/ir/inferences/threadDevelopment";
import type {
  DocumentRef,
  InferenceId,
} from "@/features/narrative-extraction/temporal/nodes";
import {
  assignMarkerRoles,
  shouldCreateMarkerCandidate,
  type MarkerRoleAssignment,
  type MarkerRoleInput,
} from "./markerRoleAssigner";
import type { PlotReviewCandidate } from "./plotReviewInput";
import type { PlotThreadSeedManifestEntry } from "./seedManifest";

export type PlotThreadHypothesisDraft = Omit<
  PlotThreadHypothesisPayload,
  "prominence" | "coverage"
> & {
  readonly prominence: PlotThreadHypothesisPayload["prominence"] | "unknown";
  readonly coverage: PlotThreadHypothesisPayload["coverage"] | "unknown";
};

export interface PlotHypothesisAdapterInput {
  readonly clusters: readonly {
    readonly seed: Pick<PlotThreadSeedManifestEntry, "developmentIds">;
    readonly candidate: PlotReviewCandidate;
    readonly scopeEntry: MarkerRoleInput["scopeEntry"];
    readonly hasStableClosureEvidence: boolean;
    readonly prominence?: PlotThreadHypothesisPayload["prominence"];
    readonly coverage?: PlotThreadHypothesisPayload["coverage"];
  }[];
  readonly developmentsById: ReadonlyMap<
    string,
    ThreadDevelopmentInferencePayload
  >;
  readonly inferenceIdsByDevelopmentId: ReadonlyMap<string, InferenceId>;
  readonly anchorsByDevelopmentId: ReadonlyMap<
    string,
    readonly ResolvedEvidenceAnchor[]
  >;
  readonly readingOrderByDocumentRef: ReadonlyMap<DocumentRef, number>;
  readonly createThreadId: () => PlotThreadHypothesisPayload["threadId"];
}

type MarkerRow = Omit<MarkerRoleInput, "isFirstInScope">;

function buildMarkers(rows: MarkerRow[]): PlotThreadMarkerCandidate[] {
  // 同じ場面では安定ソートで seed（応答）の展開順を保つ。
  rows.sort(
    (a, b) =>
      a.readingOrderIndex - b.readingOrderIndex ||
      a.documentRef.localeCompare(b.documentRef),
  );
  const roles = assignMarkerRoles(
    rows.map((row, i) => ({ ...row, isFirstInScope: i === 0 })),
  );
  const scenes = new Map<DocumentRef, MarkerRoleAssignment[]>();
  for (const role of roles) {
    const scene = scenes.get(role.documentRef);
    if (scene) scene.push(role);
    else scenes.set(role.documentRef, [role]);
  }
  return Array.from(scenes.values(), (scene): PlotThreadMarkerCandidate => {
    const first = scene[0];
    const [id, ...ids] = scene.flatMap((role) => role.developmentInferenceIds);
    const developmentInferenceIds: [InferenceId, ...InferenceId[]] = [
      id,
      ...ids,
    ];
    const [anchor, ...anchors] = [
      ...new Set(scene.flatMap((role) => role.evidenceAnchorIds)),
    ];
    return {
      documentRef: first.documentRef,
      primaryPhase: first.primaryPhase,
      secondaryPhase: null,
      noteSuggestion: null,
      developmentInferenceIds,
      evidenceAnchorIds: [anchor, ...anchors],
      roleSupport: [
        { reason: first.roleSupportReason, sourceIds: developmentInferenceIds },
      ],
    };
  });
}

export function adaptPlotHypotheses(input: PlotHypothesisAdapterInput) {
  const hypotheses: PlotThreadHypothesisDraft[] = [];
  let droppedDevelopmentCount = 0;
  let excludedMarkerCount = 0;

  for (const cluster of input.clusters) {
    const { seed, candidate, scopeEntry, hasStableClosureEvidence } = cluster;
    if (!candidate.centralConcern.trim()) continue;

    const rows: MarkerRow[] = [];
    const inferenceIds: InferenceId[] = [];
    const anchorBySite = new Map<string, string>();
    for (const id of seed.developmentIds) {
      const development = input.developmentsById.get(id);
      const inferenceId = input.inferenceIdsByDevelopmentId.get(id);
      if (!development || inferenceId === undefined) {
        droppedDevelopmentCount++;
        continue;
      }
      inferenceIds.push(inferenceId);
      const { documentRef, advancement, materiality } = development;
      const readingOrderIndex =
        input.readingOrderByDocumentRef.get(documentRef);
      const anchors = input.anchorsByDevelopmentId.get(id);
      if (
        !shouldCreateMarkerCandidate({
          advancement,
          materiality,
          isBackgroundMentionOnly: false,
        }) ||
        readingOrderIndex === undefined ||
        !anchors?.length ||
        anchors.some((a) => a.documentRef !== documentRef)
      ) {
        excludedMarkerCount++;
        continue;
      }
      // planner は ID の種類を数えるため、同じ箇所には最初の ID を使う。
      const [first, ...rest] = anchors.map(
        ({ id, canonicalRange: { start, end } }) => {
          const site = `${documentRef}:${start}:${end}`;
          const existing = anchorBySite.get(site);
          if (existing !== undefined) return existing;
          anchorBySite.set(site, id);
          return id;
        },
      );
      rows.push({
        documentRef,
        readingOrderIndex,
        advancement,
        developmentInferenceId: inferenceId,
        evidenceAnchorIds: [first, ...rest],
        scopeEntry,
        hasStableClosureEvidence,
      });
    }
    if (!inferenceIds.length) continue;
    const [first, ...rest] = inferenceIds;
    hypotheses.push({
      threadId: input.createThreadId(),
      core: {
        kind: "composite",
        components: [],
        unifyingConcern: candidate.centralConcern,
      },
      nameSuggestion: candidate.name,
      descriptionSuggestion: candidate.description,
      participantEntityIds: [],
      prominence: cluster.prominence ?? "unknown",
      coverage: cluster.coverage ?? "unknown",
      developmentInferenceIds: [first, ...rest],
      markerCandidates: buildMarkers(rows),
      lifecycle: hasStableClosureEvidence ? "resolved" : "open",
      existingResolution: { status: "none" },
      scopeEntry,
    });
  }
  return {
    hypotheses,
    skippedHypothesisCount: input.clusters.length - hypotheses.length,
    droppedDevelopmentCount,
    excludedMarkerCount,
  };
}
