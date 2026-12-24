import { expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { invoke } from "@/lib/tauri";
import { deleteCodexEntry } from "./api";

const entry = {
  id: "entry",
  projectId: "project",
  name: "霞",
  aliases: '["霞姫"]',
  excludedAliases: '["姫"]',
  contextMode: "hidden",
  readings: '{"霞":["かすみ"]}',
  version: 3,
};
const selectRows = vi.fn(async () => [entry]);
vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: selectRows,
      }),
    }),
  },
}));
vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(async () => ({
    changeEventUid: "event",
    maintenanceTransactionId: "transaction",
    undoJournalId: "journal",
  })),
}));
vi.mock("@/features/ime/scheduler", () => ({
  scheduleImeExportRefresh: vi.fn(),
}));
vi.mock("./mentionRescanQueue", () => ({ enqueueRescan: vi.fn() }));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleCodexIndex: vi.fn(),
}));

it("削除の戻り値は、削除した行の設定を持つ", async () => {
  publishCurrentProjectId("project");
  try {
    const result = await deleteCodexEntry("project", "entry");
    expect(result).toHaveProperty("deletedEntry", entry);
    expect(result).toHaveProperty("deletedContextMode", "hidden");
    expect(result).toHaveProperty("deletedReadings", '{"霞":["かすみ"]}');
    const other = await deleteCodexEntry("project", "entry", {
      baseVersion: 2,
    });
    expect(other).not.toHaveProperty("deletedEntry");
    expect(other).not.toHaveProperty("deletedContextMode");
    expect(other).not.toHaveProperty("deletedReadings");
    expect(invoke).toHaveBeenCalledTimes(2);
    for (const [index, baseVersion] of [3, 2].entries()) {
      expect(invoke).toHaveBeenNthCalledWith(index + 1, "codex_delete", {
        payload: expect.objectContaining({
          entryId: "entry",
          projectId: "project",
          baseVersion,
        }),
      });
      expect(vi.mocked(invoke).mock.calls[index][1]).not.toHaveProperty(
        "payload.deletedContextMode",
      );
      expect(vi.mocked(invoke).mock.calls[index][1]).not.toHaveProperty(
        "payload.deletedEntry",
      );
    }
    selectRows.mockResolvedValueOnce([]);
    expect(await deleteCodexEntry("project", "entry")).toBeUndefined();
    expect(invoke).toHaveBeenCalledTimes(2);
    selectRows.mockResolvedValueOnce([]);
    const missing = await deleteCodexEntry("project", "entry", {
      baseVersion: 3,
    });
    expect(missing).not.toHaveProperty("deletedEntry");
    expect(missing).not.toHaveProperty("deletedContextMode");
    expect(missing).not.toHaveProperty("deletedReadings");
  } finally {
    publishCurrentProjectId(null);
  }
});
