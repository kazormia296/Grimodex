import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  narrativeExtractionListRedecidableProposals,
  narrativeExtractionReapproveAppliedProposals,
  type RedecidableProposalItem,
  type RedecidableProposalPage,
  type ReapproveAppliedProposalsPayload,
  type ReapproveAppliedProposalsResult,
} from "@/application/narrative-extraction/nativeApi";
import {
  loadAllRedecidableProposals,
  reapproveInChunks,
  summarizeRemovals,
} from "./chronicleReapproveAll";

vi.mock("@/application/narrative-extraction/nativeApi", () => ({
  narrativeExtractionListRedecidableProposals: vi.fn(),
  narrativeExtractionReapproveAppliedProposals: vi.fn(),
}));

const list = vi.mocked(narrativeExtractionListRedecidableProposals);
const reapprove = vi.mocked(narrativeExtractionReapproveAppliedProposals);
const projectId = "project-1";
const isCurrent = () => true;

function proposal(
  id: number,
  removedVia: RedecidableProposalItem["removedVia"] = "screen-delete",
  rejectedAt = "2026-12-06T03:00:00Z",
): RedecidableProposalItem {
  return {
    proposalId: `p-${id}`,
    revisionId: `r-${id}`,
    title: null,
    evidenceSceneIds: [],
    evidenceSceneIdsTruncated: false,
    rejectedAt,
    removedVia,
  };
}

function page(
  items: readonly RedecidableProposalItem[],
  nextCursor: string | null,
  total = items.length,
): RedecidableProposalPage {
  return { items, nextCursor, total, limit: 50 };
}

function targetsOfSize(
  length: number,
): ReapproveAppliedProposalsPayload["targets"] {
  return Array.from({ length }, (_, i) => ({
    proposalId: `p-${i}`,
    revisionId: `r-${i}`,
  }));
}

function allApproved(
  targets: ReapproveAppliedProposalsPayload["targets"],
): ReapproveAppliedProposalsResult {
  return {
    approved: targets.map((target) => ({
      ...target,
      decisionId: `d-${target.proposalId}`,
    })),
    skipped: [],
    failed: [],
    stopped: false,
  };
}

beforeEach(() => {
  list.mockReset();
  reapprove.mockReset();
});

