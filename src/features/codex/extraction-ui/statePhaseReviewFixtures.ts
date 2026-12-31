import { createNewBindCodexPhaseProposal } from "@/features/narrative-extraction/proposals/bindCodexPhaseProposal";
import { createSetCodexBaseDetailProposal } from "@/features/narrative-extraction/proposals/setCodexBaseDetailProposal";
import {
  buildCodexBaseDetailProposalSafetyFlags,
  buildCodexPhaseProposalSafetyFlags,
  type CodexBaseDetailReviewProposal,
  type CodexPhaseReviewProposal,
} from "../codexStructureExtractionStore";

export function phaseReview(): CodexPhaseReviewProposal {
  const proposal = createNewBindCodexPhaseProposal(
    {
      narrativeEntityId: "ne-1",
      anchorDocumentRef: "S0001",
      labelSuggestion: "負傷後",
      detailOverrides: [
        {
          definitionRef: "D0001",
          write: { kind: "set", value: { kind: "text", text: "右腕負傷" } },
        },
      ],
      binding: {
        kind: "create-new",
        phase: { label: "負傷後", anchorDocumentRef: "S0001" },
      },
    },
    { proposalId: "phase-1" },
  );
  return {
    proposalId: "phase-1",
    revisionId: "rev-1",
    proposalKey: "key-1",
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: "負傷後",
    proposal,
    evidence: [
      {
        anchorId: "a1",
        quote: "右腕を負傷した",
        documentRef: "S0001",
        method: "exact",
      },
    ],
    safety: buildCodexPhaseProposalSafetyFlags({
      summaryOverrideKind: "leave",
      bindingKind: "create-new",
      hasConflict: false,
      bound: true,
      hasClearWrite: false,
    }),
    entityLabel: "ライカ",
    persistence: { kind: "proposal", reason: "major-durable" },
    valueDeltas: [
      {
        definitionRef: "D0001",
        facetKey: "injury.severe.arm",
        previousDisplay: "(empty)",
        nextDisplay: "右腕負傷",
        writeKind: "set",
      },
    ],
    existingPhaseCandidates: [],
  };
}

export function baseReview(): CodexBaseDetailReviewProposal {
  const proposal = createSetCodexBaseDetailProposal({
    narrativeEntityId: "ne-1",
    definitionRef: "D0001",
    facetKey: "role.current",
    value: { kind: "text", text: "騎士" },
    temporalEligibility: "timeless",
    createId: () => "base-1",
  });
  if (!proposal) throw new Error("expected base");
  return {
    proposalId: "base-1",
    revisionId: "rev-b",
    proposalKey: "bk",
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: "ライカ · role.current",
    proposal,
    evidence: [],
    safety: buildCodexBaseDetailProposalSafetyFlags({
      temporalEligibility: "timeless",
      existingValue: null,
      evidenceMethods: ["exact"],
      bound: true,
      valueKind: "text",
    }),
    entityLabel: "ライカ",
    facetKey: "role.current",
    existingValue: null,
  };
}
