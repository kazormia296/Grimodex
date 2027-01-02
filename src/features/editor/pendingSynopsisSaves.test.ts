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
  hasOpenHeldSynopsisForNode,
  hasOwnHeldSynopsis,
  hasPendingSynopsisSaveForNode,
  holdClosedSynopsisFailures,
  resumeOwnHeldSynopsis,
  schedulePendingSynopsisSave,
  settleAndHoldClosedSynopses,
  unsavedSynopsisOf,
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

    const KEY = "tree-synopsis\u0000s1";
    const conflict = new Error("TREE_NODE_VERSION_MISMATCH: version conflict");
    /** 欄 1 つ。`close` で画面から無くなる。 */
    const openField = (base: string | null = "元の値") => {
      const owner = Symbol("欄");
      const persist = vi.fn((..._args: unknown[]) => Promise.resolve());
      const onError = vi.fn();
      let open = true;
      const type = (value: string, shown?: string) =>
        schedulePendingSynopsisSave({
          key: KEY,
          owner,
          value,
          persist,
          onError,
          isOpen: () => open,
          base,
          shown,
        });
      const cancel = () => cancelPendingSynopsisSave(KEY, owner);
      const close = () => void (open = false);
      return { type, cancel, persist, onError, close };
    };
    const kept = () => collectQuiescenceProviderRecovery();

    it.each([
      ["保存の途中", 1000],
      ["保存の前", 0],
    ])(
      "閉じた欄の%sに別の欄で打った時、書けなかった前の入力を持ち、知らせは 1 回にする",
      async (_when, wait) => {
        const first = openField();
        const next = openField();
        let reject!: (error: Error) => void;
        first.persist.mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, onReject) => {
              reject = onReject;
            }),
        );
        first.type("前の入力");
        await vi.advanceTimersByTimeAsync(wait);
        first.close();
        next.type("次の入力");
        reject?.(new Error("disk"));
        await settle();
        expect(next.persist.mock.calls).toEqual([["次の入力"]]);
        expect(kept()).toEqual([entry(KEY, "前の入力")]);
        expect(first.onError).toHaveBeenCalledOnce();
        expect(next.onError).not.toHaveBeenCalled();
      },
    );

    it.each(["終わる", "失敗する"])(
      "閉じた欄の保存の途中に、その入力を見せた欄で打つと、保存が%s時も持たずに替える",
      async (how) => {
        const first = openField();
        const next = openField();
        let finish!: () => void;
        first.persist.mockReturnValueOnce(
          new Promise<void>((resolve, reject) => {
            finish =
              how === "終わる" ? resolve : () => reject(new Error("disk"));
          }),
        );
        first.type("前の入力");
        await settle();
        expect(unsavedSynopsisOf(KEY, "元の値")).toBeUndefined();
        first.close();
        expect(unsavedSynopsisOf(KEY, "元の値")).toBe("前の入力");
        expect(unsavedSynopsisOf(KEY, "ほかの値")).toBeUndefined();
        next.type("前の入力の続き", "前の入力");
        finish();
        await expect(flushPendingSynopsisSaves()).resolves.toBeUndefined();
        expect(next.persist.mock.calls).toEqual([["前の入力の続き"]]);
        expect(kept()).toEqual([]);
        expect(first.onError).not.toHaveBeenCalled();
      },
    );

    it("同じ場面の欄が 2 つ開いている時、片方の失敗を、もう片方の入力で捨てない", async () => {
      const first = openField();
      const second = openField();
      first.persist.mockRejectedValue(new Error("disk"));
      first.type("一つめの欄");
      await settle();
      second.type("二つめの欄");
      await settle();
      expect(second.persist.mock.calls).toEqual([["二つめの欄"]]);
      expect(kept()).toEqual([entry(KEY, "一つめの欄")]);
      // 文が見えている欄で続けて打った時は、その入力に替わる。
      first.persist.mockResolvedValue(undefined);
      first.type("一つめの欄の続き");
      await expect(flushPendingSynopsisSaves()).resolves.toBeUndefined();
      expect(kept()).toEqual([]);
    });

    it.each(["前", "途中", "失敗した後"])(
      "見せた入力の続きを、保存の%sに取り消すと、見せた入力をまた保存待ちにする",
      async (when) => {
        const first = openField();
        const next = openField();
        first.persist.mockRejectedValueOnce(new Error("disk"));
        first.type("前の入力");
        await settle();
        first.close();
        let reject!: (error: Error) => void;
        next.persist.mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, onReject) => {
              reject = onReject;
            }),
        );
        next.type("前の入力の続き", "前の入力");
        if (when !== "前") await vi.advanceTimersByTimeAsync(1000);
        if (when === "途中") next.cancel();
        reject?.(new Error("disk"));
        await vi.advanceTimersByTimeAsync(0);
        if (when !== "途中") next.cancel();
        expect(unsavedSynopsisOf(KEY, "元の値")).toBe("前の入力");
        expect(kept()).toEqual([entry(KEY, "前の入力")]);
        await expect(flushPendingSynopsisSaves()).resolves.toBeUndefined();
        expect(first.persist.mock.calls.at(-1)).toEqual([
          "前の入力",
          { expected: "元の値" },
        ]);
        expect(kept()).toEqual([]);
      },
    );

    it("保存の途中の入力を見せた欄で続きを打ち、保存が失敗した後に取り消すと、その入力を持つ", async () => {
      const first = openField();
      const next = openField();
      let reject!: (error: Error) => void;
      first.persist.mockReturnValueOnce(
        new Promise<void>((_resolve, onReject) => {
          reject = onReject;
        }),
      );
      first.type("前の入力");
      await vi.advanceTimersByTimeAsync(1000);
      first.close();
      next.type("前の入力の続き", "前の入力");
      reject(new Error("disk"));
      await vi.advanceTimersByTimeAsync(0);
      expect(first.onError).not.toHaveBeenCalled();
      next.cancel();
      expect(kept()).toEqual([entry(KEY, "前の入力")]);
      expect(first.onError).toHaveBeenCalledOnce();
    });

    /** 次の保存を、結果を決めるまで途中にする。 */
    const holdSave = (field: ReturnType<typeof openField>) => {
      let finish!: (error?: Error) => void;
      field.persist.mockImplementationOnce(
        () =>
          new Promise<void>((resolve, reject) => {
            finish = (error) => (error ? reject(error) : resolve());
          }),
      );
      return async (error?: Error) => {
        finish(error);
        await vi.advanceTimersByTimeAsync(0);
      };
    };
    const disk = new Error("disk");

    it.each([
      ["成功", undefined, ["前の入力"]],
      ["失敗", disk, ["前の入力", "ほかの欄の入力"]],
    ] as const)(
      "ほかの欄の保存の途中に取り消すと、その保存が%sしても、見せた入力を持つ",
      async (_how, result, left) => {
        const [first, next, third] = [openField(), openField(), openField()];
        first.persist.mockRejectedValueOnce(disk);
        first.type("前の入力");
        await settle();
        first.close();
        next.persist.mockRejectedValueOnce(disk);
        next.type("前の入力の続き", "前の入力");
        await settle();
        const finish = holdSave(third);
        third.type("ほかの欄の入力");
        await settle();
        next.cancel();
        await finish(result);
        expect(kept()).toEqual(left.map((value) => entry(KEY, value)));
        expect(first.onError).toHaveBeenCalledOnce();
      },
    );

    it.each([
      ["見せた入力を持つ", "前の入力の続き", ["前の入力"]],
      ["書けた入力と同じ文は持たない", "前の入力", []],
    ])(
      "保存の途中に取り消し、その保存が成功した時も、%s",
      async (_result, typed, left) => {
        const [first, next] = [openField(), openField()];
        first.persist.mockRejectedValueOnce(disk);
        first.type("前の入力");
        await settle();
        first.close();
        const finish = holdSave(next);
        next.type(typed, "前の入力");
        await settle();
        next.cancel();
        await finish();
        expect(kept()).toEqual(left.map((value) => entry(KEY, value)));
        expect(first.onError).toHaveBeenCalledOnce();
      },
    );

    it("取り消して待ちに入れた入力は、打った欄が開いていても、ほかの欄で書いた値を置き換えず、繰り返さない", async () => {
      const [first, next, third] = [openField(), openField(), openField()];
      first.persist.mockRejectedValueOnce(disk);
      first.type("前の入力");
      await settle();
      next.type("前の入力の続き", "前の入力");
      third.type("ほかの欄の入力");
      await settle();
      first.persist.mockRejectedValue(conflict);
      next.cancel();
      await flushPendingSynopsisSavesForNode("s1");
      const told = first.onError.mock.calls.length;
      await expect(flushPendingSynopsisSaves()).rejects.toThrow();
      expect(first.persist).toHaveBeenCalledTimes(2);
      expect(first.onError).toHaveBeenCalledTimes(told);
      expect(third.persist.mock.calls).toEqual([["ほかの欄の入力"]]);
      expect(first.persist.mock.calls.at(-1)).toEqual([
        "前の入力",
        { expected: "元の値" },
      ]);
      expect(kept()).toEqual([entry(KEY, "前の入力")]);
    });

    it.each(["成功", "失敗"])(
      "保存の途中にさらに打って取り消し、その保存が%sした時も、見せた入力を持つ",
      async (end) => {
        const [first, left, right] = [openField(), openField(), openField()];
        first.persist.mockRejectedValue(disk);
        first.type("前の入力");
        await settle();
        first.close();
        // 見せた文をそのまま保存する途中に、別の欄で続きを打つ。
        let failLeft!: (error: Error) => void;
        left.persist.mockImplementationOnce(
          () => new Promise<void>((_resolve, reject) => (failLeft = reject)),
        );
        left.type("前の入力", "前の入力");
        const flushed = flushPendingSynopsisSaves().catch(() => {});
        right.type("続き", "前の入力");
        left.cancel();
        let endRight!: () => void;
        right.persist.mockImplementationOnce(
          () =>
            new Promise<void>((resolve, reject) => {
              endRight = () => (end === "成功" ? resolve() : reject(disk));
            }),
        );
        failLeft(disk);
        await vi.waitFor(() => expect(right.persist).toHaveBeenCalledOnce());
        right.type("続きの続き", "前の入力");
        right.cancel();
        endRight();
        await flushed;
        await settle();
        expect(kept()).toEqual([entry(KEY, "前の入力")]);
      },
    );

    it("同じ入力を見せた 2 つの欄で交互に打っても、それぞれの最後の入力を持つ", async () => {
      const [first, left, right] = [openField(), openField(), openField()];
      first.persist.mockRejectedValueOnce(disk);
      first.type("前の入力");
      await settle();
      first.close();
      left.type("前の入力", "前の入力");
      right.type("右", "前の入力");
      left.type("左", "前の入力");
      right.type("右の続き", "前の入力");
      expect(kept()).toEqual([entry(KEY, "左"), entry(KEY, "右の続き")]);
      expect(left.onError).toHaveBeenCalledOnce();
    });

    it("取り消して待ちに入れた入力は、ほかの欄で書いた値を置き換えない", async () => {
      const [first, next, third] = [openField(), openField(), openField()];
      first.type("前の入力");
      first.close();
      next.type("前の入力の続き", "前の入力");
      third.type("ほかの欄の入力");
      await settle();
      first.persist.mockRejectedValue(conflict);
      next.cancel();
      await settle();
      expect(third.persist.mock.calls).toEqual([["ほかの欄の入力"]]);
      expect(first.persist.mock.calls).toEqual([
        ["前の入力", { expected: "元の値" }],
      ]);
      expect(kept()).toEqual([entry(KEY, "前の入力")]);
    });

    it("保存の途中に破棄すると、その保存が失敗しても、見せた入力を持たない", async () => {
      const [first, next] = [openField(), openField()];
      first.persist.mockRejectedValueOnce(disk);
      first.type("前の入力");
      await settle();
      first.close();
      const finish = holdSave(next);
      next.type("前の入力の続き", "前の入力");
      await settle();
      discardQuiescenceProviders();
      await finish(disk);
      expect(kept()).toEqual([]);
      await expect(flushPendingSynopsisSaves()).resolves.toBeUndefined();
    });

    it("前と同じ文に打ち直して失敗した後も、ほかの欄の入力を持つ", async () => {
      const [first, second, third, other] = Array.from({ length: 4 }, () =>
        openField(),
      );
      const finishFirst = holdSave(first);
      first.type("一");
      await settle();
      first.close();
      second.type("一二", "一");
      await finishFirst();
      second.persist.mockRejectedValueOnce(disk);
      await settle();
      second.close();

      const finishSame = holdSave(third);
      third.type("一", "一二");
      await settle();
      third.type("一三", "一二");
      await finishSame(disk);
      const finishNext = holdSave(third);
      await settle();
      const finishOther = holdSave(other);
      other.type("ほかの欄の入力");
      await finishNext(disk);
      await settle();
      third.type("一三四", "一二");
      await finishOther(disk);
      expect(kept()).toEqual([
        entry(KEY, "ほかの欄の入力"),
        entry(KEY, "一三四"),
      ]);
    });

    it("前と同じ文に打ち直した後に保存が 3 回続けて失敗しても、最後の入力を保存できる", async () => {
      const [first, second, third] = [openField(), openField(), openField()];
      const finishFirst = holdSave(first);
      first.type("一");
      await settle();
      first.close();
      second.type("一二", "一");
      await finishFirst();
      second.persist.mockRejectedValueOnce(disk);
      await settle();
      second.close();

      third.type("一", "一二");
      for (const next of ["一三", "一三四", "一三四五"]) {
        const finish = holdSave(third);
        await settle();
        third.type(next, "一二");
        await finish(disk);
      }
      await expect(flushPendingSynopsisSaves()).resolves.toBeUndefined();
      expect(third.persist.mock.calls.at(-1)).toEqual(["一三四五"]);
      expect(kept()).toEqual([]);
    });

    it("開いている 2 つの欄の保存が交互に失敗しても、それぞれの最後の入力を持つ", async () => {
      const fields = [openField(), openField()];
      fields[0].type("甲0");
      for (let round = 1; round <= 6; round++) {
        const finish = holdSave(fields[(round - 1) % 2]);
        await settle();
        fields[round % 2].type(`${round % 2 ? "乙" : "甲"}${round}`);
        await finish(disk);
      }
      expect(
        kept()
          .map((item) => (item as { value: string }).value)
          .sort(),
      ).toEqual(["乙5", "甲6"]);
      await expect(flushPendingSynopsisSaves()).rejects.toThrow();
      expect(kept()).toEqual([entry(KEY, "乙5")]);
    });

    it("閉じた入力を見せた欄で、同じ 2 つの文を交互に打つ保存が失敗し続けても、最後の入力を保存できる", async () => {
      let field = openField();
      let text = "一";
      field.type(text);
      for (let round = 0; round < 6; round++) {
        const finish = holdSave(field);
        await settle();
        field.close();
        const shown = text;
        text = round % 2 ? "一" : "一二";
        field = openField();
        field.type(text, shown);
        await finish(disk);
      }
      field.cancel();
      expect(kept()).toEqual([entry(KEY, "一二")]);
      field.type("一二三", "一二");
      await expect(flushPendingSynopsisSaves()).resolves.toBeUndefined();
      expect(kept()).toEqual([]);
    });

    it("続きを 2 つの欄で打った時は、最初の途中の入力を持たない", async () => {
      const first = openField();
      const next = openField();
      let reject!: (error: Error) => void;
      first.persist.mockReturnValueOnce(
        new Promise<void>((_resolve, onReject) => {
          reject = onReject;
        }),
      );
      first.type("一");
      await vi.advanceTimersByTimeAsync(1000);
      first.type("一二");
      first.close();
      next.type("一二三", "一二");
      reject(new Error("disk"));
      await expect(flushPendingSynopsisSaves()).resolves.toBeUndefined();
      expect(next.persist.mock.calls).toEqual([["一二三"]]);
      expect(kept()).toEqual([]);
      expect(first.onError).not.toHaveBeenCalled();
    });

    it("同じ欄の続きの入力は、失敗した前の入力を持たずに替える", async () => {
      const field = openField();
      field.persist.mockRejectedValueOnce(new Error("disk"));
      field.type("途中");
      await settle();
      field.type("途中まで打った文");
      await expect(flushPendingSynopsisSaves()).resolves.toBeUndefined();
      expect(kept()).toEqual([]);
    });

    it("閉じた後の再試行は、打つ前の値の時だけ書き、違えば持って繰り返さない", async () => {
      const field = openField();
      field.persist.mockRejectedValueOnce(new Error("disk"));
      field.type("古い入力");
      await settle();
      field.close();
      field.persist.mockRejectedValue(conflict);
      await expect(flushPendingSynopsisSaves()).rejects.toThrow();
      await expect(flushPendingSynopsisSaves()).rejects.toThrow();
      expect(field.persist.mock.calls).toEqual([
        ["古い入力"],
        ["古い入力", { expected: "元の値" }],
      ]);
      expect(kept()).toEqual([entry(KEY)]);
      expect(hasPendingSynopsisSaveForNode("s1")).toBe(false);
    });

    it("前の入力を書けた後の再試行は、その値と比べる", async () => {
      const field = openField(null);
      field.type("前半");
      await vi.advanceTimersByTimeAsync(999);
      field.persist.mockImplementationOnce(async () => {
        field.type("前半と後半");
      });
      await vi.advanceTimersByTimeAsync(1);
      field.persist.mockRejectedValueOnce(new Error("disk"));
      await settle();
      field.close();
      await flushPendingSynopsisSaves();
      expect(field.persist.mock.calls).toEqual([
        ["前半"],
        ["前半と後半"],
        ["前半と後半", { expected: "前半" }],
      ]);
      expect(kept()).toEqual([]);
    });

    it("閉じた欄の同じ失敗は、書き終えを繰り返しても 1 回だけ知らせる", async () => {
      const field = openField();
      field.persist.mockRejectedValue(new Error("disk"));
      field.type("古い入力");
      field.close();
      for (let i = 0; i < 3; i++)
        await expect(flushPendingSynopsisSaves()).rejects.toThrow("disk");
      expect(field.persist).toHaveBeenCalledTimes(3);
      expect(field.onError).toHaveBeenCalledOnce();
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

describe("選んだ文で置き換える前に、持ち主が持つ自分の入力を書く", () => {
  const key = "tree-synopsis\u0000s1";
  // 選ぶ文（ほかの欄か閉じた欄の保留）の代わり。同じ持ち主の入力とは別物。
  const chosen = { value: "選んだ文" };

  /** 持ち主 F の「甲」が保存できず、別の欄（G）の「乙」の保存で、F の保留に移った状態を作る。 */
  async function holdOwnFailure(
    persistOwn: Parameters<typeof schedulePendingSynopsisSave>[0]["persist"],
  ) {
    const owner = Symbol("F");
    schedulePendingSynopsisSave({
      key,
      owner,
      value: "甲",
      persist: persistOwn,
      isOpen: () => true,
    });
    await vi.advanceTimersByTimeAsync(1000);
    schedulePendingSynopsisSave({
      key,
      owner: Symbol("G"),
      value: "乙",
      persist: vi.fn().mockResolvedValue(undefined),
      isOpen: () => true,
    });
    await vi.advanceTimersByTimeAsync(1000);
    return owner;
  }

  it("保留の入力を書き直して書けた時は、その文を書き、まだ保留には残らない", async () => {
    const persistOwn = vi
      .fn()
      .mockRejectedValueOnce(new Error("disk"))
      .mockResolvedValue(undefined);
    const owner = await holdOwnFailure(persistOwn);
    expect(hasOwnHeldSynopsis(key, owner, chosen)).toBe(true);

    resumeOwnHeldSynopsis(key, owner, chosen);
    await flushPendingSynopsisSavesForNode("s1");

    expect(persistOwn.mock.calls.at(-1)?.[0]).toBe("甲");
    expect(hasOwnHeldSynopsis(key, owner, chosen)).toBe(false);
  });

  it("書き直しても書けなければ、その入力は失われず、保存の失敗として残る", async () => {
    const persistOwn = vi.fn().mockRejectedValue(new Error("disk"));
    const owner = await holdOwnFailure(persistOwn);

    resumeOwnHeldSynopsis(key, owner, chosen);
    await expect(flushPendingSynopsisSavesForNode("s1")).rejects.toThrow();

    expect(persistOwn.mock.calls.at(-1)?.[0]).toBe("甲");
    expect(hasPendingSynopsisSaveForNode("s1")).toBe(true);
  });

  it("持ち主の保留が無い時は、何もせず、書き込みも増やさない", async () => {
    const persistOwn = vi.fn().mockResolvedValue(undefined);
    const owner = Symbol("only");
    schedulePendingSynopsisSave({
      key,
      owner,
      value: "一つだけ",
      persist: persistOwn,
      isOpen: () => true,
    });
    await flushPendingSynopsisSavesForNode("s1");
    const calls = persistOwn.mock.calls.length;

    resumeOwnHeldSynopsis(key, owner, chosen);
    await flushPendingSynopsisSavesForNode("s1");

    expect(persistOwn).toHaveBeenCalledTimes(calls);
    expect(hasOwnHeldSynopsis(key, owner, chosen)).toBe(false);
  });
});

describe("同じ持ち主の保留が複数ある時、打った順で一番新しい入力を書く", () => {
  const key = "tree-synopsis\u0000s2";
  const chosen = { value: "選んだ文" };

  it("保留した順が打った順と逆になっても、一番新しく打った文を書く", async () => {
    // 甲1 の保存が走っている間に、同じ欄で甲2 を打つ。
    let failOld: (error: unknown) => void = () => {};
    const owner = Symbol("F");
    const persistOld = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            failOld = reject;
          }),
      )
      .mockResolvedValue(undefined);
    schedulePendingSynopsisSave({
      key,
      owner,
      value: "甲1",
      persist: persistOld,
      isOpen: () => true,
    });
    await vi.advanceTimersByTimeAsync(1000);
    const persistNew = vi.fn().mockResolvedValue(undefined);
    schedulePendingSynopsisSave({
      key,
      owner,
      value: "甲2",
      persist: persistNew,
      isOpen: () => true,
    });
    // 別の欄（G）の乙が、待っている甲2 を置き換えて保留に移す。乙はしばらく待つ。
    schedulePendingSynopsisSave({
      key,
      owner: Symbol("G"),
      value: "乙",
      persist: vi.fn().mockResolvedValue(undefined),
      isOpen: () => true,
      delayMs: 60_000,
    });
    await vi.advanceTimersByTimeAsync(1000);
    // 甲1 が後から失敗し、甲2 より後に保留へ入る。
    failOld(new Error("disk"));
    await vi.advanceTimersByTimeAsync(1000);
    await flushPendingSynopsisSavesForNode("s2");

    resumeOwnHeldSynopsis(key, owner, chosen);
    await flushPendingSynopsisSavesForNode("s2");

    expect(persistNew.mock.calls.at(-1)?.[0]).toBe("甲2");
    // 甲1 は、最初に書いて失敗した一度だけ。書き直しはしない。
    expect(persistOld).toHaveBeenCalledTimes(1);
    // 甲1 は同じ欄・同じ持ち主の古い入力で、新しい甲2 を書いた時点で置き換わる。
    expect(hasOwnHeldSynopsis(key, owner, chosen)).toBe(false);
  });
});

describe("開いている欄が保存できずに持つ入力（削除の前の確認で数える）", () => {
  it("持ち主の欄が開いている間だけ数え、閉じた欄の分は数えない", async () => {
    const key = "tree-synopsis\u0000s1";
    let open = true;
    schedulePendingSynopsisSave({
      key,
      owner: Symbol("F"),
      value: "甲",
      persist: vi.fn().mockRejectedValue(new Error("disk")),
      isOpen: () => open,
    });
    await vi.advanceTimersByTimeAsync(1000);
    // 別の欄で打った「乙」が書けると、開いたままの欄の「甲」は、保存できずに持つ入力になる。
    schedulePendingSynopsisSave({
      key,
      owner: Symbol("G"),
      value: "乙",
      persist: vi.fn().mockResolvedValue(undefined),
      isOpen: () => true,
    });
    await vi.advanceTimersByTimeAsync(1000);

    expect(hasOpenHeldSynopsisForNode("s1")).toBe(true);
    expect(hasOpenHeldSynopsisForNode("s2")).toBe(false);
    open = false;
    expect(hasOpenHeldSynopsisForNode("s1")).toBe(false);
  });
});
