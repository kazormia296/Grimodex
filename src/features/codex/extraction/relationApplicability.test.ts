import { describe, expect, it } from "vitest";
import { bindExistingCodexEntityProposal } from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import { createCodexRelationProposalFromHypothesis } from "@/features/narrative-extraction/proposals/createCodexRelationProposal";
import {
  buildCodexEntityProposalSafetyFlags,
  type CodexEntityReviewProposal,
  type CodexRelationReviewProposal,
} from "../codexStructureExtractionStore";
import { BLOCKED_REASON_RELATION_SELF } from "./blockedReasons";
import { evaluateCodexRelationApplicability } from "./relationApplicability";

function entity(
  proposalId: string,
  narrativeEntityId: string,
  entityRef: string,
): CodexEntityReviewProposal {
  const proposal = bindExistingCodexEntityProposal(
    {
      narrativeEntityId,
      canonicalName: narrativeEntityId,
      aliases: [],
      coarseClass: "person",
      typeResolution: { status: "resolved", typeRef: "T0001" },
      binding: {
        kind: "bind-existing",
        entityRef,
        enrichment: { aliasesToAdd: [], summary: { kind: "leave" } },
      },
    },
    { proposalId },
  );
  return {
    proposalId,
    revisionId: `rev-${proposalId}`,
    proposalKey: proposalId,
    status: "approved",
    applicability: "applicable",
    displayTitle: narrativeEntityId,
    proposal,
    evidence: [],
    safety: buildCodexEntityProposalSafetyFlags({
      bindingKind: "bind-existing",
      typeStatus: "resolved",
      evidenceMethods: [],
      hasExistingCandidates: true,
      hasProperNameMention: true,
      aliasesAllExplicit: true,
    }),
    compiledOperation: {
      kind: "codex.entity.bind-existing",
      payload: { entryId: `entry-${entityRef}` },
    },
  };
}

function relation(status: CodexRelationReviewProposal["status"] = "approved") {
  const proposal = createCodexRelationProposalFromHypothesis({
    hypothesis: {
      hypothesisId: "hyp-rel",
      observationRefs: [],
      subjectResolved: true,
      objectResolved: true,
      payload: {
        subjectEntityId: "ne-left",
        objectEntityId: "ne-right",
        predicate: "knows",
        family: "social",
        validity: "current",
        directionality: "directed",
        forwardLabelSuggestion: "知人",
        inverseLabelSuggestion: "知られる",
      },
      epistemic: {
        polarity: "affirmed",
        commitment: "story-fact",
        support: "direct",
        narrativeFrame: "primary",
      },
    },
    gate: { kind: "proposal", validity: "current" },
    logicalRef: "rel",
    relation: {
      relationType: "knows",
      directionality: "directed",
      forwardLabel: "知人",
      inverseLabel: "知られる",
    },
    dependencyProposalIds: ["left", "right"],
    createId: () => "rel",
  })!;
  return {
    proposalId: "rel",
    revisionId: "rev-rel",
    proposalKey: "rel",
    status,
    applicability: "applicable",
    displayTitle: "知人",
    proposal,
    evidence: [],
    subjectLabel: "Left",
    objectLabel: "Right",
    compiledOperation: { kind: "codex.relation.create", payload: {} },
  } satisfies CodexRelationReviewProposal;
}

const catalog = {
  entities: [
    { ref: "K-left", sourceKey: "entry-same", name: "Left", typeRef: "T0001" },
    {
      ref: "K-right",
      sourceKey: "entry-same",
      name: "Right",
      typeRef: "T0001",
    },
    {
      ref: "K-other",
      sourceKey: "entry-other",
      name: "Other",
      typeRef: "T0001",
    },
  ],
  types: [],
};

function evaluate(
  entities: readonly CodexEntityReviewProposal[],
  row = relation(),
) {
  return evaluateCodexRelationApplicability({
    relation: row,
    entities,
    projectId: "project",
    existingRelations: [],
    catalog,
  });
}

describe("evaluateCodexRelationApplicability self-relations", () => {
  it("blocks distinct approved entity proposals bound to the same Codex item", () => {
    const result = evaluate([
      entity("left", "ne-left", "K-left"),
      entity("right", "ne-right", "K-right"),
    ]);
    expect(result).toMatchObject({
      applicability: "blocked",
      existingRelationRef: undefined,
      blockedReason: BLOCKED_REASON_RELATION_SELF,
      status: "unreviewed",
      compiledOperation: null,
    });
  });

  it("prefers self-relation over endpoint approval waiting", () => {
    const result = evaluate([
      { ...entity("left", "ne-left", "K-left"), status: "unreviewed" },
      { ...entity("right", "ne-right", "K-right"), status: "unreviewed" },
    ]);
    expect(result.blockedReason).toBe(BLOCKED_REASON_RELATION_SELF);
  });

  it("keeps different Codex items applicable", () => {
    const result = evaluate([
      entity("left", "ne-left", "K-left"),
      entity("right", "ne-right", "K-other"),
    ]);
    expect(result.applicability).toBe("applicable");
  });

  it("keeps endpoint approval waiting for different Codex items", () => {
    const result = evaluate([
      { ...entity("left", "ne-left", "K-left"), status: "unreviewed" },
      { ...entity("right", "ne-right", "K-other"), status: "unreviewed" },
    ]);
    expect(result.blockedReason).toBe(
      "先に両端の Entity proposal を承認してください",
    );
  });

  it("does not infer self-relation through dependency fallback", () => {
    const result = evaluate([entity("left", "unmatched", "K-left")]);
    expect(result.applicability).toBe("applicable");
  });
});
