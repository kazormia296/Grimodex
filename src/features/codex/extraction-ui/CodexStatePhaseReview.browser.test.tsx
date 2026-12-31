import { act, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { CodexStatePhaseReview } from "./CodexStatePhaseReview";
import { baseReview, phaseReview } from "./statePhaseReviewFixtures";

it("適用中も状態を選択でき、判断と一括承認は適用終了後に有効になる", async () => {
  const props = {
    baseDetailProposals: [baseReview()],
    phaseProposals: [phaseReview()],
    onSelectProposal: vi.fn(),
  };
  const { rerender } = render(<CodexStatePhaseReview {...props} applying />);
  const phase = within(screen.getByTestId("phase-proposal-card-phase-1"));
  await act(async () => {
    await userEvent.click(phase.getByRole("button", { name: /負傷後/ }));
  });
  expect(props.onSelectProposal).toHaveBeenCalledWith("phase-1", "phase");

  const controls = [screen.getByTestId("codex-state-phase-bulk-approve-safe")];
  for (const name of ["承認", "拒否", "保留"]) {
    const decisions = screen.getAllByRole("button", { name });
    expect(decisions).toHaveLength(2);
    controls.push(...decisions);
  }
  for (const button of controls) expect.soft(button).toBeDisabled();
  rerender(<CodexStatePhaseReview {...props} applying={false} />);
  for (const button of controls) expect(button).toBeEnabled();
});
