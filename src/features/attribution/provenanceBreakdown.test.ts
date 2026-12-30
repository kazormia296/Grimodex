import { beforeEach, describe, expect, it, vi } from "vitest";

const { selectMock, fromMock, whereMock, selectedTables } = vi.hoisted(() => {
  const selectedTables: unknown[] = [];
  const whereMock = vi.fn(async () => []);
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
      ai: 0,
      unknown: 0,
      unmarked: 0,
      total: 0,
      humanRatio: 0,
    },
    chapters: [],
    unparentedScenes: [
      {
        id: "scene-without-spans",
        title: "Scene",
        totals: {
          human: 0,
          ai: 0,
          unknown: 0,
          unmarked: 0,
          total: 0,
          humanRatio: 0,
        },
      },
    ],
  })),
}));

import { treeNodes } from "@/db/schema";
import { buildProvenanceBreakdown } from "./provenance";

describe("buildProvenanceBreakdown content reads", () => {
  beforeEach(() => {
    selectedTables.length = 0;
    selectMock.mockClear();
    fromMock.mockClear();
    whereMock.mockClear();
  });

  it("does not read a scene body when it has no authorship spans", async () => {
    await buildProvenanceBreakdown("project-1");

    expect(selectedTables).not.toContain(treeNodes);
  });
});
