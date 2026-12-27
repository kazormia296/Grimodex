import type { ForeshadowThreadHypothesisPayload } from "@/features/narrative-extraction/ir/inferences/foreshadowThreadHypothesis";
import type { SetupPayoffBridgeKind } from "@/features/narrative-extraction/ir/inferences/setupPayoffSupportEdge";
import {
  BIND_FORESHADOW_THREAD_PROPOSAL_KIND,
  FORESHADOW_QUALITY_REPORT_PROPOSAL_KIND,
  LINK_FORESHADOW_CODEX_PROPOSAL_KIND,
  LINK_SETUP_PAYOFF_EDGE_PROPOSAL_KIND,
  PLACE_FORESHADOW_PAYOFF_PROPOSAL_KIND,
  PLACE_FORESHADOW_SETUP_PROPOSAL_KIND,
  type BindForeshadowThreadProposal,
  type ForeshadowQualityReportProposal,
  type LinkForeshadowCodexProposal,
  type LinkSetupPayoffEdgeProposal,
  type PlaceForeshadowPayoffProposal,
  type PlaceForeshadowSetupProposal,
  type PlaceForeshadowSetupProposalPayload,
} from "@/features/narrative-extraction/proposals/bindForeshadowThreadProposal";
import { meetsNewForeshadowMinimum } from "./foreshadowSignals";
import {
  deriveForeshadowLifecycle,
  deriveForeshadowQuality,
} from "./lifecycle";
import {
  distinctDocumentRefs,
  type ForeshadowMatchedHypothesis,
} from "./existingForeshadowMatcher";

export interface PlannedForeshadowProposal {
  readonly threadProposal: BindForeshadowThreadProposal;
  readonly setupProposals: readonly PlaceForeshadowSetupProposal[];
  readonly payoffProposals: readonly PlaceForeshadowPayoffProposal[];
  readonly edgeProposals: readonly LinkSetupPayoffEdgeProposal[];
  readonly codexLinkProposals: readonly LinkForeshadowCodexProposal[];
  readonly qualityReport: ForeshadowQualityReportProposal;
  readonly hypothesisId: ForeshadowThreadHypothesisPayload["threadId"];
  readonly blocked: boolean;
  readonly blockedReason?: string;
}

export interface PlanForeshadowProposalsInput {
  readonly hypotheses: readonly ForeshadowThreadHypothesisPayload[];
  readonly resolveExistingSetup?: (
    hypothesis: ForeshadowThreadHypothesisPayload,
    candidate: ForeshadowThreadHypothesisPayload["setupMarkerCandidates"][number],
  ) => PlaceForeshadowSetupProposalPayload["existing"];
  readonly createId?: () => string;
}

function buildSetupProposals(
  hypothesis: ForeshadowThreadHypothesisPayload,
  createId: () => string,
  resolveExistingSetup: PlanForeshadowProposalsInput["resolveExistingSetup"],
): PlaceForeshadowSetupProposal[] {
  return hypothesis.setupMarkerCandidates.map((candidate) => ({
    proposalId: createId(),
    kind: PLACE_FORESHADOW_SETUP_PROPOSAL_KIND,
    target: {
      kind: "foreshadow-setup" as const,
      logicalRef: `${hypothesis.threadId}::setup::${candidate.documentRef}`,
    },
    payload: {
      threadHypothesisId: hypothesis.threadId,
      documentRef: candidate.documentRef,
      setupSignalId: candidate.setupSignalId,
      strength: null,
      note: candidate.noteSuggestion,
      evidenceAnchorIds: candidate.evidenceAnchorIds,
      existing: resolveExistingSetup?.(hypothesis, candidate) ?? {
        status: "absent",
      },
    },
    dependencies: [],
  }));
}

function buildPayoffProposals(
  hypothesis: ForeshadowThreadHypothesisPayload,
  createId: () => string,
): PlaceForeshadowPayoffProposal[] {
  return hypothesis.payoffMarkerCandidates.map((candidate) => ({
    proposalId: createId(),
    kind: PLACE_FORESHADOW_PAYOFF_PROPOSAL_KIND,
    target: {
      kind: "foreshadow-payoff" as const,
      logicalRef: `${hypothesis.threadId}::payoff::${candidate.documentRef}`,
    },
    payload: {
      threadHypothesisId: hypothesis.threadId,
      documentRef: candidate.documentRef,
      payoffSignalId: candidate.payoffSignalId,
      note: candidate.noteSuggestion,
      evidenceAnchorIds: candidate.evidenceAnchorIds,
      existing: { status: "absent" },
    },
    dependencies: [],
  }));
}

