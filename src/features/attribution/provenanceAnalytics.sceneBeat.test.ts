import { beforeEach, describe, expect, it, vi } from "vitest";

const { selectMock, fromMock, whereMock, selectedTables } = vi.hoisted(() => {
  const selectedTables: unknown[] = [];
  const whereMock = vi.fn(async () => [] as Record<string, unknown>[]);
  const fromMock = vi.fn((table: unknown) => {
    selectedTables.push(table);
    return { where: whereMock };
  });
  const selectMock = vi.fn(() => ({ from: fromMock }));
  return { selectMock, fromMock, whereMock, selectedTables };
});

vi.mock("@/db/client", () => ({ db: { select: selectMock } }));
vi.mock("./projectAuthorship", () => ({
  buildProjectAuthorshipReport: vi.fn(async () => ({
    projectId: "project-1",
    projectTitle: "Project",
    generatedAt: "2026-01-01T00:00:00.000Z",
    scope: "body-text-only",
    totals: {
      human: 0,
      ai: 12,
      unknown: 0,
      unmarked: 0,
      total: 12,
      humanRatio: 0,
    },
    chapters: [],
    unparentedScenes: [
      {
        id: "scene-1",
        title: "Scene",
        totals: {
          human: 0,
          ai: 12,
          unknown: 0,
          unmarked: 0,
          total: 12,
          humanRatio: 0,
        },
      },
    ],
  })),
}));
vi.mock("./aiUsageAnalytics", () => ({
  loadProjectUsageCostRows: vi.fn(async () => []),
}));

import {
  authorshipSpans,
  generationLogs,
  mapBoards,
  treeNodes,
} from "@/db/schema";
import {
  buildProvenanceAnalytics,
  loadProvenanceAnalytics,
} from "./provenanceAnalytics";
import type { ResolvedPassage } from "./provenance";

describe("loadProvenanceAnalytics scene-beat exclusion", () => {
  beforeEach(() => {
    selectedTables.length = 0;
    selectMock.mockClear();
    fromMock.mockClear();
    whereMock.mockReset();
    whereMock.mockImplementation(async () => []);
  });

  it("uses scene-beat-excluded counts for model and kind analytics", async () => {
    whereMock
      .mockResolvedValueOnce([
        {
          id: "span-1",
          nodeId: "scene-1",
          fromPos: 0,
          toPos: 12,
          source: "ai",
          model: "test-model",
          traceId: "trace-1",
          chatMsgId: null,
          timestamp: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "scene-1",
          content: JSON.stringify({
            type: "doc",
            content: [
              {
                type: "sceneBeat",
                content: [{ type: "text", text: "FRAME" }],
              },
              {
                type: "paragraph",
                content: [{ type: "text", text: "BODY" }],
              },
            ],
          }),
        },
      ])
      .mockResolvedValueOnce([
        {
          traceId: "trace-1",
          kind: "beat",
          commandId: null,
          instruction: null,
          model: "test-model",
          promptFull: null,
        },
      ])
      .mockResolvedValueOnce([]);

    const report = await loadProvenanceAnalytics("project-1");

    expect(selectedTables).toEqual([
      authorshipSpans,
      treeNodes,
      generationLogs,
      mapBoards,
    ]);
    expect(report.modelContribution).toEqual([
      { model: "test-model", chars: 7, passages: 1 },
    ]);
    expect(report.kindDistribution.beat).toEqual({ chars: 7, passages: 1 });
    expect(report.kindDistribution.totalChars).toBe(7);
    expect(report.totalAiCharsBeforeSceneBeatExclusion).toBe(12);
  });

  it("keeps AI presence when all AI text is inside a scene beat", async () => {
    const passage: ResolvedPassage = {
      id: "span-1",
      nodeId: "scene-1",
      from: 1,
      to: 6,
      charCount: 5,
      excerpt: "FRAME",
      model: "test-model",
      provenance: { kind: "beat", model: "test-model" },
    };
    const report = buildProvenanceAnalytics([passage], [], [0]);

    expect(report.kindDistribution.totalChars).toBe(0);
    expect(report.kindDistribution.totalPassages).toBe(1);
    expect(report.totalAiCharsBeforeSceneBeatExclusion).toBe(5);
    expect(report.costByKind.totalCostUsd).toBe(0);
  });

  it("reports no AI when neither body nor scene-beat passages exist", () => {
    const report = buildProvenanceAnalytics([], []);

    expect(report.totalAiCharsBeforeSceneBeatExclusion).toBe(0);
    expect(report.kindDistribution.totalChars).toBe(0);
  });
});
