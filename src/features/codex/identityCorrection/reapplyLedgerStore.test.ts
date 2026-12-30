import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  captureReapplyScope,
  useReapplyLedgerStore,
  workspaceKey,
  type PendingReapply,
} from "./reapplyLedgerStore";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  add: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("./pendingReapply", () => ({
  listPendingReapply: mocks.list,
  addPendingReapply: mocks.add,
  removePendingReapply: mocks.remove,
}));

const state = () => useReapplyLedgerStore.getState();
const key = workspaceKey("p1", "/a");

describe("reapplyLedgerStore", () => {
  beforeEach(() => {
    setCurrentWorkspaceIdentity({ path: "/a", openRevision: 1 });
    useReapplyLedgerStore.setState(useReapplyLedgerStore.getInitialState());
    mocks.list.mockReset().mockResolvedValue([]);
    mocks.add.mockReset().mockResolvedValue(undefined);
    mocks.remove.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => setCurrentWorkspaceIdentity(null));

  it("作品設定から 1 回だけ読み、同時に呼んでも読みは 1 回で、読んだ後は読み直さない", async () => {
    mocks.list.mockResolvedValue([{ id: "rev-1", kind: "retire" }]);
    await Promise.all([state().hydrate("p1"), state().hydrate("p1")]);
    setCurrentWorkspaceIdentity({ path: "/a", openRevision: 2 });
    await state().hydrate("p1");
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(state().pending[key]).toEqual([{ id: "rev-1", kind: "retire" }]);
  });

  it("A の読みを待たず B を読み、開き直した A には古い応答を使わない", async () => {
    let finish: (entries: PendingReapply[]) => void = () => {};
    const a = [{ id: "a", kind: "retire" }];
    const b = [{ id: "b", kind: "learn" }];
    mocks.list
      .mockReturnValueOnce(
        new Promise<PendingReapply[]>((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce(b)
      .mockResolvedValueOnce(a);
    const scope = captureReapplyScope("p1")!;
    const first = state().hydrate("p1");
    setCurrentWorkspaceIdentity({ path: "/b", openRevision: 1 });
    const other = state().hydrate("p1");
    expect(mocks.list).toHaveBeenCalledTimes(2);
    await other;
    await state().add(scope, "late-a", "retire");
    setCurrentWorkspaceIdentity({ path: "/a", openRevision: 2 });
    const reopened = state().hydrate("p1");
    finish([{ id: "old", kind: "learn" }]);
    await Promise.all([first, reopened]);
    expect(state().pending).toEqual({
      [key]: [...a, { id: "late-a", kind: "retire" }],
      [workspaceKey("p1", "/b")]: b,
    });
  });

  it("読む間に足された ID を消さず、同じ ID は 1 つにする", async () => {
    let resolveList: (ids: PendingReapply[]) => void = () => {};
    mocks.list.mockReturnValue(
      new Promise<PendingReapply[]>((resolve) => {
        resolveList = resolve;
      }),
    );
    const hydrating = state().hydrate("p1");
    await state().add(captureReapplyScope("p1")!, "rev-new", "retire");
    resolveList([
      { id: "rev-old", kind: "retire" },
      { id: "rev-new", kind: "retire" },
    ]);
    await hydrating;
    expect(state().pending[key]).toEqual([
      { id: "rev-old", kind: "retire" },
      { id: "rev-new", kind: "retire" },
    ]);
  });

  it("読めなくても空として続ける", async () => {
    mocks.list.mockRejectedValue(new Error("disk"));
    await state().hydrate("p1");
    expect(state().pending[key]).toEqual([]);
  });

  it("作品設定に書けなくても、このアプリの間は覚えている", async () => {
    mocks.add.mockRejectedValue(new Error("disk"));
    mocks.remove.mockRejectedValue(new Error("disk"));
    const scope = captureReapplyScope("p1")!;
    await state().add(scope, "rev-1", "retire");
    expect(state().pending[key]).toEqual([{ id: "rev-1", kind: "retire" }]);
    await state().remove(scope, "rev-1");
    expect(state().pending[key]).toEqual([]);
  });

  it("覚えるの分も、種類つきで作品設定に書き、消す時も作品設定から消す", async () => {
    const scope = captureReapplyScope("p1")!;
    await state().add(scope, "rev-learn", "learn");
    expect(state().pending[key]).toEqual([{ id: "rev-learn", kind: "learn" }]);
    expect(mocks.add).toHaveBeenCalledWith("p1", "rev-learn", "learn");
    await state().remove(scope, "rev-learn");
    expect(state().pending[key]).toEqual([]);
    expect(mocks.remove).toHaveBeenCalledWith("p1", "rev-learn");
  });

  it("撤回と覚えるが混ざっても、それぞれの種類のまま読み直せる", async () => {
    mocks.list.mockResolvedValue([
      { id: "rev-a", kind: "retire" },
      { id: "rev-b", kind: "learn" },
    ]);
    await state().hydrate("p1");
    expect(state().pending[key]).toEqual([
      { id: "rev-a", kind: "retire" },
      { id: "rev-b", kind: "learn" },
    ]);
  });

  it("実行中の印は作品ごとで、別の作品に影響しない", () => {
    const other = workspaceKey("p2", "/a");
    state().setBusy(key, true);
    expect(state().busy).toEqual({ [key]: true });
    state().setBusy(key, false);
    state().setBusy(other, true);
    expect(state().busy).toEqual({ [key]: false, [other]: true });
  });

  it("同じ作品と版の ID でも実行中と見送りの印を作業場ごとに保つ", async () => {
    const a = captureReapplyScope("p1")!;
    state().setBusy(a.key, true);
    setCurrentWorkspaceIdentity({ path: "/b", openRevision: 1 });
    const b = captureReapplyScope("p1")!;
    expect(state().busy[b.key]).toBeFalsy();
    state().setBusy(b.key, true);
    await state().add(a, "rev", "retire");
    expect(mocks.add).not.toHaveBeenCalled();
    state().setBusy(a.key, false);
    expect(state().busy[b.key]).toBe(true);
    await state().add(b, "rev", "retire");
    state().markFailed(b.key, "rev");
    expect(state().deferred[b.key]?.has("rev")).toBe(false);
    expect(state().deferred[a.key]?.has("rev")).toBe(true);
  });
});
