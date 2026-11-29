// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CodexEntityProposalCard } from "./CodexEntityProposalCard";
import { CodexStructureCarryoverNote } from "./CodexStructureCarryoverNote";
import type { CodexEntityReviewProposal } from "./codexStructureExtractionStore";

const lines = () =>
  Array.from(
    screen.queryByTestId("codex-structure-carryover")?.querySelectorAll("p") ??
      [],
  ).map((line) => line.textContent);

const show = (
  notice: Parameters<typeof CodexStructureCarryoverNote>[0]["notice"],
) => {
  const view = render(<CodexStructureCarryoverNote notice={notice} />);
  const shown = lines();
  view.unmount();
  return shown;
};

describe("CodexStructureCarryoverNote", () => {
  it("tells how many judgments were carried and how many were not", () => {
    expect(show({ applied: 5, skipped: 2, truncated: false })).toEqual([
      "前の解析の判断を 5 件引き継ぎました。",
      "2 件は、同じ提案が無いか中身が変わったため、引き継いでいません。",
    ]);
    expect(show({ applied: 3, skipped: 0, truncated: false })).toEqual([
      "前の解析の判断を 3 件引き継ぎました。",
    ]);
  });

  it("tells when older judgments were left unread or nothing could be read", () => {
    expect(show({ applied: 0, skipped: 0, truncated: true })).toEqual([
      "古い解析の判断は一部引き継いでいません。",
    ]);
    expect(
      show({ applied: 0, skipped: 0, truncated: false, unavailable: true }),
    ).toEqual(["前の解析の判断を引き継げませんでした。"]);
    expect(show({ applied: 0, skipped: 0, truncated: false })).toEqual([]);
  });
});

describe("CodexEntityProposalCard", () => {
  const proposal = (carriedOver: boolean) =>
    ({
      proposalId: "p1",
      status: "rejected",
      applicability: "applicable",
      displayTitle: "架空の人物",
      carriedOver,
      proposal: { payload: { binding: { kind: "create-new" } } },
      safety: {},
    }) as unknown as CodexEntityReviewProposal;

  it("marks a proposal whose judgment was carried over", () => {
    const view = render(<CodexEntityProposalCard proposal={proposal(true)} />);
    expect(screen.getByTestId("codex-entity-carryover-note").textContent).toBe(
      "前の解析から引き継ぎ",
    );
    view.unmount();

    render(<CodexEntityProposalCard proposal={proposal(false)} />);
    expect(screen.queryByTestId("codex-entity-carryover-note")).toBeNull();
  });
});
