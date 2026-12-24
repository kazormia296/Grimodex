import type { NarrativeGoalInference } from "@/features/narrative-extraction/ir/inferences/narrativeGoal";
import type { NarrativeOpenQuestionInference } from "@/features/narrative-extraction/ir/inferences/narrativeOpenQuestion";
import type { EventHypothesis } from "@/features/narrative-extraction/ir/inferences/eventHypothesis";
import type { ForeshadowSetupSignalInference } from "@/features/narrative-extraction/ir/inferences/foreshadowSetupSignal";
import type { ForeshadowPayoffSignalInference } from "@/features/narrative-extraction/ir/inferences/foreshadowPayoffSignal";
import type { DocumentRef } from "@/features/narrative-extraction/temporal/nodes";
import { evaluateForeshadowInvariant } from "./foreshadowInvariant";
import type {
  ForeshadowSignalAdapterResult,
  ForeshadowSignalCandidate,
} from "./foreshadowSignalAdapter";
import {
  isMaterialPayoffSignal,
  isMaterialSetupSignal,
} from "./foreshadowSignals";

export interface ForeshadowSignalIndexEntry {
  readonly signalId: string;
  readonly documentRef: DocumentRef;
  readonly clusterKey: string;
  readonly readingOrderIndex: number;
  readonly kind: "setup" | "payoff";
}

export interface ForeshadowSignalIndex {
  readonly setupEntries: readonly ForeshadowSignalIndexEntry[];
  readonly payoffEntries: readonly ForeshadowSignalIndexEntry[];
  readonly byClusterKey: ReadonlyMap<
    string,
    readonly ForeshadowSignalIndexEntry[]
  >;
}

export interface BuildForeshadowSignalIndexInput {
  readonly goals?: readonly NarrativeGoalInference[];
  readonly questions?: readonly NarrativeOpenQuestionInference[];
  readonly events?: readonly EventHypothesis[];
  readonly setupSignals?: readonly ForeshadowSetupSignalInference[];
  readonly payoffSignals?: readonly ForeshadowPayoffSignalInference[];
  /**
   * Resolves cluster identity for a setup/payoff signal. Returning null drops
   * the signal (unresolved cluster / failed gate upstream).
   */
  readonly resolveClusterKey?: (input: {
    readonly signalId: string;
    readonly kind: "setup" | "payoff";
    readonly documentRef: DocumentRef;
  }) => string | null;
}

function stubClusterFromDocument(documentRef: DocumentRef): string {
  return `doc-cluster:${documentRef}`;
}

/**
 * Build deterministic indexes from goal/question/event stubs plus explicit
 * setup/payoff signal inferences. Materiality gates live in foreshadowSignals.
 */
export function buildForeshadowSignalIndex(
  input: BuildForeshadowSignalIndexInput,
): ForeshadowSignalIndex {
  const resolveClusterKey =
    input.resolveClusterKey ??
    ((row) => stubClusterFromDocument(row.documentRef));

  const entries: ForeshadowSignalIndexEntry[] = [];
  const groups = new Map<string, ForeshadowSignalIndexEntry[]>();

  const pushEntry = (entry: ForeshadowSignalIndexEntry) => {
    entries.push(entry);
    const bucket = groups.get(entry.clusterKey);
    if (bucket) bucket.push(entry);
    else groups.set(entry.clusterKey, [entry]);
  };

  for (const signal of input.setupSignals ?? []) {
    if (signal.kind !== "foreshadow.setup-signal") continue;
    const payload = signal.payload;
    if (
      !isMaterialSetupSignal({
        materiality: payload.materiality,
        signalKind: payload.signalKind,
      })
    ) {
      continue;
    }
    const clusterKey = resolveClusterKey({
      signalId: payload.signalId,
      kind: "setup",
      documentRef: payload.documentRef,
    });
    if (!clusterKey) continue;
    pushEntry({
      signalId: payload.signalId,
      documentRef: payload.documentRef,
      clusterKey,
      readingOrderIndex: payload.readingOrderIndex,
      kind: "setup",
    });
  }

  for (const signal of input.payoffSignals ?? []) {
    if (signal.kind !== "foreshadow.payoff-signal") continue;
    const payload = signal.payload;
    if (
      !isMaterialPayoffSignal({
        materiality: payload.materiality,
      })
    ) {
      continue;
    }
    const clusterKey = resolveClusterKey({
      signalId: payload.signalId,
      kind: "payoff",
      documentRef: payload.documentRef,
    });
    if (!clusterKey) continue;
    pushEntry({
      signalId: payload.signalId,
      documentRef: payload.documentRef,
      clusterKey,
      readingOrderIndex: payload.readingOrderIndex,
      kind: "payoff",
    });
  }

  // Stub hooks: goals/questions/events contribute cluster keys only (no IR mutation).
  void input.goals;
  void input.questions;
  void input.events;

  return {
    setupEntries: entries.filter((e) => e.kind === "setup"),
    payoffEntries: entries.filter((e) => e.kind === "payoff"),
    byClusterKey: groups,
  };
}

