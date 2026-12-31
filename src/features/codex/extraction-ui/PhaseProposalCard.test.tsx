// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  EntityStateTimeline,
  groupStatePhaseTimeline,
} from "./EntityStateTimeline";
import { PhaseProposalCard } from "./PhaseProposalCard";
import { baseReview, phaseReview } from "./statePhaseReviewFixtures";

describe("PhaseProposalCard", () => {
  it("renders label, anchor, value delta, and supports approve", () => {
    const decisions: string[] = [];
    render(
      <PhaseProposalCard
        proposal={phaseReview()}
        selected
        onDecide={(status) => decisions.push(status)}
      />,
    );
    expect(
      screen.getByTestId("phase-proposal-card-phase-1"),
    ).toBeInTheDocument();
    expect(screen.getByText("負傷後")).toBeInTheDocument();
    expect(screen.getByText(/anchor S0001/)).toBeInTheDocument();
    expect(screen.getByText(/右腕負傷/)).toBeInTheDocument();
    expect(screen.getByTestId("persistence-evidence")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("phase-approve-phase-1"));
    expect(decisions).toEqual(["approved"]);
  });
});

describe("EntityStateTimeline", () => {
  it("renders Base + Phase rows per entity", () => {
    const entities = groupStatePhaseTimeline([baseReview()], [phaseReview()]);
    render(
      <EntityStateTimeline entities={entities} selectedProposalId="phase-1" />,
    );
    expect(screen.getByTestId("entity-state-timeline")).toBeInTheDocument();
    expect(
      screen.getByTestId("entity-state-timeline-ne-1"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("timeline-base-base-1")).toBeInTheDocument();
    expect(screen.getByTestId("timeline-phase-phase-1")).toBeInTheDocument();
    expect(screen.getByText(/Base/)).toBeInTheDocument();
    expect(screen.getByText(/Phase/)).toBeInTheDocument();
  });
});