function buildEdgeProposals(
  hypothesis: ForeshadowThreadHypothesisPayload,
  createId: () => string,
): LinkSetupPayoffEdgeProposal[] {
  if (hypothesis.edgeInferenceIds.length === 0) return [];
  const setupId = hypothesis.setupSignalIds[0];
  const payoffId = hypothesis.payoffSignalIds[0];
  if (!setupId || !payoffId) return [];
  return [
    {
      proposalId: createId(),
      kind: LINK_SETUP_PAYOFF_EDGE_PROPOSAL_KIND,
      target: {
        kind: "foreshadow-edge" as const,
        logicalRef: `${hypothesis.threadId}::edge`,
      },
      payload: {
        threadHypothesisId: hypothesis.threadId,
        edgeInferenceId: hypothesis.edgeInferenceIds[0]!,
        setupSignalId: setupId,
        payoffSignalId: payoffId,
        bridgeKind: hypothesis.core.bridgeKind,
        evidenceAnchorIds: hypothesis.setupMarkerCandidates[0]
          ?.evidenceAnchorIds ?? ["ev:stub"],
      },
      dependencies: [],
    },
  ];
}

function buildQualityReport(
  hypothesis: ForeshadowThreadHypothesisPayload,
  createId: () => string,
  anyWeak: boolean,
): ForeshadowQualityReportProposal {
  const setupCount = hypothesis.setupMarkerCandidates.length;
  const payoffConfirmed = hypothesis.lifecycle === "paid";
  const lifecycle = deriveForeshadowLifecycle({
    abandoned: hypothesis.lifecycle === "abandoned",
    setupCount,
    payoffConfirmed,
  });
  const quality = deriveForeshadowQuality({
    anyWeak,
    loadBearing: hypothesis.loadBearingSuggestion,
    lifecycle,
  });
  return {
    proposalId: createId(),
    kind: FORESHADOW_QUALITY_REPORT_PROPOSAL_KIND,
    target: {
      kind: "foreshadow-quality" as const,
      logicalRef: `${hypothesis.threadId}::quality`,
    },
    payload: {
      threadHypothesisId: hypothesis.threadId,
      lifecycle,
      qualityIssue: quality.qualityIssue,
      anyWeak,
      setupCount,
      payoffConfirmed,
      notes: quality.notes,
    },
    dependencies: [],
  };
}

/**
 * Gate ForeshadowThreadHypothesis rows into bind / place / link proposals.
 */
