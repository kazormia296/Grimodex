// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createCodexRelationProposalFromHypothesis } from "@/features/narrative-extraction/proposals/createCodexRelationProposal";
import type { CodexRelationHypothesis } from "@/features/narrative-extraction/ir/inferences/codexRelationHypothesis";
import { CodexRelationProposalCard } from "./CodexRelationProposalCard";
import { CodexRelationProposalReview } from "./CodexRelationProposalReview";
import {
  BLOCKED_REASON_RELATION_DUPLICATE,
  BLOCKED_REASON_RELATION_EXISTS,
  BLOCKED_REASON_RELATION_SELF,
} from "./extraction/blockedReasons";
import type { CodexRelationReviewProposal } from "./codexStructureExtractionStore";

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
    evidence: [
      {
        anchorId: "ra1",
        quote: "ライカはベルカの師匠として振る舞った",
        documentRef: "R000001",
        method: "exact",
      },
    ],
    subjectLabel: "ライカ",
    objectLabel: "ベルカ",
  };
}

describe("CodexRelationProposalCard", () => {
  it("renders subject/label/object and supports approve without bulk control", () => {
    const decisions: string[] = [];
    render(
      <CodexRelationProposalCard
        proposal={relationReview()}
        selected
        onDecide={(status) => decisions.push(status)}
      />,
    );
    expect(
      screen.getByTestId("codex-relation-proposal-card-rel-proposal-1"),
    ).toBeInTheDocument();
    expect(screen.getByText("ライカ → 師匠 → ベルカ")).toBeInTheDocument();
    expect(screen.getByText(/一方向/)).toBeInTheDocument();
    fireEvent.click(
      screen.getByTestId("codex-relation-approve-rel-proposal-1"),
    );
    expect(decisions).toEqual(["approved"]);
  });

  it("重複で止めた行は承認だけを押せず、却下と保留はできる", () => {
    const decisions: string[] = [];
    const blocked: CodexRelationReviewProposal = {
      ...relationReview(),
      applicability: "blocked",
      blockedReason: BLOCKED_REASON_RELATION_DUPLICATE,
    };
    const { rerender } = render(
      <CodexRelationProposalCard
        proposal={blocked}
        onDecide={(status) => decisions.push(status)}
      />,
    );
    const approve = screen.getByTestId("codex-relation-approve-rel-proposal-1");
    expect(approve).toBeDisabled();
    fireEvent.click(approve);
    fireEvent.click(screen.getByRole("button", { name: "拒否" }));
    fireEvent.click(screen.getByRole("button", { name: "保留" }));
    expect(decisions).toEqual(["rejected", "deferred"]);
    expect(screen.getByText("⊘")).toBeInTheDocument();

    rerender(
      <CodexRelationProposalCard
        proposal={{ ...blocked, status: "rejected" }}
      />,
    );
    expect(screen.getByText("☒")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "拒否" })).toBeDisabled();
    expect(
      screen.getByTestId("codex-relation-approve-rel-proposal-1"),
    ).toBeDisabled();
  });

  it("ほかの理由で止まる行は、今までどおり判断のボタンを出さない", () => {
    render(
      <CodexRelationProposalCard
        proposal={{
          ...relationReview(),
          applicability: "blocked",
          blockedReason: BLOCKED_REASON_RELATION_SELF,
          status: "rejected",
        }}
      />,
    );
    expect(
      screen.queryByTestId("codex-relation-approve-rel-proposal-1"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "拒否" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("⊘")).toBeInTheDocument();
  });
});

describe("却下・保留のまま登録済みになった関係", () => {
  it.each([
    { status: "held" as const, enabled: "拒否" },
    { status: "rejected" as const, enabled: "保留" },
  ])("理由を出し、承認は押せない（$status）", ({ status, enabled }) => {
    render(
      <CodexRelationProposalCard
        proposal={{
          ...relationReview(),
          status,
          existingRelationRef: "R0001",
          blockedReason: BLOCKED_REASON_RELATION_EXISTS,
        }}
      />,
    );
    expect(
      screen.getByText("既に同じ関係が登録されています（適用不要）"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "承認" })).toBeDisabled();
    expect(screen.getByRole("button", { name: enabled })).toBeEnabled();
  });
});

describe("CodexRelationProposalReview", () => {
  it("shows bulk-approve disabled marker and editor fields", () => {
    render(
      <CodexRelationProposalReview
        boundToStore={false}
        proposals={[relationReview()]}
        selectedProposalId="rel-proposal-1"
      />,
    );
    expect(
      screen.getByTestId("codex-relation-proposal-review"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("codex-relation-bulk-approve-disabled"),
    ).toBeInTheDocument();
    expect(screen.getByText("一括承認なし")).toBeInTheDocument();
  });

  it("hides editor for already-satisfied Relations", () => {
    render(
      <CodexRelationProposalReview
        boundToStore
        proposals={[
          {
            ...relationReview(),
            applicability: "already-satisfied",
            existingRelationRef: "R0001",
          },
        ]}
        selectedProposalId="rel-proposal-1"
      />,
    );
    expect(
      screen.queryByTestId("codex-relation-editor"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("codex-relation-already-satisfied-readonly"),
    ).toBeInTheDocument();
  });
});
