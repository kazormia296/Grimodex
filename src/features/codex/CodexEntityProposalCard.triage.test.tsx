// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CodexEntityProposalCard } from "./CodexEntityProposalCard";
import type { CodexEntityReviewProposal } from "./codexStructureExtractionStore";

const NOTE =
  "覚えた規則で候補が変わりました。この提案は 1 件ずつ確認してください。";

function proposal(overrides: Record<string, unknown> = {}) {
  return {
    proposalId: "p1",
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: "架空の人物",
    proposal: { payload: { binding: { kind: "create-new" } } },
    safety: {},
    ...overrides,
  } as unknown as CodexEntityReviewProposal;
}

const unresolved = (overrides: Record<string, unknown> = {}) =>
  proposal({
    applicability: "blocked",
    proposal: { payload: { binding: { kind: "unresolved" } } },
    ...overrides,
  });

const buttons = () =>
  screen
    .getAllByRole("button")
    .slice(1)
    .map((button) => button.textContent);

describe("未解決の提案の拒否と保留", () => {
  it("結び付けが未解決なら拒否と保留だけを出し、承認は出さない", () => {
    const onDecide = vi.fn();
    render(
      <CodexEntityProposalCard proposal={unresolved()} onDecide={onDecide} />,
    );
    expect(buttons()).toHaveLength(2);
    const [reject, defer] = screen.getAllByRole("button").slice(1);
    fireEvent.click(reject);
    fireEvent.click(defer);
    expect(onDecide.mock.calls).toEqual([["rejected"], ["deferred"]]);
  });

  it("判断した後はその印を出し、同じ判断のボタンは押せない", () => {
    render(
      <CodexEntityProposalCard proposal={unresolved({ status: "rejected" })} />,
    );
    expect(screen.getByText("☒")).toBeTruthy();
    const [reject, defer] = screen.getAllByRole("button").slice(1);
    expect((reject as HTMLButtonElement).disabled).toBe(true);
    expect((defer as HTMLButtonElement).disabled).toBe(false);
  });

  it("結び付け以外の理由で適用できない提案には、これまでどおりボタンを出さない", () => {
    render(
      <CodexEntityProposalCard
        proposal={proposal({ applicability: "blocked" })}
      />,
    );
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("適用できる提案は承認を含む 3 つのまま", () => {
    render(<CodexEntityProposalCard proposal={proposal()} />);
    expect(buttons()).toHaveLength(3);
  });
});

describe("覚えた規則で候補が変わった提案の注記", () => {
  const note = () =>
    screen.queryByTestId("codex-entity-rule-candidates-note")?.textContent ??
    null;

  it("確認待ちのカードに理由を 1 行出す", () => {
    render(
      <CodexEntityProposalCard
        proposal={proposal({ identityRuleExclusionApplied: true })}
      />,
    );
    expect(note()).toBe(NOTE);
  });

  it.each([
    ["規則の影響が無い", {}],
    ["判断した後", { identityRuleExclusionApplied: true, status: "rejected" }],
    ["取り込み済み", { identityRuleExclusionApplied: true, application: {} }],
    [
      "結び先そのものが除外された（別の文を出す）",
      { identityRuleExclusionApplied: true, identityRuleExcluded: true },
    ],
  ])("%s なら出さない", (_label, overrides) => {
    render(<CodexEntityProposalCard proposal={proposal(overrides)} />);
    expect(note()).toBeNull();
  });
});