export function planForeshadowProposals(
  input: PlanForeshadowProposalsInput,
): readonly PlannedForeshadowProposal[] {
  const createId = input.createId ?? (() => crypto.randomUUID());
  const planned: PlannedForeshadowProposal[] = [];

  for (const hypothesis of input.hypotheses) {
    const existing = hypothesis.existingResolution;
    const setupProposals = buildSetupProposals(
      hypothesis,
      createId,
      input.resolveExistingSetup,
    );
    const payoffProposals = buildPayoffProposals(hypothesis, createId);
    const edgeProposals = buildEdgeProposals(hypothesis, createId);
    const qualityReport = buildQualityReport(hypothesis, createId, false);

    if (existing.status === "already-satisfied") {
      planned.push({
        hypothesisId: hypothesis.threadId,
        blocked: true,
        blockedReason: "既存伏線が setup/payoff を満たしています",
        threadProposal: {
          proposalId: createId(),
          kind: BIND_FORESHADOW_THREAD_PROPOSAL_KIND,
          target: {
            kind: "foreshadow-thread",
            logicalRef: hypothesis.threadId,
          },
          payload: {
            threadHypothesisId: hypothesis.threadId,
            binding: {
              kind: "already-satisfied",
              foreshadowRef: existing.ref,
            },
            title: hypothesis.titleSuggestion,
            intent: hypothesis.intentSuggestion.trim()
              ? { kind: "leave" }
              : { kind: "leave" },
            loadBearing: hypothesis.loadBearingSuggestion,
            core: hypothesis.core,
          },
          dependencies: [],
        },
        setupProposals: [],
        payoffProposals: [],
        edgeProposals: [],
        codexLinkProposals: [],
        qualityReport,
      });
      continue;
    }

    if (existing.status === "resolved") {
      planned.push({
        hypothesisId: hypothesis.threadId,
        blocked: false,
        threadProposal: {
          proposalId: createId(),
          kind: BIND_FORESHADOW_THREAD_PROPOSAL_KIND,
          target: {
            kind: "foreshadow-thread",
            logicalRef: hypothesis.threadId,
          },
          payload: {
            threadHypothesisId: hypothesis.threadId,
            binding: {
              kind: "bind-existing",
              foreshadowRef: existing.ref,
            },
            title: hypothesis.titleSuggestion,
            intent: hypothesis.intentSuggestion.trim()
              ? {
                  kind: "fill-if-empty",
                  value: hypothesis.intentSuggestion,
                }
              : { kind: "leave" },
            loadBearing: hypothesis.loadBearingSuggestion,
            core: hypothesis.core,
          },
          dependencies: [],
        },
        setupProposals,
        payoffProposals,
        edgeProposals,
        codexLinkProposals: hypothesis.participantEntityIds.map((entityId) => ({
          proposalId: createId(),
          kind: LINK_FORESHADOW_CODEX_PROPOSAL_KIND,
          target: {
            kind: "foreshadow-codex-link" as const,
            logicalRef: `${hypothesis.threadId}::codex::${entityId}`,
          },
          payload: {
            threadHypothesisId: hypothesis.threadId,
            entityRef: entityId,
            linkRole: "subject",
            existing: { status: "absent" },
          },
          dependencies: [],
        })),
        qualityReport,
      });
      continue;
    }

    if (existing.status === "ambiguous") {
      planned.push({
        hypothesisId: hypothesis.threadId,
        blocked: true,
        blockedReason: "既存伏線候補が複数あり、Binding が未解決です",
        threadProposal: {
          proposalId: createId(),
          kind: BIND_FORESHADOW_THREAD_PROPOSAL_KIND,
          target: {
            kind: "foreshadow-thread",
            logicalRef: hypothesis.threadId,
          },
          payload: {
            threadHypothesisId: hypothesis.threadId,
            binding: {
              kind: "unresolved",
              candidateForeshadowRefs: existing.candidates.map((c) => c.ref),
            },
            title: hypothesis.titleSuggestion,
            intent: hypothesis.intentSuggestion.trim()
              ? {
                  kind: "set-on-create",
                  value: hypothesis.intentSuggestion,
                }
              : { kind: "leave" },
            loadBearing: hypothesis.loadBearingSuggestion,
            core: hypothesis.core,
          },
          dependencies: [],
        },
        setupProposals: [],
        payoffProposals: [],
        edgeProposals: [],
        codexLinkProposals: [],
        qualityReport,
      });
      continue;
    }

    const eligible = meetsNewForeshadowMinimum({
      setupSignalCount: hypothesis.setupSignalIds.length,
      payoffSignalCount: hypothesis.payoffSignalIds.length,
      distinctSceneCount: distinctDocumentRefs(hypothesis).length,
      edgeCount: hypothesis.edgeInferenceIds.length,
      hasCoreConcern: Boolean(hypothesis.core.unifyingConcern.trim()),
    });
    if (!eligible) continue;

    planned.push({
      hypothesisId: hypothesis.threadId,
      blocked: false,
      threadProposal: {
        proposalId: createId(),
        kind: BIND_FORESHADOW_THREAD_PROPOSAL_KIND,
        target: {
          kind: "foreshadow-thread",
          logicalRef: hypothesis.threadId,
        },
        payload: {
          threadHypothesisId: hypothesis.threadId,
          binding: { kind: "create-new" },
          title: hypothesis.titleSuggestion,
          intent: {
            kind: "set-on-create",
            value: hypothesis.intentSuggestion,
          },
          loadBearing: hypothesis.loadBearingSuggestion,
          core: hypothesis.core,
        },
        dependencies: [],
      },
      setupProposals,
      payoffProposals,
      edgeProposals,
      codexLinkProposals: hypothesis.participantEntityIds.map((entityId) => ({
        proposalId: createId(),
        kind: LINK_FORESHADOW_CODEX_PROPOSAL_KIND,
        target: {
          kind: "foreshadow-codex-link" as const,
          logicalRef: `${hypothesis.threadId}::codex::${entityId}`,
        },
        payload: {
          threadHypothesisId: hypothesis.threadId,
          entityRef: entityId,
          linkRole: "subject",
          existing: { status: "absent" },
        },
        dependencies: [],
      })),
      qualityReport,
    });
  }

  return planned;
}

/**
 * 新しい経路の組。種類は返事の対応の値。対応に種類が無い時は null にし、
 * other に寄せない（null は作者が選ぶまで取り込まない）。
 */
export type ForeshadowReviewEdgeProposal = Omit<
  LinkSetupPayoffEdgeProposal,
  "payload"
