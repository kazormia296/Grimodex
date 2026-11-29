// 解析し直した時に、前の解析で作者がした判断を新しい提案へ写す。
// 何を写すかは extraction/carryover.ts（計画）が決め、ここは読み取りと書き込みだけを持つ。
// 写した決定は自動の名義で残し（decisionJson.source）、直しは版を 1 つ足す。承認は写さない。

import {
  narrativeExtractionCodexCarryoverSource,
  type CodexCarryoverSource,
  type NarrativeExtractionWorkspaceBinding,
} from "@/application/narrative-extraction/nativeApi";
import {
  appendDecision,
  appendRevision,
  reviseAndDecide,
} from "@/application/narrative-extraction/proposalRepository";
import {
  runAuthoritativeMutation,
  type MutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import type {
  BindCodexEntityPayload,
  BindCodexEntityProposal,
} from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import type {
  CodexEntityReviewProposal,
  CodexStructureCarryoverNotice,
  CodexStructureCatalogSnapshot,
  CodexStructureExtractionReviewProjection,
} from "./codexStructureExtractionStore";
import { planCodexCarryover } from "./extraction/carryover";
import { buildCodexReviewRevisionEnvelope } from "./extraction/reviewRevisionEnvelope";

/** 写しの版と決定の由来。Native の読み取りがこの名前の版を写しとして数える。 */
export const CODEX_CARRYOVER_CREATED_BY = "codex-structure-carryover";

export interface CodexCarryoverOutcome {
  readonly proposals: CodexEntityReviewProposal[];
  readonly carriedProposalIds: ReadonlySet<string>;
  /** 結び先が変わった提案がある（呼び手は関係を引き直す）。 */
  readonly bindingChanged: boolean;
  readonly notice: CodexStructureCarryoverNotice | undefined;
}

function withPayload(
  proposal: BindCodexEntityProposal,
  payload: BindCodexEntityPayload,
): BindCodexEntityProposal {
  const binding = payload.binding;
  return {
    ...proposal,
    payload,
    target:
      binding.kind === "bind-existing"
        ? { kind: "existing", entityRef: binding.entityRef }
        : binding.kind === "create-new"
          ? { kind: "new", logicalRef: payload.narrativeEntityId }
          : proposal.target,
  };
}

function bindingIdentity(payload: BindCodexEntityPayload): string {
  const binding = payload.binding;
  return binding.kind === "bind-existing"
    ? `${binding.kind}:${binding.entityRef}`
    : binding.kind;
}

export async function carryOverCodexJudgments(args: {
  readonly projectId: string;
  readonly folderId: string;
  readonly runId: string;
  readonly workspaceBinding: NarrativeExtractionWorkspaceBinding;
  readonly authority: MutationAuthority;
  readonly proposals: readonly CodexEntityReviewProposal[];
  /** 訂正の規則が当たった提案には何も写さない。 */
  readonly ruleProposalIds: ReadonlySet<string>;
  readonly catalog: CodexStructureCatalogSnapshot;
  /** 写した後の中身で、適用可否と安全の印を決め直す。 */
  readonly refresh: (
    review: CodexEntityReviewProposal,
  ) => CodexEntityReviewProposal;
  /** 「別名として足す」を写してよいか（今の Codex で確かめる）。 */
  readonly canAddSurfaceAlias: (
    review: CodexEntityReviewProposal,
    proposals: readonly CodexEntityReviewProposal[],
  ) => Promise<boolean>;
}): Promise<CodexCarryoverOutcome> {
  const proposals = [...args.proposals];
  const carriedProposalIds = new Set<string>();
  let bindingChanged = false;

  let source: CodexCarryoverSource;
  let plan: ReturnType<typeof planCodexCarryover>;
  try {
    source = await narrativeExtractionCodexCarryoverSource(
      { projectId: args.projectId, folderId: args.folderId },
      args.workspaceBinding,
    );
    plan = planCodexCarryover({
      judgments: source.judgments,
      proposals: proposals.map((review) => ({
        proposalId: review.proposalId,
        proposal: review.proposal,
      })),
      ruleProposalIds: args.ruleProposalIds,
      catalog: args.catalog,
      // 解析中の run はまだ直近に数えないので、これは直前の解析。
      countRunId: source.latestRunId,
    });
  } catch {
    // 引き継ぎの失敗で解析を失わない。何も写していないことは画面に出す。
    return {
      proposals,
      carriedProposalIds,
      bindingChanged,
      notice: {
        applied: 0,
        skipped: 0,
        failed: 0,
        truncated: false,
        unavailable: true,
      },
    };
  }

  let applied = 0;
  // 保存の失敗や別名の安全確認で写せなかった分は、直前の解析に限らず数える。
  let failed = 0;
  for (const action of plan.actions) {
    const index = proposals.findIndex(
      (review) => review.proposalId === action.proposalId,
    );
    const review = proposals[index];
    const revisionId = review?.revisionId;
    if (!review || !revisionId) {
      failed += 1;
      continue;
    }
    try {
      const { nextPayload, decision } = action;
      const next = nextPayload
        ? { ...review, proposal: withPayload(review.proposal, nextPayload) }
        : review;
      if (
        action.addsSurfaceAlias &&
        !(await args.canAddSurfaceAlias(next, proposals))
      ) {
        failed += 1;
        continue;
      }
      const decisionJson = {
        source: "carryover",
        fromRunId: action.judgment.source.runId,
        fromProposalId: action.judgment.source.proposalId,
      };
      const base = {
        runId: args.runId,
        projectId: args.projectId,
        proposalId: action.proposalId,
        createdBy: CODEX_CARRYOVER_CREATED_BY,
      };
      const outcome = await runAuthoritativeMutation(
        args.authority,
        async () => {
          if (!nextPayload) {
            if (decision) {
              await appendDecision({
                ...base,
                revisionId,
                decision,
                decisionJson,
              });
            }
            return revisionId;
          }
          const revision = {
            ...base,
            expectedCurrentRevisionId: revisionId,
            payloadJson: buildCodexReviewRevisionEnvelope({
              reviewPayload: nextPayload,
            }) as unknown as Readonly<Record<string, unknown>>,
            inheritReconciliationEnvelope: review.reconciliationEnvelopeDigest
              ? {
                  parentRevisionId: revisionId,
                  expectedEnvelopeDigest: review.reconciliationEnvelopeDigest,
                }
              : undefined,
          };
          const written = decision
            ? await reviseAndDecide({ ...revision, decision, decisionJson })
            : await appendRevision(revision);
          return written.revisionId;
        },
      );
      if (outcome.status !== "current") {
        failed += 1;
        continue;
      }
      if (
        nextPayload &&
        bindingIdentity(nextPayload) !==
          bindingIdentity(review.proposal.payload)
      ) {
        bindingChanged = true;
      }
      const written: CodexEntityReviewProposal = {
        ...next,
        revisionId: outcome.value,
        displayTitle: next.proposal.payload.canonicalName,
        status: decision ?? "unreviewed",
        carriedOver: true,
      };
      proposals[index] = nextPayload ? args.refresh(written) : written;
      carriedProposalIds.add(action.proposalId);
      applied += 1;
    } catch {
      failed += 1;
    }
  }

  return {
    proposals,
    carriedProposalIds,
    bindingChanged,
    notice:
      applied > 0 || plan.skipped > 0 || failed > 0 || source.truncated
        ? {
            applied,
            skipped: plan.skipped,
            failed,
            truncated: source.truncated,
          }
        : undefined,
  };
}

/** 開き直した解析に、写しの印を付け直す。 */
export function markCarriedOverProposals(
  review: CodexStructureExtractionReviewProjection,
  source: CodexCarryoverSource,
): CodexStructureExtractionReviewProjection {
  const carried = new Set(
    source.judgments
      .filter(
        (judgment) =>
          judgment.source.runId === review.runId && judgment.source.carried,
      )
      .map((judgment) => judgment.source.proposalId),
  );
  if (carried.size === 0) return review;
  return {
    ...review,
    proposals: review.proposals.map((proposal) =>
      carried.has(proposal.proposalId)
        ? { ...proposal, carriedOver: true }
        : proposal,
    ),
  };
}
