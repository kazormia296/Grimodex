import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectQuiescenceProviderRecovery,
  discardQuiescenceProviders,
  flushQuiescenceProviderStage,
  QuiescenceProviderStageError,
} from "@/lib/quiescenceProviders";
import {
  _resetPendingSynopsisSavesForTests,
  cancelPendingSynopsisSave,
  flushPendingSynopsisSaves,
  flushPendingSynopsisSavesForNode,
  hasPendingSynopsisSaveForNode,
  holdClosedSynopsisFailures,
  schedulePendingSynopsisSave,
  settleAndHoldClosedSynopses,
  INTENT_SAVE_KEY,
  subscribePendingSynopsisSaves,
} from "./pendingSynopsisSaves";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function expectProviderFailure(
  rejection: unknown,
  providerId: string,
  message: string,
): void {
  expect(rejection).toBeInstanceOf(QuiescenceProviderStageError);
  const stageError = rejection as QuiescenceProviderStageError;
  const providerFailure = stageError.providerFailures.find(
    (failure) => failure.providerId === providerId,
  );
  expect(providerFailure).toBeDefined();
  expect(providerFailure?.originalError).toMatchObject({ message });
  expect((providerFailure?.originalError as AggregateError).errors).toEqual([
    expect.objectContaining({ message }),
  ]);
}

beforeEach(() => {
  vi.useFakeTimers();
  _resetPendingSynopsisSavesForTests();
});

afterEach(() => {
  _resetPendingSynopsisSavesForTests();
  vi.useRealTimers();
});

