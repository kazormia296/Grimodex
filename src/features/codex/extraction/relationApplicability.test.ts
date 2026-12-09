import { describe, expect, it } from "vitest";
import {
  bindExistingCodexEntityProposal,
  createNewBindCodexEntityProposal,
  unresolvedBindCodexEntityProposal,
} from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import { createCodexRelationProposalFromHypothesis } from "@/features/narrative-extraction/proposals/createCodexRelationProposal";
import {
  buildCodexEntityProposalSafetyFlags,
  type CodexEntityReviewProposal,
  type CodexRelationReviewProposal,
} from "../codexStructureExtractionStore";
import { buildCodexRelationSemanticKey } from "./relationVocabulary";
import {
  BLOCKED_REASON_RELATION_DUPLICATE,
  BLOCKED_REASON_RELATION_ENDPOINTS,
  BLOCKED_REASON_RELATION_SELF,
} from "./blockedReasons";
import {
  evaluateCodexRelationApplicability,
  rematchCodexRelationProposals,
} from "./relationApplicability";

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

function relation(
  args: {
    readonly proposalId?: string;
    readonly subjectEntityId?: string;
    readonly objectEntityId?: string;
    readonly status?: CodexRelationReviewProposal["status"];
    readonly directionality?: "directed" | "symmetric";
    readonly relationType?: string;
    readonly forwardLabel?: string;
    readonly inverseLabel?: string;
  } = {},
) {
  const proposalId = args.proposalId ?? "rel";
  const subjectEntityId = args.subjectEntityId ?? "ne-left";
  const objectEntityId = args.objectEntityId ?? "ne-right";
  const directionality = args.directionality ?? "directed";
  const relationType = args.relationType ?? "knows";
  const forwardLabel = args.forwardLabel ?? "知人";
  const inverseLabel = args.inverseLabel ?? "知られる";
  const proposal = createCodexRelationProposalFromHypothesis({
    hypothesis: {
      hypothesisId: `hyp-${proposalId}`,
      observationRefs: [],
      subjectResolved: true,
      objectResolved: true,
      payload: {
        subjectEntityId,
        objectEntityId,
        predicate: relationType,
        family: "social",
        validity: "current",
        directionality,
        forwardLabelSuggestion: forwardLabel,
        inverseLabelSuggestion: inverseLabel,
      },
      epistemic: {
        polarity: "affirmed",
        commitment: "story-fact",
        support: "direct",
        narrativeFrame: "primary",
      },
    },
    gate: { kind: "proposal", validity: "current" },
    logicalRef: proposalId,
    relation: {
      relationType,
      directionality,
      forwardLabel,
      inverseLabel,
    },
    dependencyProposalIds: [],
    createId: () => proposalId,
  })!;
  return {
    proposalId,
    revisionId: `rev-${proposalId}`,
    proposalKey: proposalId,
    status: args.status ?? "approved",
    applicability: "applicable",
    displayTitle: forwardLabel,
    proposal,
    evidence: [],
    subjectLabel: subjectEntityId,
    objectLabel: objectEntityId,
    compiledOperation: { kind: "codex.relation.create", payload: {} },
  } satisfies CodexRelationReviewProposal;
}

function createNewEntity(
  proposalId: string,
  narrativeEntityId: string,
): CodexEntityReviewProposal {
  const proposal = createNewBindCodexEntityProposal(
    {
      narrativeEntityId,
      canonicalName: narrativeEntityId,
      aliases: [],
      coarseClass: "person",
      typeResolution: { status: "resolved", typeRef: "T0001" },
      binding: {
        kind: "create-new",
        entry: { name: narrativeEntityId, aliases: [], summary: null },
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
      bindingKind: "create-new",
      typeStatus: "resolved",
      evidenceMethods: [],
      hasExistingCandidates: false,
      hasProperNameMention: true,
      aliasesAllExplicit: true,
    }),
    compiledOperation: {
      kind: "codex.entry.create",
      payload: { entryId: `entry-${proposalId}` },
    },
  };
}

