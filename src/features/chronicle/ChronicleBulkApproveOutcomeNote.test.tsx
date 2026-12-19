// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { ChronicleBulkApproveOutcomeNote } from "./ChronicleBulkApproveOutcomeNote";
import { ensureChronicleActionResultTranslations } from "./chronicleActionResultText";
import type { ChronicleBulkApproveOutcome } from "./chronicleExtractionApi";

function outcome(
  overrides: Partial<ChronicleBulkApproveOutcome> = {},
): ChronicleBulkApproveOutcome {
  return {
    runId: "run-1",
    approved: 0,
    approvedRows: [],
    skipped: [],
    failed: [],
    stopped: false,
    notSent: 0,
    refreshed: true,
    remaining: 0,
    candidateEvents: 0,
    ...overrides,
  };
}

describe("ChronicleBulkApproveOutcomeNote", () => {
  beforeAll(() => {
    // The skipped line reads its sentence from these translations.
    ensureChronicleActionResultTranslations();
  });

  it("gives no count line when no proposal was left out for a candidate", () => {
    render(
      <ChronicleBulkApproveOutcomeNote
        outcome={outcome({
          skipped: [{ proposalId: "a", reasons: ["revision-changed"] }],
        })}
      />,
    );
    expect(screen.queryByText(/似た出来事があるため/)).not.toBeInTheDocument();
  });

  it("gives the count line when some proposals were left out for a candidate", () => {
    render(
      <ChronicleBulkApproveOutcomeNote
        outcome={outcome({ candidateEvents: 3 })}
      />,
    );
    expect(
      screen.getByText("3 件は、似た出来事があるため 1 件ずつ確かめてください"),
    ).toBeInTheDocument();
  });

  it("gives no count line when the count is missing", () => {
    render(
      <ChronicleBulkApproveOutcomeNote
        outcome={outcome({ candidateEvents: undefined as unknown as number })}
      />,
    );
    expect(screen.queryByText(/似た出来事があるため/)).not.toBeInTheDocument();
  });

  it("does not name candidate-events among the reasons of the skipped line", () => {
    render(
      <ChronicleBulkApproveOutcomeNote
        outcome={outcome({
          candidateEvents: 3,
          skipped: [
            { proposalId: "a", reasons: ["candidate-events"] },
            { proposalId: "b", reasons: ["revision-changed"] },
          ],
        })}
      />,
    );
    expect(
      screen.getByText("承認の対象外 2 件 (承認の前に提案が変わりました)"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(
        "似た出来事の候補があるため、1 件ずつ確かめてください",
      ),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("3 件は、似た出来事があるため 1 件ずつ確かめてください"),
    ).toBeInTheDocument();
  });
});