> & {
  readonly payload: Omit<
    LinkSetupPayoffEdgeProposal["payload"],
    "bridgeKind"
  > & {
    readonly bridgeKind: SetupPayoffBridgeKind | null;
  };
};

export interface ForeshadowReviewProposal extends Omit<
  PlannedForeshadowProposal,
  "edgeProposals"
> {
  readonly edgeProposals: readonly ForeshadowReviewEdgeProposal[];
}

export interface ForeshadowReviewPlanned {
  readonly item: ForeshadowMatchedHypothesis;
  readonly proposal: ForeshadowReviewProposal;
}

export interface ForeshadowReviewPlanResult {
  readonly outcome: "no-candidates" | "all-dropped" | "accepted";
  readonly planned: readonly ForeshadowReviewPlanned[];
  readonly notEligible: readonly {
    acceptedIndex: number;
    reason:
      | "setup-only-not-eligible"
      | "not-meeting-new-foreshadow-minimum"
      | "placeholder-evidence"
      | "unknown-evidence";
  }[];
}

function meetsSetupOnlyForeshadowMinimum(
  hypothesis: ForeshadowThreadHypothesisPayload,
): boolean {
  return (
    hypothesis.setupSignalIds.length > 0 &&
    Boolean(hypothesis.core.unifyingConcern.trim())
  );
}

function reviewExclusion(
  { hypothesis, source }: ForeshadowMatchedHypothesis,
  knownAnchorIds: ReadonlySet<string>,
): ForeshadowReviewPlanResult["notEligible"][number]["reason"] | undefined {
  const markers = [
    ...hypothesis.setupMarkerCandidates,
    ...hypothesis.payoffMarkerCandidates,
  ];
  const anchors = markers.flatMap((marker) => marker.evidenceAnchorIds);
  if (anchors.includes("ev:stub")) return "placeholder-evidence";
  if (anchors.some((id) => !knownAnchorIds.has(id))) return "unknown-evidence";
  if (hypothesis.existingResolution.status !== "none") return;

  const payoffSignalCount = hypothesis.payoffSignalIds.length;
  const edgeCount = source.pairs.length;
  if (!payoffSignalCount && !edgeCount) {
    return meetsSetupOnlyForeshadowMinimum(hypothesis)
      ? undefined
      : "setup-only-not-eligible";
  }
  const eligible = meetsNewForeshadowMinimum({
    setupSignalCount: hypothesis.setupSignalIds.length,
    payoffSignalCount,
    distinctSceneCount: distinctDocumentRefs(hypothesis).length,
    edgeCount,
    hasCoreConcern: Boolean(hypothesis.core.unifyingConcern.trim()),
  });
  if (!eligible) return "not-meeting-new-foreshadow-minimum";
}

function reviewBinding(
  hypothesis: ForeshadowThreadHypothesisPayload,
): Pick<BindForeshadowThreadProposal["payload"], "binding" | "intent"> {
  const { existingResolution: existing, intentSuggestion: value } = hypothesis;
  const create = { kind: "set-on-create", value } as const;
  const leave = { kind: "leave" } as const;
  switch (existing.status) {
    case "none":
      return { binding: { kind: "create-new" }, intent: create };
    case "resolved":
      return {
        binding: { kind: "bind-existing", foreshadowRef: existing.ref },
        intent: value.trim() ? { kind: "fill-if-empty", value } : leave,
      };
    case "ambiguous":
      return {
        binding: {
          kind: "unresolved",
          candidateForeshadowRefs: existing.candidates.map((c) => c.ref),
        },
        intent: value.trim() ? create : leave,
      };
    case "already-satisfied":
      return {
        binding: { kind: "already-satisfied", foreshadowRef: existing.ref },
        intent: leave,
      };
  }
}

function withPosition<
  T extends PlaceForeshadowSetupProposal | PlaceForeshadowPayoffProposal,
>(proposal: T, index: number): T {
  const { target } = proposal;
  return {
    ...proposal,
    target: { ...target, logicalRef: `${target.logicalRef}::${index}` },
  };
}

// 組は返事の対応から外れたものを除いた残りなので、信号 ID で対応を引いて種類を取る。
// 対応に種類が無い時は null（other に寄せない）。
function reviewBridgeKind(
  source: ForeshadowMatchedHypothesis["source"],
  setupSignalId: string,
  payoffSignalId: string,
): SetupPayoffBridgeKind | null {
  const { candidate, setupSignals, payoffSignals } = source;
  const link = candidate.links.find(
    ({ setupIndex, payoffIndex }) =>
      setupSignals[setupIndex]?.payload.signalId === setupSignalId &&
      payoffSignals[payoffIndex]?.payload.signalId === payoffSignalId,
  );
  return link?.bridgeKind ?? null;
}

