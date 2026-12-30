import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listEventsMock = vi.fn();
vi.mock("@/features/chronicle/api", () => ({
  listEvents: (...args: unknown[]) => listEventsMock(...args),
}));

import {
  registerDeleteConfirmGate,
  requestDeleteConfirm,
} from "./deleteConfirmGate";
import {
  collectDeletedIds,
  countRevealEvents,
  effectiveRevealSceneId,
} from "./deleteRevealCount";
import { useTreeStore } from "./treeStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

describe("deleteConfirmGate", () => {
  beforeEach(() => {
    listEventsMock.mockReset();
  });
  afterEach(() => {
    registerDeleteConfirmGate(async () => true);
  });

  it("rejects when no gate is registered, so nothing is deleted", async () => {
    vi.resetModules();
    const fresh = await import("./deleteConfirmGate");
    await expect(
      fresh.requestDeleteConfirm({ ids: ["a"], projectId: "p" }),
    ).rejects.toBeInstanceOf(fresh.DeleteConfirmGateMissingError);
  });

  it("passes the request to the registered gate and returns its answer", async () => {
    const gate = vi.fn(async () => false);
    registerDeleteConfirmGate(gate);
    await expect(
      requestDeleteConfirm({ ids: ["a"], projectId: "p" }),
    ).resolves.toBe(false);
    expect(gate).toHaveBeenCalledWith({ ids: ["a"], projectId: "p" });
  });

  it("同じ場面 ID でも別作品の確認は独立して扱う", async () => {
    registerDeleteConfirmGate(async ({ projectId }) => projectId === "a");
    const answers = await Promise.all([
      requestDeleteConfirm({ ids: ["scene"], projectId: "a" }),
      requestDeleteConfirm({ ids: ["scene"], projectId: "b" }),
    ]);
    expect(answers).toEqual([true, false]);
  });

  it("開き直す前の確認では同じ作品の同じ場面も削除しない", async () => {
    registerDeleteConfirmGate(async () => true);
    try {
      const request = { ids: ["scene"], projectId: "p" };
      const first = requestDeleteConfirm(request);
      setCurrentWorkspaceIdentity({ path: "test", openRevision: 2 });
      const second = requestDeleteConfirm(request);
      await expect(first).resolves.toBe(false);
      await expect(second).resolves.toBe(true);
    } finally {
      setCurrentWorkspaceIdentity(null);
    }
  });

  it("shares one dialog for the same ids while it is open", async () => {
    let answer: (ok: boolean) => void = () => {};
    const gate = vi.fn(
      () => new Promise<boolean>((resolve) => (answer = resolve)),
    );
    registerDeleteConfirmGate(gate);
    const first = requestDeleteConfirm({ ids: ["b", "a"], projectId: "p" });
    const second = requestDeleteConfirm({ ids: ["a", "b"], projectId: "p" });
    // 受付の後で、ゲートは一度だけ呼ばれる（同期の例外も拒否に変えるため、一度待つ）。
    await Promise.resolve();
    expect(gate).toHaveBeenCalledTimes(1);
    answer(true);
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
  });
});

describe("delete reveal count", () => {
  const nodes = [
    { id: "folder", parentId: null },
    { id: "child", parentId: "folder" },
    { id: "grand", parentId: "child" },
    { id: "other", parentId: null },
  ];

  beforeEach(() => {
    listEventsMock.mockReset();
    useTreeStore.setState({ projectId: "p", nodes: nodes as never });
  });

  it("includes the descendants of a deleted folder", () => {
    expect([...collectDeletedIds(["folder"], nodes)].sort()).toEqual([
      "child",
      "folder",
      "grand",
    ]);
  });

  it("uses the author field first, then the old field", () => {
    expect(
      effectiveRevealSceneId({
        authorRevealSceneId: "a",
        revealSceneId: "b",
      }),
    ).toBe("a");
    expect(
      effectiveRevealSceneId({
        authorRevealSceneId: null,
        revealSceneId: "b",
      }),
    ).toBe("b");
    expect(
      effectiveRevealSceneId({
        authorRevealSceneId: null,
        revealSceneId: null,
      }),
    ).toBeNull();
  });

  it("counts events whose effective reveal scene is inside the deleted set", async () => {
    listEventsMock.mockResolvedValue([
      { id: "e1", authorRevealSceneId: "grand", revealSceneId: null },
      { id: "e2", authorRevealSceneId: null, revealSceneId: "child" },
      { id: "e3", authorRevealSceneId: "other", revealSceneId: "folder" },
      { id: "e4", authorRevealSceneId: null, revealSceneId: null },
    ]);
    await expect(countRevealEvents("p", ["folder"])).resolves.toEqual({
      kind: "count",
      count: 2,
    });
  });

  it("reports zero when no events use the scene", async () => {
    listEventsMock.mockResolvedValue([]);
    await expect(countRevealEvents("p", ["folder"])).resolves.toEqual({
      kind: "count",
      count: 0,
    });
  });

  it("counts from the tree read after the events, not the one before the wait", async () => {
    let finish: (value: unknown[]) => void = () => {};
    listEventsMock.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = countRevealEvents("p", ["folder"]);
    // 年表を待っている間に、フォルダの下へ場面が入る。
    useTreeStore.setState({
      nodes: [...nodes, { id: "added", parentId: "folder" }] as never,
    });
    finish([{ id: "e1", authorRevealSceneId: "added", revealSceneId: null }]);
    await expect(pending).resolves.toEqual({ kind: "count", count: 1 });
  });

  it("returns null when the project changes while the events are read", async () => {
    let finish: (value: unknown[]) => void = () => {};
    listEventsMock.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = countRevealEvents("p", ["folder"]);
    useTreeStore.setState({ projectId: "other" });
    finish([]);
    await expect(pending).resolves.toBeNull();
  });

  it("reports unknown when the events cannot be read", async () => {
    listEventsMock.mockRejectedValue(new Error("read failed"));
    await expect(countRevealEvents("p", ["folder"])).resolves.toEqual({
      kind: "unknown",
    });
  });
});

describe("deleteConfirmGate pending cleanup", () => {
  it("clears the pending key after the gate throws, so the next request opens a new dialog", async () => {
    const throwing = vi.fn(() => {
      throw new Error("render failed");
    });
    registerDeleteConfirmGate(throwing);
    await expect(
      requestDeleteConfirm({ ids: ["p1"], projectId: "p" }),
    ).rejects.toThrow("render failed");

    const next = vi.fn(async () => true);
    registerDeleteConfirmGate(next);
    await expect(
      requestDeleteConfirm({ ids: ["p1"], projectId: "p" }),
    ).resolves.toBe(true);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("clears the pending key after a rejected gate result", async () => {
    registerDeleteConfirmGate(async () => {
      throw new Error("dialog failed");
    });
    await expect(
      requestDeleteConfirm({ ids: ["p2"], projectId: "p" }),
    ).rejects.toThrow("dialog failed");

    registerDeleteConfirmGate(async () => false);
    await expect(
      requestDeleteConfirm({ ids: ["p2"], projectId: "p" }),
    ).resolves.toBe(false);
  });
});
