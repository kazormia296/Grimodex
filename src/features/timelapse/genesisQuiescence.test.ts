import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetQuiescenceLeasesForTests,
  canScheduleQuiescenceMutation,
  isQuiescenceLeaseActive,
  type QuiescenceLeaseReason,
} from "@/application/lifecycle/quiescenceLease";
import { registerActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  _resetTimelapseGenesisBarriersForTests,
  beginTimelapseGenesisBarrier,
  registerTimelapseGenesisRetry,
} from "./genesisBarrier";
import { acquireQuiescenceLeaseAfterTimelapseGenesis } from "./genesisQuiescence";

const REASONS: QuiescenceLeaseReason[] = [
  "project-load",
  "workspace-open",
  "workspace-restore",
  "data-delete",
  "window-close",
  "audit-export",
  "narrative-snapshot",
];

beforeEach(() => {
  _resetQuiescenceLeasesForTests();
  _resetTimelapseGenesisBarriersForTests();
  publishCurrentProjectId("project-1");
});

afterEach(() => {
  registerActiveTurnStopper({ isActive: () => false, stop: vi.fn() });
  publishCurrentProjectId(null);
});

describe("genesis-safe production quiescence entry", () => {
  it.each(REASONS)(
    "keeps Native reads open until slow genesis settles for %s",
    async (reason) => {
      const genesis = beginTimelapseGenesisBarrier("project-1");
      const leasePromise = acquireQuiescenceLeaseAfterTimelapseGenesis(reason);

      // 切替の枠は、残りの保存を流してから予約を閉じる。
      await vi.waitFor(() =>
        expect(canScheduleQuiescenceMutation()).toBe(false),
      );
      expect(isQuiescenceLeaseActive(reason)).toBe(false);

      genesis.complete();
      const lease = await leasePromise;
      expect(isQuiescenceLeaseActive(reason)).toBe(true);
      lease.release();
    },
  );

  it.each(REASONS.filter((reason) => reason !== "audit-export"))(
    "裏の回があれば取消しや静止の準備の前に %s を断る",
    async (reason) => {
      const cancelPendingRetry = vi.fn();
      registerActiveTurnStopper({
        isActive: () => true,
        scope: () => ({ sessionId: "b", generation: 1, hasOtherTurn: true }),
        cancelPendingRetry,
        stop: vi.fn(),
      });
      const attempt = acquireQuiescenceLeaseAfterTimelapseGenesis(reason);
      expect(cancelPendingRetry).not.toHaveBeenCalled();
      expect(canScheduleQuiescenceMutation()).toBe(true);
      await expect(attempt).rejects.toThrow();
      expect(isQuiescenceLeaseActive()).toBe(false);
    },
  );

  it("静止の準備中に送信の世代が進んだら取得前に断る", async () => {
    let generation = 1;
    registerActiveTurnStopper({
      isActive: () => true,
      scope: () => ({ sessionId: "a", generation, hasOtherTurn: false }),
      stop: vi.fn(),
    });
    const genesis = beginTimelapseGenesisBarrier("project-1");
    const attempt = acquireQuiescenceLeaseAfterTimelapseGenesis("window-close");
    generation++;
    genesis.complete();
    await expect(attempt).rejects.toThrow();
    expect(isQuiescenceLeaseActive()).toBe(false);
    expect(canScheduleQuiescenceMutation()).toBe(true);
  });

  it("retries a failed current genesis before acquiring the lease", async () => {
    const failed = beginTimelapseGenesisBarrier("project-1");
    failed.fail(new Error("read cancelled"));
    const retry = vi.fn(async () => {
      const next = beginTimelapseGenesisBarrier("project-1");
      next.complete();
    });
    const unregister = registerTimelapseGenesisRetry(
      retry,
      () => import("@/features/timelapse/recorder"),
    );

    const lease =
      await acquireQuiescenceLeaseAfterTimelapseGenesis("audit-export");
    expect(retry).toHaveBeenCalledOnce();
    lease.release();
    unregister();
  });
});
