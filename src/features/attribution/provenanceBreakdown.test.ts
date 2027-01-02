import { beforeEach, describe, expect, it, vi } from "vitest";

const { selectMock, fromMock, whereMock, selectedTables } = vi.hoisted(() => {
  const selectedTables: unknown[] = [];
  const whereMock = vi.fn<
    () => Promise<unknown[]> | { orderBy(): { limit(): unknown[] } }
  >(async () => []);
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

import { chatMessagePrompts, treeNodes } from "@/db/schema";
import { buildProvenanceBreakdown } from "./provenance";

describe("buildProvenanceBreakdown content reads", () => {
  beforeEach(() => {
    selectedTables.length = 0;
    selectMock.mockClear();
    fromMock.mockClear();
    whereMock.mockClear();
  });

  it("利用者の行に控えが無くても、出典の質問を残して未記録とする", async () => {
    const user = { id: "user", content: "質問" };
    const preceding = { orderBy: () => ({ limit: () => [user] }) };
    whereMock
      .mockResolvedValueOnce([
        {
          nodeId: "scene-without-spans",
          source: "ai",
          chatMsgId: "reply",
          fromPos: 1,
          toPos: 2,
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "reply", sessionId: "s", role: "assistant", content: "答" },
      ])
      .mockReturnValueOnce(preceding)
      .mockReturnValueOnce(preceding);
    const report = await buildProvenanceBreakdown("project-1", {
      includePrompts: true,
      includeFullSystemPrompt: true,
    });
    expect(selectedTables).toContain(chatMessagePrompts);
    expect(report.passages?.[0].disclosure).toMatchObject({
      userPrompt: user.content,
      sentSystemPrompt: null,
      layers: null,
      promptRecorded: false,
    });
  });

  it("does not read a scene body when it has no authorship spans", async () => {
    await buildProvenanceBreakdown("project-1");

    expect(selectedTables).not.toContain(treeNodes);
  });
});
