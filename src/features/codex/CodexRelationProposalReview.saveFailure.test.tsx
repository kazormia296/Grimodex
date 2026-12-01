// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexRelationHypothesis } from "@/features/narrative-extraction/ir/inferences/codexRelationHypothesis";
import { createCodexRelationProposalFromHypothesis } from "@/features/narrative-extraction/proposals/createCodexRelationProposal";
import { CodexRelationProposalReview } from "./CodexRelationProposalReview";
import {
  decideCodexStructureProposal,
  swapCodexStructureRelationEndpoints,
} from "./codexStructureExtractionApi";
import type { CodexRelationReviewProposal } from "./codexStructureExtractionStore";

const toastMocks = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMocks }));

vi.mock("./codexStructureExtractionApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./codexStructureExtractionApi")>()),
  decideCodexStructureProposal: vi.fn(async () => {}),
  swapCodexStructureRelationEndpoints: vi.fn(async () => {}),
}));

const SOURCE_STALE_TEXT =
  "解析の後に本文か Codex が変わったため、保存できませんでした。もう一度「解析」してください。";
const STALE_ERROR = new Error(
  "NEX_READ_SET_STALE: input 'project:codex-catalog:p' expected 'sha256:a' but found 'sha256:b'",
);

const hypothesis: CodexRelationHypothesis = {
  hypothesisId: "h-rel-1",
  observationRefs: ["obs-1"],
  subjectResolved: true,
  objectResolved: true,
  payload: {
    subjectEntityId: "ne-1",
    objectEntityId: "ne-2",
    predicate: "師匠",
    family: "social",
    validity: "current",
    directionality: "directed",
    forwardLabelSuggestion: "師匠",
    inverseLabelSuggestion: "弟子",
  },
  epistemic: {
    polarity: "affirmed",
    commitment: "story-fact",
    support: "direct",
    narrativeFrame: "primary",
  },
};

function relationReview(): CodexRelationReviewProposal {
  const proposal = createCodexRelationProposalFromHypothesis({
    hypothesis,
    gate: { kind: "proposal", validity: "current" },
    logicalRef: "rel-1",
    relation: {
      relationType: "師匠",
      directionality: "directed",
      forwardLabel: "師匠",
      inverseLabel: "弟子",
    },
    dependencyProposalIds: [],
    createId: () => "rel-proposal-1",
  });
  if (!proposal) throw new Error("expected relation proposal");
  return {
    proposalId: proposal.proposalId,
    revisionId: "rev-rel-1",
    proposalKey: "key-rel-1",
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: "ライカ → 師匠 → ベルカ",
    proposal,
    evidence: [],
    subjectLabel: "ライカ",
    objectLabel: "ベルカ",
  };
}

function renderReview() {
  render(
    <CodexRelationProposalReview
      boundToStore
      proposals={[relationReview()]}
      selectedProposalId="rel-proposal-1"
    />,
  );
}

describe("CodexRelationProposalReview の保存の失敗", () => {
  beforeEach(() => {
    toastMocks.error.mockClear();
  });

  it("解析の後に本文か Codex が変わって承認できないときは、直し方を知らせる", async () => {
    vi.mocked(decideCodexStructureProposal).mockRejectedValueOnce(STALE_ERROR);
    renderReview();
    fireEvent.click(
      screen.getByTestId("codex-relation-approve-rel-proposal-1"),
    );
    await waitFor(() =>
      expect(toastMocks.error).toHaveBeenCalledWith(SOURCE_STALE_TEXT),
    );
  });

  it("直し（向きの入れ替え）でも同じ。ほかの失敗は内部の文を出さずに知らせる", async () => {
    vi.mocked(swapCodexStructureRelationEndpoints)
      .mockRejectedValueOnce(STALE_ERROR)
      .mockRejectedValueOnce(new Error("NEX_PROPOSAL_REVISION_CONFLICT: x"));
    renderReview();
    fireEvent.click(screen.getByTestId("codex-relation-swap-endpoints"));
    await waitFor(() =>
      expect(toastMocks.error).toHaveBeenLastCalledWith(SOURCE_STALE_TEXT),
    );
    fireEvent.click(screen.getByTestId("codex-relation-swap-endpoints"));
    await waitFor(() =>
      expect(toastMocks.error).toHaveBeenLastCalledWith(
        "関係の保存に失敗しました",
      ),
    );
  });
});