function buildReviewEdges(
  { hypothesis, source }: ForeshadowMatchedHypothesis,
  createId: () => string,
): ForeshadowReviewEdgeProposal[] | undefined {
  const edges: ForeshadowReviewEdgeProposal[] = [];
  const { threadId, setupMarkerCandidates, payoffMarkerCandidates } =
    hypothesis;
  const evidenceBySetup = new Map(
    setupMarkerCandidates.map((m) => [m.setupSignalId, m.evidenceAnchorIds]),
  );
  const payoffs = new Set(payoffMarkerCandidates.map((m) => m.payoffSignalId));
  // 推論 ID は組の順、仕込みの根拠は信号 ID で対応する。
  for (const [index, pair] of source.pairs.entries()) {
    const { setupSignalId, payoffSignalId } = pair;
    const evidenceAnchorIds = evidenceBySetup.get(setupSignalId);
    const edgeInferenceId = hypothesis.edgeInferenceIds[index];
    if (
      !evidenceAnchorIds ||
      !payoffs.has(payoffSignalId) ||
      !edgeInferenceId
    ) {
      return;
    }
    edges.push({
      proposalId: createId(),
      kind: LINK_SETUP_PAYOFF_EDGE_PROPOSAL_KIND,
      target: {
        kind: "foreshadow-edge",
        logicalRef: `${threadId}::edge::${index}`,
      },
      payload: {
        threadHypothesisId: threadId,
        edgeInferenceId,
        setupSignalId,
        payoffSignalId,
        bridgeKind: reviewBridgeKind(source, setupSignalId, payoffSignalId),
        evidenceAnchorIds,
      },
      dependencies: [],
    });
  }
  return edges;
}

export function planForeshadowReviewProposals(input: {
  readonly items: readonly ForeshadowMatchedHypothesis[];
  readonly upstreamOutcome: "no-candidates" | "all-dropped" | "accepted";
  readonly knownAnchorIds: ReadonlySet<string>;
  readonly resolveExistingSetup?: PlanForeshadowProposalsInput["resolveExistingSetup"];
  readonly createId: () => string;
}): ForeshadowReviewPlanResult {
  const { createId, resolveExistingSetup, upstreamOutcome } = input;
  const planned: ForeshadowReviewPlanned[] = [];
  const notEligible: ForeshadowReviewPlanResult["notEligible"][number][] = [];

  for (const item of input.items) {
    const {
      hypothesis,
      source: { pairs, acceptedIndex },
    } = item;
    const reason = reviewExclusion(item, input.knownAnchorIds);
    if (reason) {
      notEligible.push({ acceptedIndex, reason });
      continue;
    }

    const { threadId, existingResolution: existing } = hypothesis;
    const satisfied = existing.status === "already-satisfied";
    const blockedReason = satisfied
      ? "already-satisfied"
      : existing.status === "ambiguous"
        ? "binding-unresolved"
        : pairs.length > 1
          ? "multiple-links"
          : undefined;
    const edgeProposals = satisfied ? [] : buildReviewEdges(item, createId);
    if (!edgeProposals) {
      notEligible.push({ acceptedIndex, reason: "unknown-evidence" });
      continue;
    }

    planned.push({
      item,
      proposal: {
        hypothesisId: threadId,
        blocked: Boolean(blockedReason),
        ...(blockedReason && { blockedReason }),
        threadProposal: {
          proposalId: createId(),
          kind: BIND_FORESHADOW_THREAD_PROPOSAL_KIND,
          target: { kind: "foreshadow-thread", logicalRef: threadId },
          payload: {
            threadHypothesisId: threadId,
            ...reviewBinding(hypothesis),
            title: hypothesis.titleSuggestion,
            loadBearing: hypothesis.loadBearingSuggestion,
            core: hypothesis.core,
          },
          dependencies: [],
        },
        setupProposals: satisfied
          ? []
          : buildSetupProposals(hypothesis, createId, resolveExistingSetup).map(
              withPosition,
            ),
        payoffProposals: satisfied
          ? []
          : buildPayoffProposals(hypothesis, createId).map(withPosition),
        edgeProposals,
        codexLinkProposals: [],
        qualityReport: buildQualityReport(hypothesis, createId, false),
      },
    });
  }

  return {
    outcome:
      upstreamOutcome === "accepted" && !planned.length
        ? "all-dropped"
        : upstreamOutcome,
    planned,
    notEligible,
  };
}
