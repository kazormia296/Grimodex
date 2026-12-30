// @vitest-environment happy-dom

import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadProvenanceAnalytics } = vi.hoisted(() => ({
  loadProvenanceAnalytics: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("./provenanceAnalytics", () => ({
  loadProvenanceAnalytics,
  UNKNOWN_MODEL: "__unknown_model__",
}));
vi.mock("@/features/chat/modelPricing", () => ({
  formatCost: (cost: number) => cost.toFixed(2),
}));
vi.mock("motion/react", () => ({ motion: { section: "section" } }));

import { ProvenanceAnalyticsSection } from "./ProvenanceAnalyticsSection";
import type { ProvenanceAnalyticsReport } from "./provenanceAnalytics";

function makeReport(
  totalAiCharsBeforeSceneBeatExclusion: number,
): ProvenanceAnalyticsReport {
  return {
    modelContribution: [],
    kindDistribution: {
      chat: { chars: 0, passages: 0 },
      inlineAi: { chars: 0, passages: 0 },
      beat: { chars: 0, passages: 0 },
      orphanChat: { chars: 0, passages: 0 },
      unknownAi: { chars: 0, passages: 0 },
      totalChars: 0,
      totalPassages: 0,
    },
    totalAiCharsBeforeSceneBeatExclusion,
    costByModel: [],
    costByKind: {
      byKind: {
        chat: { costUsd: 0, calls: 0, estimated: false },
        inlineAi: { costUsd: 0, calls: 0, estimated: false },
        beat: { costUsd: 0, calls: 0, estimated: false },
      },
      otherCostUsd: 0,
      totalCostUsd: 0,
      anyEstimated: false,
    },
    hasUsageData: true,
  };
}

describe("ProvenanceAnalyticsSection", () => {
  beforeEach(() => loadProvenanceAnalytics.mockReset());

  it("shows analytics and costs when AI exists only in scene beats", async () => {
    loadProvenanceAnalytics.mockResolvedValue(makeReport(5));
    render(<ProvenanceAnalyticsSection projectId="project-1" refreshKey={0} />);

    expect(
      await screen.findByText("provenanceAnalytics.kindTitle"),
    ).toBeTruthy();
    expect(screen.getByText("provenanceAnalytics.costTitle")).toBeTruthy();
    expect(screen.getAllByText("0%").length).toBeGreaterThan(0);
    expect(screen.queryByText("provenanceAnalytics.noAi")).toBeNull();
  });

  it("shows the no-AI message when there are no AI passages", async () => {
    loadProvenanceAnalytics.mockResolvedValue(makeReport(0));
    render(<ProvenanceAnalyticsSection projectId="project-1" refreshKey={0} />);

    expect(await screen.findByText("provenanceAnalytics.noAi")).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByText("provenanceAnalytics.costTitle")).toBeNull(),
    );
  });
});