export interface ForeshadowReviewPair {
  readonly setupSignalId: string;
  readonly payoffSignalId: string;
  readonly reversedSceneOrder: boolean;
}

export interface ForeshadowPairedCandidate extends ForeshadowSignalCandidate {
  readonly pairs: readonly ForeshadowReviewPair[];
  readonly removedSameScenePairCount: number;
}

export interface ForeshadowPairingResult {
  readonly outcome: "no-candidates" | "all-dropped" | "accepted";
  readonly candidates: readonly ForeshadowPairedCandidate[];
  readonly removedSameScenePairCountTotal: number;
  readonly dropped: readonly {
    acceptedIndex: number;
    reason: "unknown-document" | "cross-project" | "same-scene-only";
  }[];
}

export function pairForeshadowReviewSignals({
  signals,
  projectIdByDocumentRef,
}: {
  readonly signals: ForeshadowSignalAdapterResult;
  readonly projectIdByDocumentRef: ReadonlyMap<DocumentRef, string>;
}): ForeshadowPairingResult {
  const candidates: ForeshadowPairedCandidate[] = [];
  const dropped: ForeshadowPairingResult["dropped"][number][] = [];
  let removedSameScenePairCountTotal = 0;

  for (const entry of signals.candidates) {
    const { acceptedIndex, setupSignals, payoffSignals } = entry;
    const refs = [...setupSignals, ...payoffSignals].map(
      ({ payload }) => payload.documentRef,
    );
    if (refs.some((ref) => !projectIdByDocumentRef.has(ref))) {
      dropped.push({ acceptedIndex, reason: "unknown-document" });
      continue;
    }

    const pairs: ForeshadowReviewPair[] = [];
    let removedSameScenePairCount = 0;
    let crossProject = false;
    for (const { setupIndex, payoffIndex } of entry.candidate.links) {
      const setup = setupSignals[setupIndex].payload;
      const payoff = payoffSignals[payoffIndex].payload;
      const decision = evaluateForeshadowInvariant({
        setupProjectId: projectIdByDocumentRef.get(setup.documentRef),
        payoffProjectId: projectIdByDocumentRef.get(payoff.documentRef),
        setupSceneId: setup.documentRef,
        payoffSceneId: payoff.documentRef,
      });
      if (decision.kind === "blocked") {
        // 別作品の組があっても、後続の同じ場面の組を合計に含める。
        if (decision.reason === "same-scene-setup-payoff") {
          removedSameScenePairCount++;
        } else {
          crossProject = true;
        }
        continue;
      }
      pairs.push({
        setupSignalId: setup.signalId,
        payoffSignalId: payoff.signalId,
        reversedSceneOrder: payoff.readingOrderIndex < setup.readingOrderIndex,
      });
    }

    removedSameScenePairCountTotal += removedSameScenePairCount;
    if (crossProject) {
      dropped.push({ acceptedIndex, reason: "cross-project" });
    } else if (payoffSignals.length && refs.every((ref) => ref === refs[0])) {
      dropped.push({ acceptedIndex, reason: "same-scene-only" });
    } else {
      candidates.push({ ...entry, pairs, removedSameScenePairCount });
    }
  }

  return {
    outcome:
      signals.outcome === "accepted" && !candidates.length
        ? "all-dropped"
        : signals.outcome,
    candidates,
    removedSameScenePairCountTotal,
    dropped,
  };
}
