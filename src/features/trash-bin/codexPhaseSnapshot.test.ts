import { beforeEach, describe, expect, it, vi } from "vitest";
import { readCodexPhasesForTrash } from "./codexPhaseSnapshot";

const api = vi.hoisted(() => ({
  listPhasesByEntry: vi.fn(),
  listDetailOverridesByPhaseIds: vi.fn(),
}));
vi.mock("@/features/codex/phaseApi", () => api);

function row(over: Record<string, unknown> = {}) {
  return {
    id: "ph-1",
    entryId: "cx-1",
    anchorNodeId: "sc-1",
    label: "後半",
    summaryOverride: null,
    contentOverride: null,
    contextModeOverride: "hidden",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    version: 2,
    ...over,
  };
}

beforeEach(() => {
  api.listPhasesByEntry.mockReset();
  api.listDetailOverridesByPhaseIds.mockReset();
});

describe("readCodexPhasesForTrash", () => {
  it("フェーズが無ければ空配列で、値は読まない", async () => {
    api.listPhasesByEntry.mockResolvedValue([]);
    await expect(readCodexPhasesForTrash("cx-1")).resolves.toStrictEqual([]);
    expect(api.listDetailOverridesByPhaseIds).not.toHaveBeenCalled();
  });

  it("フェーズの全列（hidden を含む）に、フェーズごとの値を結び付ける", async () => {
    api.listPhasesByEntry.mockResolvedValue([
      row(),
      row({ id: "ph-2", contextModeOverride: null }),
    ]);
    api.listDetailOverridesByPhaseIds.mockResolvedValue([
      { phaseId: "ph-1", definitionId: "def-1", value: "a" },
      { phaseId: "ph-1", definitionId: "def-2", value: null },
      { phaseId: "ph-2", definitionId: "def-1", value: "b" },
    ]);
    const phases = await readCodexPhasesForTrash("cx-1");
    expect(api.listDetailOverridesByPhaseIds).toHaveBeenCalledWith([
      "ph-1",
      "ph-2",
    ]);
    expect(phases).toStrictEqual([
      {
        ...row(),
        detailOverrides: [
          { definitionId: "def-1", value: "a" },
          { definitionId: "def-2", value: null },
        ],
      },
      {
        ...row({ id: "ph-2", contextModeOverride: null }),
        detailOverrides: [{ definitionId: "def-1", value: "b" }],
      },
    ]);
  });

  it("値が無いフェーズは detailOverrides が空配列", async () => {
    api.listPhasesByEntry.mockResolvedValue([row()]);
    api.listDetailOverridesByPhaseIds.mockResolvedValue([]);
    const phases = await readCodexPhasesForTrash("cx-1");
    expect(phases).toStrictEqual([{ ...row(), detailOverrides: [] }]);
  });

  it("あとから足された列も落とさず、そのまま写す", async () => {
    api.listPhasesByEntry.mockResolvedValue([row({ futureColumn: "x" })]);
    api.listDetailOverridesByPhaseIds.mockResolvedValue([]);
    const phases = await readCodexPhasesForTrash("cx-1");
    expect(phases).toStrictEqual([
      { ...row({ futureColumn: "x" }), detailOverrides: [] },
    ]);
  });

  it("フェーズを読めなかったら 'unreadable'（フェーズなしにはしない）", async () => {
    api.listPhasesByEntry.mockRejectedValue(new Error("db down"));
    await expect(readCodexPhasesForTrash("cx-1")).resolves.toBe("unreadable");
  });

  it("値を読めなかったら 'unreadable'（一部だけの写しにしない）", async () => {
    api.listPhasesByEntry.mockResolvedValue([row()]);
    api.listDetailOverridesByPhaseIds.mockRejectedValue(new Error("db down"));
    await expect(readCodexPhasesForTrash("cx-1")).resolves.toBe("unreadable");
  });
});
