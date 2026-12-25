import type { ResolvedEvidenceAnchor } from "@/features/narrative-extraction/evidence/types";
import type { ForeshadowPayoffSignalInference } from "@/features/narrative-extraction/ir/inferences/foreshadowPayoffSignal";
import type { ForeshadowSetupSignalInference } from "@/features/narrative-extraction/ir/inferences/foreshadowSetupSignal";
import type {
  DocumentRef,
  InferenceId,
} from "@/features/narrative-extraction/temporal/nodes";
import type {
  ForeshadowReviewCandidate,
  ForeshadowReviewParseResult,
  ForeshadowReviewSetup,
} from "./foreshadowReviewInput";

type ResolvedSignals = readonly (readonly ResolvedEvidenceAnchor[] | null)[];

export interface ForeshadowSignalAdapterInput {
  readonly parse: Extract<ForeshadowReviewParseResult, { ok: true }>;
  readonly resolved: readonly {
    readonly setups: ResolvedSignals;
    readonly payoffs: ResolvedSignals;
  }[];
  readonly sceneDocumentRefs: ReadonlyMap<string, DocumentRef>;
  readonly readingOrder: ReadonlyMap<DocumentRef, number>;
  readonly createSignalId: () => string;
  readonly createInferenceId: () => InferenceId;
}

export type ForeshadowSignalDropReason =
  | "unresolved-citation"
  | "document-mismatch";

// F01 で分類できなかった欄は、既存の IR に固定値を補わずに残す。
type ReviewInference<
  T extends ForeshadowSetupSignalInference | ForeshadowPayoffSignalInference,
> = Omit<T, "payload"> & {
  readonly payload: Omit<T["payload"], "signalKind" | "materiality"> & {
    readonly signalKind: T["payload"]["signalKind"] | "unknown";
    readonly materiality: T["payload"]["materiality"] | "unknown";
  };
};

export interface ForeshadowSignalCandidate {
  readonly acceptedIndex: number;
  readonly candidate: ForeshadowReviewCandidate;
  readonly setupSignals: readonly ReviewInference<ForeshadowSetupSignalInference>[];
  readonly payoffSignals: readonly ReviewInference<ForeshadowPayoffSignalInference>[];
}

export interface ForeshadowSignalAdapterResult {
  readonly outcome: "no-candidates" | "all-dropped" | "accepted";
  readonly candidates: readonly ForeshadowSignalCandidate[];
  readonly parseDropped: ForeshadowSignalAdapterInput["parse"]["dropped"];
  readonly dropped: readonly {
    acceptedIndex: number;
    reason: ForeshadowSignalDropReason;
  }[];
}

type ReviewSignal<Kind extends string> = Omit<
  ForeshadowReviewSetup,
  "signalKind"
> & {
  readonly signalKind?: Kind;
};

function classification<T extends string>(value?: T): T | "unknown" {
  return value ?? "unknown";
}

export function adaptForeshadowSignals({
  parse,
  resolved,
  sceneDocumentRefs,
  readingOrder,
  createSignalId,
  createInferenceId,
}: ForeshadowSignalAdapterInput): ForeshadowSignalAdapterResult {
  const candidates: ForeshadowSignalCandidate[] = [];
  const dropped: ForeshadowSignalAdapterResult["dropped"][number][] = [];

  function prepare<Kind extends string>(
    signals: readonly ReviewSignal<Kind>[],
    resolutions?: ResolvedSignals,
  ) {
    const payloads = [];
    for (const [index, signal] of signals.entries()) {
      const anchors = resolutions?.[index];
      if (
        !anchors?.length ||
        anchors.length !== signal.citations.length ||
        anchors.some((a) => a.id === "ev:stub" || a.sourceRef === "ev:stub")
      ) {
        return null;
      }

      const [first, ...rest] = anchors;
      const { documentRef } = first;
      const readingOrderIndex = readingOrder.get(documentRef);
      if (
        sceneDocumentRefs.get(signal.sceneId) !== documentRef ||
        readingOrderIndex === undefined ||
        rest.some((a) => a.documentRef !== documentRef)
      ) {
        // 後続に未解決の引用があればそちらを優先し、文書違いは件数で検出する。
        continue;
      }

      const evidenceAnchorIds: [string, ...string[]] = [
        first.id,
        ...rest.map((a) => a.id),
      ];
      payloads.push({
        documentRef,
        readingOrderIndex,
        proposition: signal.explanation,
        signalKind: classification(signal.signalKind),
        materiality: classification(signal.materiality),
        relatedEntityIds: [],
        evidenceAnchorIds,
      });
    }
    return payloads;
  }

  function buildSignal<K extends string, P>(kind: K, payload: P) {
    return {
      kind,
      inferenceId: createInferenceId(),
      sourceIds: [],
      payload: { ...payload, signalId: createSignalId() },
    };
  }

  for (const [acceptedIndex, candidate] of parse.candidates.entries()) {
    // links の番号を保つため、両側を検証してから候補単位で ID を発行する。
    const anchors = resolved[acceptedIndex];
    const setups = prepare(candidate.setups, anchors?.setups);
    const payoffs = prepare(candidate.payoffs, anchors?.payoffs);
    if (!setups || !payoffs) {
      dropped.push({ acceptedIndex, reason: "unresolved-citation" });
      continue;
    }
    if (
      setups.length !== candidate.setups.length ||
      payoffs.length !== candidate.payoffs.length
    ) {
      dropped.push({ acceptedIndex, reason: "document-mismatch" });
      continue;
    }
    candidates.push({
      acceptedIndex,
      candidate,
      setupSignals: setups.map((payload) =>
        buildSignal("foreshadow.setup-signal", payload),
      ),
      payoffSignals: payoffs.map((payload) =>
        buildSignal("foreshadow.payoff-signal", payload),
      ),
    });
  }

  return {
    outcome:
      parse.outcome === "accepted" && !candidates.length
        ? "all-dropped"
        : parse.outcome,
    candidates,
    parseDropped: parse.dropped,
    dropped,
  };
}