it.each([
  ["　知人  ", true],
  ["\uFEFF知人", true],
  ["\u0085知人", false],
] as const)(
  "解析時の名簿と関係の控えで未承認の両端を照合する（%j）",
  (forwardLabel, matched) => {
    const row = relation({
      subjectEntityId: "target",
      objectEntityId: "missing",
      status: "unreviewed",
      forwardLabel,
    });
    const result = evaluateCodexRelationApplicability({
      projectId: "identity-correction-reapply-project",
      relation: {
        ...row,
        proposal: {
          ...row.proposal,
          payload: {
            ...row.proposal.payload,
            relation: { ...row.proposal.payload.relation, forwardLabel },
          },
          dependencies: ["target", "left"].map((proposalId) => ({
            kind: "requires-resolution" as const,
            proposalId,
          })),
        },
      },
      entities: [
        { ...entity("left", "left", "K0001"), status: "unreviewed" },
        { ...entity("target", "target", "K0002"), status: "unreviewed" },
      ],
      catalog: {
        entities: [
          { ref: "K0001", sourceKey: "entry-1", name: "Ren", typeRef: "T0001" },
          {
            ref: "K0002",
            sourceKey: "entry-2",
            name: "Mira",
            typeRef: "T0001",
          },
        ],
        types: [],
      },
      existingRelations: [
        {
          ref: "R0001",
          sourceKey: "existing",
          semanticKey:
            "d\tidentity-correction-reapply-project\tentry-2\tentry-1\tknows\t知人\t知られる",
          fromCodexId: "entry-2",
          toCodexId: "entry-1",
          directionality: "directed",
          relationType: "knows",
          forwardLabel: "知人",
          inverseLabel: "知られる",
        },
      ],
    });
    expect(result).toMatchObject({
      applicability: matched ? "already-satisfied" : "blocked",
      existingRelationRef: matched ? "R0001" : undefined,
    });
  },
);

function rematch(
  relations: readonly CodexRelationReviewProposal[],
  entities: readonly CodexEntityReviewProposal[],
  existingRelations: Parameters<
    typeof rematchCodexRelationProposals
  >[0]["existingRelations"] = [],
) {
  return rematchCodexRelationProposals({
    entities,
    relations,
    projectId: "project",
    existingRelations,
    catalog,
  });
}

function duplicateEntities() {
  return [
    entity("left-a", "ne-left-a", "K-left"),
    entity("left-b", "ne-left-b", "K-left"),
    entity("right", "ne-right", "K-other"),
  ];
}

