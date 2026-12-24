import type { ResolvedEvidenceAnchor } from "@/features/narrative-extraction/evidence/types";
import {
  isMaterialDevelopment,
  type ThreadDevelopmentInference,
} from "@/features/narrative-extraction/ir/inferences/threadDevelopment";
import type {
  DocumentRef,
  InferenceId,
} from "@/features/narrative-extraction/temporal/nodes";
import type {
  PlotReviewCandidate,
  PlotReviewDropReason,
} from "./plotReviewInput";

export interface PlotDevelopmentAdapterInput {
  readonly parse: {
    readonly outcome: "no-candidates" | "all-dropped" | "accepted";
    readonly candidates: readonly PlotReviewCandidate[];
    readonly dropped: readonly {
      index: number;
      reason: PlotReviewDropReason;
    }[];
  };
  readonly resolved: readonly (readonly (
    | readonly ResolvedEvidenceAnchor[]
    | null
  )[])[];
  readonly sceneDocumentRefs: ReadonlyMap<string, DocumentRef>;
  readonly createInferenceId: () => InferenceId;
}

export type PlotDevelopmentDropReason =
  | PlotReviewDropReason
  | "no-material-development"
  | "unresolved-citation"
  | "document-mismatch";

export interface PlotDevelopmentAdapterResult {
  readonly outcome: "no-candidates" | "all-dropped" | "accepted";
  readonly candidates: readonly {
    readonly acceptedIndex: number;
    readonly candidate: PlotReviewCandidate;
    readonly developments: readonly {
      readonly inference: ThreadDevelopmentInference;
      readonly anchors: readonly ResolvedEvidenceAnchor[];
    }[];
  }[];
  readonly nonMaterialCount: number;
  readonly parseDropped: PlotDevelopmentAdapterInput["parse"]["dropped"];
  readonly dropped: readonly {
    acceptedIndex: number;
    reason: PlotDevelopmentDropReason;
  }[];
}

type AcceptedCandidate = PlotDevelopmentAdapterResult["candidates"][number];

export function adaptPlotDevelopments({
  parse,
  resolved,
  sceneDocumentRefs,
  createInferenceId,
}: PlotDevelopmentAdapterInput): PlotDevelopmentAdapterResult {
  const candidates: AcceptedCandidate[] = [];
  const dropped: PlotDevelopmentAdapterResult["dropped"][number][] = [];
  let nonMaterialCount = 0;

  for (const [acceptedIndex, candidate] of parse.candidates.entries()) {
    const pairs = candidate.developments.map((development, index) => ({
      development,
      anchors: resolved[acceptedIndex]?.[index] ?? [],
    }));
    if (
      pairs.some(
        ({ development, anchors }) =>
          !anchors.length || anchors.length !== development.citations.length,
      )
    ) {
      dropped.push({ acceptedIndex, reason: "unresolved-citation" });
      continue;
    }
    if (
      pairs.some(({ development, anchors }) => {
        const expected = sceneDocumentRefs.get(development.sceneId);
        return (
          expected === undefined ||
          anchors.some((a) => a.documentRef !== expected)
        );
      })
    ) {
      dropped.push({ acceptedIndex, reason: "document-mismatch" });
      continue;
    }

    const developments: AcceptedCandidate["developments"][number][] = [];
    for (const { development, anchors } of pairs) {
      const { advancement, materiality, centrality, explanation } = development;
      const payload = {
        documentRef: anchors[0].documentRef,
        sourceEventInferenceIds: [],
        sourceStateInferenceIds: [],
        sourceGoalInferenceIds: [],
        sourceConflictInferenceIds: [],
        sourceQuestionInferenceIds: [],
        advancement,
        materiality,
        centrality,
        explanation,
      };
      // 材料判定には完全な payload が必要だが、採用する展開だけに ID を発行する。
      if (!isMaterialDevelopment({ ...payload, developmentId: "" })) {
        nonMaterialCount++;
        continue;
      }
      const inferenceId = createInferenceId();
      developments.push({
        inference: {
          inferenceId,
          kind: "plot.thread-development",
          payload: { ...payload, developmentId: inferenceId },
        },
        anchors,
      });
    }
    if (developments.length) {
      candidates.push({ acceptedIndex, candidate, developments });
    } else {
      dropped.push({ acceptedIndex, reason: "no-material-development" });
    }
  }

  const outcome =
    parse.outcome === "accepted" && !candidates.length
      ? "all-dropped"
      : parse.outcome;
  return {
    outcome,
    candidates,
    nonMaterialCount,
    parseDropped: parse.dropped,
    dropped,
  };
}
