import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  order: [] as string[],
  prune: vi.fn(),
  load: vi.fn(),
}));

vi.mock("./api", () => ({ pruneTrashItems: h.prune }));
vi.mock("./trashBinStore", () => ({
  useTrashBinStore: { getState: () => ({ loadItems: h.load }) },
}));

import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { useSettingsStore } from "@/features/settings/settingsStore";
import {
  loadTrashForProject,
  pruneExpiredTrash,
  scheduledTrashPrune,
} from "./retention";

function settings(over: { days?: string; projectId?: string } = {}): void {
  useSettingsStore.setState({
    isLoaded: true,
    projectId: over.projectId ?? "p1",
    cache:
      over.days === undefined ? {} : { "trashBin.retentionDays": over.days },
  });
}

beforeEach(() => {
  _resetQuiescenceLeasesForTests();
  vi.clearAllMocks();
  h.order.length = 0;
  h.prune.mockImplementation(async () => {
    h.order.push("prune");
    return 0;
  });
  h.load.mockImplementation(async () => {
    h.order.push("load");
  });
  settings();
});

describe("pruneExpiredTrash", () => {
  it.each([
    [undefined, 60],
    ["30", 30],
    ["-1", 365_000],
    ["0", 60],
  ])("retention setting %s prunes with %i days", async (days, expected) => {
    settings({ days });
    await pruneExpiredTrash("p1");
    expect(h.prune).toHaveBeenCalledWith("p1", expected, 10_500);
  });

  it("deletes nothing until the settings of that project are loaded", async () => {
    useSettingsStore.setState({ isLoaded: false });
    await pruneExpiredTrash("p1");
    settings({ projectId: "other", days: "-1" });
    await pruneExpiredTrash("p1");
    expect(h.prune).not.toHaveBeenCalled();
  });
});

describe("loadTrashForProject", () => {
  // 作品を開く処理は lease を持ち、その中でこの関数を待つ。
  function openingProject() {
    const lease = acquireQuiescenceLease("project-load");
    lease.openTargetReadPhase();
    return lease;
  }

  it("reads the list during the open and prunes once writes are admitted", async () => {
    const lease = openingProject();
    await loadTrashForProject("p1");
    expect(h.order).toEqual(["load"]);

    lease.release();
    await scheduledTrashPrune();
    expect(h.order).toEqual(["load", "prune", "load"]);
    expect(h.prune).toHaveBeenCalledWith("p1", 60, 10_500);
  });

  it("deletes nothing when another Project is open by then", async () => {
    const lease = openingProject();
    await loadTrashForProject("p1");
    settings({ projectId: "p2" });

    lease.release();
    await scheduledTrashPrune();
    expect(h.prune).not.toHaveBeenCalled();
  });

  it("keeps the list when the prune fails", async () => {
    h.prune.mockRejectedValueOnce(new Error("refused"));
    await loadTrashForProject("p1");
    await expect(scheduledTrashPrune()).resolves.toBeUndefined();
    expect(h.load).toHaveBeenCalledWith("p1");
  });

  it("leaves a failed read to the caller", async () => {
    h.load.mockRejectedValueOnce(new Error("unreadable"));
    await expect(loadTrashForProject("p1")).rejects.toThrow("unreadable");
    await scheduledTrashPrune();
  });
});
