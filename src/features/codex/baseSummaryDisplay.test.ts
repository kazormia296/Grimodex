import { expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { invoke } from "@/lib/tauri";
import { updateCodexEntry } from "./api";

const where = vi.fn();
vi.mock("@/db/client", () => ({
  db: { select: () => ({ from: () => ({ where }) }) },
}));
vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleCodexIndex: vi.fn(),
}));

it.each(["甲\r\n新", summaryDocFromPlain("甲\n新")])(
  "文書の概要の変更記録は平文の差だけにし、送る値は変えない (%s)",
  async (summary) => {
    publishCurrentProjectId("p");
    const entry = { projectId: "p", id: "e", version: 1 };
    where.mockResolvedValueOnce([
      { ...entry, summary: summaryDocFromPlain("甲\r旧") },
    ]);
    where.mockResolvedValueOnce([{ ...entry, summary, version: 2 }]);
    vi.mocked(invoke).mockResolvedValueOnce({
      entityId: "e",
      version: 2,
      changeEventUid: "event",
      maintenanceTransactionId: "transaction",
      undoJournalId: "journal",
    });

    const updated = await updateCodexEntry("p", "e", { summary });
    expect(updated?.summary).toBe(summary);
    expect(invoke).toHaveBeenLastCalledWith("codex_update", {
      payload: expect.objectContaining({
        summary,
        canonicalPayload: {
          fields: ["summary"],
          diffs: {
            summary: {
              segments: [
                [0, "甲\n"],
                [-1, "旧"],
                [1, "新"],
              ],
            },
          },
        },
      }),
    });
  },
);
