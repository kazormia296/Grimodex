import type {
  ForeshadowThreadHypothesisPayload,
  ForeshadowThreadId,
} from "@/features/narrative-extraction/ir/inferences/foreshadowThreadHypothesis";
import type { InferenceId } from "@/features/narrative-extraction/temporal/nodes";
import { distinctDocumentRefs } from "./existingForeshadowMatcher";
import { meetsNewForeshadowMinimum } from "./foreshadowSignals";
import type {
  ForeshadowPairedCandidate,
  ForeshadowPairingResult,
} from "./signalIndex";

export interface ForeshadowReviewHypothesis {
  readonly source: ForeshadowPairedCandidate;
  readonly hypothesis: ForeshadowThreadHypothesisPayload;
  readonly meetsExistingMinimum: boolean;
}

export interface ForeshadowHypothesisResult {
  readonly outcome: "no-candidates" | "all-dropped" | "accepted";
  readonly items: readonly ForeshadowReviewHypothesis[];
  readonly dropped: readonly { acceptedIndex: number; reason: "no-signals" }[];
}

export function buildForeshadowReviewHypotheses({
  paired,
  createThreadId,
  createInferenceId,
  coverage,
}: {
  readonly paired: ForeshadowPairingResult;
  readonly createThreadId: () => ForeshadowThreadId;
  readonly createInferenceId: () => InferenceId;
  readonly coverage: "complete" | "partial";
}): ForeshadowHypothesisResult {
  const items: ForeshadowReviewHypothesis[] = [];
  const dropped: ForeshadowHypothesisResult["dropped"][number][] = [];

  for (const source of paired.candidates) {
    const { acceptedIndex, candidate, setupSignals, payoffSignals, pairs } =
      source;
    if (!setupSignals.length && !payoffSignals.length) {
      dropped.push({ acceptedIndex, reason: "no-signals" });
      continue;
    }

    const hypothesis: ForeshadowThreadHypothesisPayload = {
      threadId: createThreadId(),
      // core の種類は内部用。表示・保存には使わず、応答の分類は source に残す。
      core: {
        kind: "setup-payoff-thread",
        bridgeKind: "other",
        setupSignalKind: "other",
        payoffSignalKind: "other",
        unifyingConcern: candidate.centralConcern,
      },
      titleSuggestion: candidate.title,
      intentSuggestion: candidate.intent,
      loadBearingSuggestion: null,
      participantEntityIds: [],
      setupSignalIds: setupSignals.map(({ payload }) => payload.signalId),
      payoffSignalIds: payoffSignals.map(({ payload }) => payload.signalId),
      edgeInferenceIds: pairs.map(() => createInferenceId()),
      setupMarkerCandidates: setupSignals.map(({ payload }) => ({
        documentRef: payload.documentRef,
        setupSignalId: payload.signalId,
        readingOrderIndex: payload.readingOrderIndex,
        noteSuggestion: null,
        evidenceAnchorIds: payload.evidenceAnchorIds,
      })),
      payoffMarkerCandidates: payoffSignals.map(({ payload }) => ({
        documentRef: payload.documentRef,
        payoffSignalId: payload.signalId,
        readingOrderIndex: payload.readingOrderIndex,
        noteSuggestion: null,
        evidenceAnchorIds: payload.evidenceAnchorIds,
      })),
      lifecycle: setupSignals.length ? "seeded" : "orphan-payoff",
      coverage,
      existingResolution: { status: "none" },
    };
    items.push({
      source,
      hypothesis,
      meetsExistingMinimum: meetsNewForeshadowMinimum({
        setupSignalCount: setupSignals.length,
        payoffSignalCount: payoffSignals.length,
        distinctSceneCount: distinctDocumentRefs(hypothesis).length,
        edgeCount: pairs.length,
        hasCoreConcern: Boolean(candidate.centralConcern.trim()),
      }),
    });
  }

  return {
    outcome:
      paired.outcome === "accepted" && !items.length
        ? "all-dropped"
        : paired.outcome,
    items,
    dropped,
  };
}
