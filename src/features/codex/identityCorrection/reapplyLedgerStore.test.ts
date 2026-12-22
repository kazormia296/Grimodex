import { beforeEach, describe, expect, it, vi } from "vitest";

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

import { useReapplyLedgerStore } from "./reapplyLedgerStore";

const state = () => useReapplyLedgerStore.getState();

describe("reapplyLedgerStore", () => {
  beforeEach(() => {
    useReapplyLedgerStore.setState({ busy: {}, pending: {} });
    mocks.list.mockReset().mockResolvedValue([]);
    mocks.add.mockReset().mockResolvedValue(undefined);
    mocks.remove.mockReset().mockResolvedValue(undefined);
  });

  it("作品設定から 1 回だけ読み、同時に呼んでも読みは 1 回で、読んだ後は読み直さない", async () => {
    mocks.list.mockResolvedValue([{ id: "rev-1", kind: "retire" }]);
    await Promise.all([state().hydrate("p1"), state().hydrate("p1")]);
    await state().hydrate("p1");
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(state().pending.p1).toEqual([{ id: "rev-1", kind: "retire" }]);
  });

  it("読む間に足された ID を消さず、同じ ID は 1 つにする", async () => {
    type Stored = { id: string; kind: "retire" | "learn" }[];
    let resolveList: (ids: Stored) => void = () => {};
    mocks.list.mockReturnValue(
      new Promise<Stored>((resolve) => {
        resolveList = resolve;
      }),
    );
    const hydrating = state().hydrate("p1");
    await state().add("p1", "rev-new", "retire");
    resolveList([
      { id: "rev-old", kind: "retire" },
      { id: "rev-new", kind: "retire" },
    ]);
    await hydrating;
    expect(state().pending.p1).toEqual([
      { id: "rev-old", kind: "retire" },
      { id: "rev-new", kind: "retire" },
    ]);
  });

  it("読めなくても空として続ける", async () => {
    mocks.list.mockRejectedValue(new Error("disk"));
    await state().hydrate("p1");
    expect(state().pending.p1).toEqual([]);
  });

  it("作品設定に書けなくても、このアプリの間は覚えている", async () => {
    mocks.add.mockRejectedValue(new Error("disk"));
    mocks.remove.mockRejectedValue(new Error("disk"));
    await state().add("p1", "rev-1", "retire");
    expect(state().pending.p1).toEqual([{ id: "rev-1", kind: "retire" }]);
    await state().remove("p1", "rev-1");
    expect(state().pending.p1).toEqual([]);
  });

  it("覚えるの分も、種類つきで作品設定に書き、消す時も作品設定から消す", async () => {
    await state().add("p1", "rev-learn", "learn");
    expect(state().pending.p1).toEqual([{ id: "rev-learn", kind: "learn" }]);
    expect(mocks.add).toHaveBeenCalledWith("p1", "rev-learn", "learn");
    await state().remove("p1", "rev-learn");
    expect(state().pending.p1).toEqual([]);
    expect(mocks.remove).toHaveBeenCalledWith("p1", "rev-learn");
  });

  it("撤回と覚えるが混ざっても、それぞれの種類のまま読み直せる", async () => {
    mocks.list.mockResolvedValue([
      { id: "rev-a", kind: "retire" },
      { id: "rev-b", kind: "learn" },
    ]);
    await state().hydrate("p1");
    expect(state().pending.p1).toEqual([
      { id: "rev-a", kind: "retire" },
      { id: "rev-b", kind: "learn" },
    ]);
  });

  it("実行中の印は作品ごとで、別の作品に影響しない", () => {
    state().setBusy("p1", true);
    expect(state().busy).toEqual({ p1: true });
    state().setBusy("p1", false);
    state().setBusy("p2", true);
    expect(state().busy).toEqual({ p1: false, p2: true });
  });
});