describe("loadAllRedecidableProposals", () => {
  it("uses 50-item pages and follows nextCursor to the end", async () => {
    const items = Array.from({ length: 51 }, (_, i) => proposal(i));
    list.mockResolvedValueOnce(page(items.slice(0, 50), "p-49", 51));
    list.mockResolvedValueOnce(page(items.slice(50), null, 51));

    await expect(
      loadAllRedecidableProposals(projectId, isCurrent),
    ).resolves.toEqual({
      stopped: false,
      items,
    });
    expect(list.mock.calls).toEqual([
      [{ projectId, limit: 50 }],
      [{ projectId, limit: 50, cursor: "p-49" }],
    ]);
  });

  it("stops before the first read if the request is stale", async () => {
    await expect(
      loadAllRedecidableProposals(projectId, () => false),
    ).resolves.toEqual({
      stopped: true,
    });
    expect(list).not.toHaveBeenCalled();
  });

  it.each(["p-49", null])(
    "drops a page that arrived after the request became stale (%s)",
    async (cursor) => {
      let current = true;
      list.mockImplementationOnce(async () => {
        current = false;
        return page([proposal(49)], cursor);
      });

      await expect(
        loadAllRedecidableProposals(projectId, () => current),
      ).resolves.toEqual({
        stopped: true,
      });
      expect(list).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects a repeated cursor even after an intervening cursor", async () => {
    list.mockResolvedValueOnce(page([proposal(1)], "p-1"));
    list.mockResolvedValueOnce(page([proposal(2)], "p-2"));
    list.mockResolvedValueOnce(page([proposal(3)], "p-1"));

    await expect(
      loadAllRedecidableProposals(projectId, isCurrent),
    ).rejects.toThrow(/repeated.*cursor/i);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("rejects an empty page with a next cursor", async () => {
    list.mockResolvedValueOnce(page([], "next"));

    await expect(
      loadAllRedecidableProposals(projectId, isCurrent),
    ).rejects.toThrow(/empty.*page/i);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("propagates a read failure after a successful page", async () => {
    const error = new Error("read failed");
    list.mockResolvedValueOnce(page([proposal(1)], "p-1"));
    list.mockRejectedValueOnce(error);

    await expect(
      loadAllRedecidableProposals(projectId, isCurrent),
    ).rejects.toBe(error);
  });
});

describe("summarizeRemovals", () => {
  it("sorts the counts and finds the oldest valid instant across all sources", () => {
    const oldest = "2026-12-06T12:00:00+10:00";
    expect(
      summarizeRemovals([
        proposal(1, "undo-redo"),
        proposal(2, "screen-delete", "invalid date"),
        proposal(3, null, oldest),
        proposal(4, "screen-delete", "2026-12-06T03:30:00Z"),
      ]),
    ).toEqual({
      byRemovedVia: [
        { removedVia: "screen-delete", count: 2 },
        { removedVia: "undo-redo", count: 1 },
      ],
      unknownCount: 1,
      oldestRejectedAt: oldest,
    });
  });

  it("returns null if there is no valid rejection time", () => {
    expect(summarizeRemovals([proposal(1, null, "invalid")])).toEqual({
      byRemovedVia: [],
      unknownCount: 1,
      oldestRejectedAt: null,
    });
  });
});

describe("reapproveInChunks", () => {
  it.each([4096, 4097])(
    "sends exactly the requested targets for %i proposals",
    async (size) => {
      const targets = targetsOfSize(size);
      reapprove.mockImplementation(async ({ targets }) => allApproved(targets));

      await expect(
        reapproveInChunks(projectId, targets, isCurrent),
      ).resolves.toEqual({
        approved: size,
        skipped: [],
        failed: [],
        stopped: false,
        unprocessed: 0,
      });
      const chunks =
        size === 4096
          ? [targets]
          : [targets.slice(0, 4096), targets.slice(4096)];
      expect(reapprove.mock.calls).toEqual(
        chunks.map((targets) => [{ projectId, targets }]),
      );
    },
  );

  it("sends no command for an empty target list", async () => {
    await expect(reapproveInChunks(projectId, [], isCurrent)).resolves.toEqual({
      approved: 0,
      skipped: [],
      failed: [],
      stopped: false,
      unprocessed: 0,
    });
    expect(reapprove).not.toHaveBeenCalled();
  });

  it("keeps the sent chunk's results when the request becomes stale", async () => {
    const targets = targetsOfSize(4097);
    let current = true;
    reapprove.mockImplementationOnce(async ({ targets }) => {
      current = false;
      return allApproved(targets);
    });

    await expect(
      reapproveInChunks(projectId, targets, () => current),
    ).resolves.toEqual({
      approved: 4096,
      skipped: [],
      failed: [],
      stopped: true,
      unprocessed: 1,
    });
    expect(reapprove).toHaveBeenCalledTimes(1);
  });

  it("stops on Native's stopped result and counts only unsent targets", async () => {
    const targets = targetsOfSize(4097);
    reapprove.mockResolvedValueOnce({
      ...allApproved(targets.slice(0, 1)),
      stopped: true,
    });

    await expect(
      reapproveInChunks(projectId, targets, isCurrent),
    ).resolves.toEqual({
      approved: 1,
      skipped: [],
      failed: [],
      stopped: true,
      unprocessed: 1,
    });
    expect(reapprove).toHaveBeenCalledTimes(1);
  });

  it("preserves earlier results and the original error when a later chunk rejects", async () => {
    const targets = targetsOfSize(8193);
    const error = new Error("command failed");
    const failed = [{ proposalId: "p-2", code: "NEX_REAPPROVE_FAILED" }];
    reapprove.mockResolvedValueOnce({
      ...allApproved(targets.slice(3, 4096)),
      skipped: [
        { proposalId: "p-0", reasons: ["already-approved"] },
        { proposalId: "p-1", reasons: ["event-missing", "revision-changed"] },
      ],
      failed,
    });
    reapprove.mockRejectedValueOnce(error);

    const result = await reapproveInChunks(projectId, targets, isCurrent);
    expect(result).toEqual({
      approved: 4094,
      skipped: [
        { proposalId: "p-1", reason: "event-missing" },
        { proposalId: "p-1", reason: "revision-changed" },
      ],
      failed,
      stopped: true,
      unprocessed: 1,
      error,
    });
    expect(result.error).toBe(error);
    expect(reapprove).toHaveBeenCalledTimes(2);
  });
});