describe("pending synopsis saves", () => {
  it("debounces for one second and coalesces to the latest value", async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    const owner = Symbol("editor");

    schedulePendingSynopsisSave({
      key: "tree-synopsis\u0000scene-1",
      owner,
      value: "Old value",
      persist,
    });
    schedulePendingSynopsisSave({
      key: "tree-synopsis\u0000scene-1",
      owner,
      value: "Latest value",
      persist,
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(persist).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith("Latest value");
  });

  it("forces a pending debounce immediately and waits for the real write", async () => {
    const write = deferred<void>();
    const persist = vi.fn().mockReturnValue(write.promise);

    schedulePendingSynopsisSave({
      key: "tree-synopsis\u0000scene-1",
      owner: Symbol("editor"),
      value: "Latest value",
      persist,
    });

    let settled = false;
    const flush = flushQuiescenceProviderStage("scoped-mutations").then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
    expect(settled).toBe(false);

    write.resolve();
    await flush;
    expect(settled).toBe(true);
  });

  it("serializes one node and drains only its latest queued value", async () => {
    const firstWrite = deferred<void>();
    let activeWrites = 0;
    let maximumActiveWrites = 0;
    const persist = vi
      .fn<(value: string) => Promise<void>>()
      .mockImplementationOnce(async () => {
        activeWrites += 1;
        maximumActiveWrites = Math.max(maximumActiveWrites, activeWrites);
        await firstWrite.promise;
        activeWrites -= 1;
      })
      .mockImplementationOnce(async () => {
        activeWrites += 1;
        maximumActiveWrites = Math.max(maximumActiveWrites, activeWrites);
        activeWrites -= 1;
      });
    const owner = Symbol("editor");
    const key = "tree-synopsis\u0000scene-1";

    schedulePendingSynopsisSave({
      key,
      owner,
      value: "First value",
      persist,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(persist).toHaveBeenCalledTimes(1);

    schedulePendingSynopsisSave({
      key,
      owner,
      value: "Intermediate value",
      persist,
    });
    schedulePendingSynopsisSave({
      key,
      owner,
      value: "Latest value",
      persist,
    });
    const flush = flushPendingSynopsisSaves();
    await Promise.resolve();
    expect(persist).toHaveBeenCalledTimes(1);

    firstWrite.resolve();
    await flush;

    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist.mock.calls.map(([value]) => value)).toEqual([
      "First value",
      "Latest value",
    ]);
    expect(maximumActiveWrites).toBe(1);
  });

  it("propagates persistence errors through strict quiescence", async () => {
    const persist = vi.fn().mockRejectedValue(new Error("synopsis disk full"));
    schedulePendingSynopsisSave({
      key: "tree-synopsis\u0000scene-1",
      owner: Symbol("editor"),
      value: "Unsaved value",
      persist,
    });

    const rejection = await flushQuiescenceProviderStage(
      "scoped-mutations",
    ).catch((error: unknown) => error);
    expectProviderFailure(
      rejection,
      "inline-synopsis-saves",
      "synopsis disk full",
    );

    expect(collectQuiescenceProviderRecovery()).toContainEqual({
      kind: "inline-synopsis",
      documentKey: "tree-synopsis\u0000scene-1",
      value: "Unsaved value",
    });
  });

  it("does not persist an owner-cancelled pending edit", async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    const owner = Symbol("editor");
    const key = "tree-synopsis\u0000scene-1";
    schedulePendingSynopsisSave({
      key,
      owner,
      value: "Cancelled value",
      persist,
    });

    cancelPendingSynopsisSave(key, owner);
    await flushPendingSynopsisSaves();
    await vi.runAllTimersAsync();

    expect(persist).not.toHaveBeenCalled();
  });
});

describe("the pending-save probe (CB-3 declaration guard)", () => {
  it("is true from scheduling until the save has finished, for that node only", async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    const changes = vi.fn();
    const unsubscribe = subscribePendingSynopsisSaves(changes);
    expect(hasPendingSynopsisSaveForNode("scene-1")).toBe(false);

    schedulePendingSynopsisSave({
      key: "map-scene-synopsis\u0000scene-1",
      owner: Symbol("editor"),
      value: "text",
      persist,
    });
    expect(hasPendingSynopsisSaveForNode("scene-1")).toBe(true);
    expect(hasPendingSynopsisSaveForNode("scene-2")).toBe(false);
    expect(changes).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(hasPendingSynopsisSaveForNode("scene-1")).toBe(false);
    expect(changes.mock.calls.length).toBeGreaterThanOrEqual(2);

    unsubscribe();
    const seen = changes.mock.calls.length;
    schedulePendingSynopsisSave({
      key: "tree-synopsis\u0000scene-1",
      owner: Symbol("editor"),
      value: "again",
      persist,
    });
    expect(changes).toHaveBeenCalledTimes(seen);
  });

  it("stays true after a failed save and false once the edit is cancelled", async () => {
    const owner = Symbol("editor");
    const persist = vi.fn().mockRejectedValue(new Error("disk"));
    schedulePendingSynopsisSave({
      key: "tree-synopsis\u0000scene-1",
      owner,
      value: "text",
      persist,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(hasPendingSynopsisSaveForNode("scene-1")).toBe(true);
    cancelPendingSynopsisSave("tree-synopsis\u0000scene-1", owner);
    expect(hasPendingSynopsisSaveForNode("scene-1")).toBe(false);
  });

  it("1 つの項目の待ちを、どの欄の分も書き終え、失敗した欄があれば伝える", async () => {
    const write = (key: string, persist: (value: string) => Promise<void>) =>
      schedulePendingSynopsisSave({
        key,
        owner: Symbol(key),
        value: key,
        persist,
      });
    const saved = vi.fn().mockResolvedValue(undefined);
    const other = vi.fn().mockResolvedValue(undefined);
    write("custom-inline-synopsis\u0000scene-1", () =>
      Promise.reject(new Error("disk")),
    );
    write("tree-synopsis\u0000scene-1", saved);
    write("tree-synopsis\u0000scene-2", other);
    await expect(flushPendingSynopsisSavesForNode("scene-1")).rejects.toThrow(
      "disk",
    );
    expect(saved).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
    expect(hasPendingSynopsisSaveForNode("scene-2")).toBe(true);
  });

  describe("閉じた欄で保存できなかった入力", () => {
    const fail = (key: string, open = false, value = "古い入力") => {
      const persist = vi.fn().mockRejectedValue(new Error("disk"));
      schedulePendingSynopsisSave({
        key,
        owner: Symbol(key),
        value,
        persist,
        isOpen: () => open,
      });
      return persist;
    };
    const entry = (documentKey: string, value = "古い入力") => ({
      kind: "inline-synopsis",
      documentKey,
      value,
    });
    const settle = () => vi.advanceTimersByTimeAsync(1000);

    it("新しい値を書けた時は、同じ欄の分だけを、書かずに持つ", async () => {
      const pending = hasPendingSynopsisSaveForNode;
      const key = "tree-synopsis\u0000closed";
      const persist = fail(key);
      fail("tree-synopsis\u0000open", true);
      fail(`${INTENT_SAVE_KEY}\u0000intent`);
      await settle();
      for (const id of ["closed", "open", "intent"])
        holdClosedSynopsisFailures(id, "synopsis", "新しい値");
      expect(["closed", "open", "intent"].map(pending)).toEqual([
        false,
        true,
        true,
      ]);
      holdClosedSynopsisFailures("intent", "intent", "新しい値");
      expect(pending("intent")).toBe(false);

      await expect(flushPendingSynopsisSaves()).rejects.toThrow();
      expect(persist).toHaveBeenCalledOnce();
      expect(collectQuiescenceProviderRecovery()).toEqual(
        expect.arrayContaining([
          entry(key),
          entry(`${INTENT_SAVE_KEY}\u0000intent`),
        ]),
      );
    });

    it("欄に新しく打っても持ち続け、同じ文を書けた時か破棄で外す", async () => {
      const key = "tree-synopsis\u0000s1";
      const type = (value: string) =>
        schedulePendingSynopsisSave({
          key,
          owner: Symbol("次の欄"),
          value,
          persist: vi.fn().mockResolvedValue(undefined),
          isOpen: () => true,
        });
      fail(key);
      await settle();
      type("次の入力");
      await settle();
      expect(collectQuiescenceProviderRecovery()).toEqual([entry(key)]);
      holdClosedSynopsisFailures("s1", "synopsis", "次の入力");
      await expect(flushPendingSynopsisSaves()).rejects.toThrow();
      holdClosedSynopsisFailures("s1", "synopsis", "古い入力");
      await expect(flushPendingSynopsisSaves()).resolves.toBeUndefined();

      fail(key);
      await settle();
      holdClosedSynopsisFailures("s1");
      discardQuiescenceProviders();
      await expect(flushPendingSynopsisSaves()).resolves.toBeUndefined();
    });

    it("走っている途中の保存の終わりを待ってから持つ", async () => {
      let reject!: (error: Error) => void;
      const key = "tree-synopsis\u0000s1";
      schedulePendingSynopsisSave({
        key,
        owner: Symbol("欄"),
        value: "古い入力",
        persist: () =>
          new Promise<void>((_resolve, onReject) => {
            reject = onReject;
          }),
        isOpen: () => false,
      });
      await settle();
      const held = vi.fn();
      const waiting = settleAndHoldClosedSynopses("s1").then(held);
      await vi.advanceTimersByTimeAsync(0);
      expect(held).not.toHaveBeenCalled();
      reject(new Error("disk"));
      await waiting;
      expect(hasPendingSynopsisSaveForNode("s1")).toBe(false);
      expect(collectQuiescenceProviderRecovery()).toEqual([entry(key)]);
    });
  });

  it("does not let a throwing observer disturb the save", async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    const unsubscribe = subscribePendingSynopsisSaves(() => {
      throw new Error("observer");
    });
    schedulePendingSynopsisSave({
      key: "tree-synopsis\u0000scene-1",
      owner: Symbol("editor"),
      value: "text",
      persist,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(persist).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});