function duplicateRelations(
  statusA: CodexRelationReviewProposal["status"],
  statusB: CodexRelationReviewProposal["status"],
) {
  return [
    relation({
      proposalId: "rel-a",
      subjectEntityId: "ne-left-a",
      objectEntityId: "ne-right",
      status: statusA,
    }),
    relation({
      proposalId: "rel-b",
      subjectEntityId: "ne-left-b",
      objectEntityId: "ne-right",
      status: statusB,
    }),
  ];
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
    expect(result.blockedReason).toBe(BLOCKED_REASON_RELATION_ENDPOINTS);
  });

  it("does not infer self-relation through dependency fallback", () => {
    const result = evaluate([entity("left", "unmatched", "K-left")]);
    expect(result.applicability).toBe("applicable");
  });

  it("keeps a single approved Relation as the owner and blocks its same-content sibling", () => {
    const [first, second] = rematch(
      duplicateRelations("unreviewed", "approved"),
      duplicateEntities(),
    );
    expect(first).toMatchObject({
      applicability: "blocked",
      blockedReason: BLOCKED_REASON_RELATION_DUPLICATE,
      status: "unreviewed",
      compiledOperation: null,
    });
    expect(second).toMatchObject({
      proposalId: "rel-b",
      applicability: "applicable",
      status: "approved",
    });
  });

  it("keeps the lexically first proposal when both are approved, independent of input order", () => {
    const rows = duplicateRelations("approved", "approved");
    for (const order of [rows, [...rows].reverse()]) {
      const matched = rematch(order, duplicateEntities());
      expect(
        matched.find(({ proposalId }) => proposalId === "rel-a"),
      ).toMatchObject({
        applicability: "applicable",
        status: "approved",
      });
      expect(
        matched.find(({ proposalId }) => proposalId === "rel-b"),
      ).toMatchObject({
        applicability: "blocked",
        blockedReason: BLOCKED_REASON_RELATION_DUPLICATE,
        status: "unreviewed",
        compiledOperation: null,
      });
    }
  });

  it("clears the sibling duplicate reason after the owner returns to unreviewed", () => {
    const initiallyMatched = rematch(
      duplicateRelations("approved", "unreviewed"),
      duplicateEntities(),
    );
    const afterReset = rematch(
      initiallyMatched.map((item) => ({ ...item, status: "unreviewed" })),
      duplicateEntities(),
    );
    expect(afterReset).toHaveLength(2);
    expect(
      afterReset.every((item) => item.applicability === "applicable"),
    ).toBe(true);
    expect(afterReset.map((item) => item.blockedReason)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("matches symmetric Relations when endpoint order is reversed", () => {
    const entities = duplicateEntities();
    const rows = [
      relation({
        proposalId: "rel-a",
        subjectEntityId: "ne-left-a",
        objectEntityId: "ne-right",
        status: "approved",
        directionality: "symmetric",
        relationType: "friend",
        forwardLabel: "友人",
        inverseLabel: "友人",
      }),
      relation({
        proposalId: "rel-b",
        subjectEntityId: "ne-right",
        objectEntityId: "ne-left-b",
        status: "approved",
        directionality: "symmetric",
        relationType: "friend",
        forwardLabel: "友人",
        inverseLabel: "友人",
      }),
    ];
    expect(
      rematch(rows, entities).find(({ proposalId }) => proposalId === "rel-b"),
    ).toMatchObject({
      applicability: "blocked",
      blockedReason: BLOCKED_REASON_RELATION_DUPLICATE,
    });
  });

  it("uses the same proposal identity for a shared create-new endpoint", () => {
    const entities = [
      entity("left-a", "ne-left-a", "K-left"),
      entity("left-b", "ne-left-b", "K-left"),
      createNewEntity("new-right", "ne-new-right"),
    ];
    const rows = [
      relation({
        proposalId: "rel-a",
        subjectEntityId: "ne-left-a",
        objectEntityId: "ne-new-right",
        status: "approved",
      }),
      relation({
        proposalId: "rel-b",
        subjectEntityId: "ne-left-b",
        objectEntityId: "ne-new-right",
        status: "approved",
      }),
    ];
    expect(rematch(rows, entities)[1]).toMatchObject({
      applicability: "blocked",
      blockedReason: BLOCKED_REASON_RELATION_DUPLICATE,
    });
  });

  it("keeps an applied Relation ahead of an approved sibling", () => {
    const [approved, applied] = duplicateRelations("approved", "unreviewed");
    const imported = {
      ...applied!,
      application: {
        revisionId: "rev-applied",
        appliedEntityKind: "codex.relation.create",
        appliedEntityId: "R1",
      },
    };
    const matched = rematch([approved!, imported], duplicateEntities());
    expect(matched[0]?.applicability).toBe("blocked");
    expect(matched[0]?.blockedReason).toBe(BLOCKED_REASON_RELATION_DUPLICATE);
    expect(matched[1]).toEqual(imported);
  });

  it("keeps registered, self, and endpoint-waiting reasons ahead of duplicates", () => {
    const entities = duplicateEntities();
    const rows = duplicateRelations("approved", "approved");
    const existingKey = buildCodexRelationSemanticKey({
      projectId: "project",
      fromCodexId: "entry-same",
      toCodexId: "entry-other",
      relationType: "knows",
      directionality: "directed",
      forwardLabel: "知人",
      inverseLabel: "知られる",
    });
    const registered = rematch(rows, entities, [
      {
        ref: "R-existing",
        sourceKey: "rel-existing",
        semanticKey: existingKey,
        fromCodexId: "entry-same",
        toCodexId: "entry-other",
        relationType: "knows",
        directionality: "directed",
        forwardLabel: "知人",
        inverseLabel: "知られる",
      },
    ]);
    expect(registered.map((item) => item.applicability)).toEqual([
      "already-satisfied",
      "already-satisfied",
    ]);

    const selfEntities = [
      entity("self-a", "ne-left-a", "K-left"),
      entity("self-b", "ne-left-b", "K-right"),
    ];
    const selfRows = [
      relation({
        proposalId: "rel-a",
        subjectEntityId: "ne-left-a",
        objectEntityId: "ne-left-b",
        status: "approved",
      }),
      relation({
        proposalId: "rel-b",
        subjectEntityId: "ne-left-b",
        objectEntityId: "ne-left-a",
        status: "approved",
      }),
    ];
    expect(
      rematch(selfRows, selfEntities).map((item) => item.blockedReason),
    ).toEqual([BLOCKED_REASON_RELATION_SELF, BLOCKED_REASON_RELATION_SELF]);

    const waitingEntities = duplicateEntities().map((item) => ({
      ...item,
      status: "unreviewed" as const,
    }));
    expect(
      rematch(rows, waitingEntities).map((item) => item.blockedReason),
    ).toEqual([
      BLOCKED_REASON_RELATION_ENDPOINTS,
      BLOCKED_REASON_RELATION_ENDPOINTS,
    ]);
  });

  it("does not form a duplicate key for unresolved endpoints", () => {
    const unresolved = unresolvedBindCodexEntityProposal(
      {
        narrativeEntityId: "ne-left-a",
        canonicalName: "Left",
        aliases: [],
        coarseClass: "person",
        typeResolution: { status: "resolved", typeRef: "T0001" },
        binding: { kind: "unresolved", candidates: [], allowCreateNew: true },
      },
      { proposalId: "left-a" },
    );
    const waiting = {
      ...entity("left-a", "ne-left-a", "K-left"),
      proposal: unresolved,
      status: "unreviewed" as const,
      applicability: "blocked" as const,
    };
    const result = rematch(duplicateRelations("approved", "approved"), [
      waiting,
      entity("left-b", "ne-left-b", "K-left"),
      entity("right", "ne-right", "K-other"),
    ]);
    expect(
      result.every(
        (item) => item.blockedReason !== BLOCKED_REASON_RELATION_DUPLICATE,
      ),
    ).toBe(true);
  });
});
