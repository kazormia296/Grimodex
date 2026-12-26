import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createNarrativeMaintenanceQuitFinalizer,
  type NarrativeMaintenanceQuitEvent,
  waitForAllWindowsClosed,
} from "./narrativeMaintenanceShutdown.js";

function event(): NarrativeMaintenanceQuitEvent {
  return { preventDefault: vi.fn() };
}

describe("narrative maintenance quit finalizer", () => {
  it("waits for cleanup before allowing a successful quit", async () => {
    const dispose = vi.fn().mockResolvedValue(undefined);
    const complete = vi.fn();
    const quit = vi.fn();
    const exit = vi.fn();
    const finalizer = createNarrativeMaintenanceQuitFinalizer({
      dispose,
      complete: { complete },
      waitForAllWindowsClosed: async () => {},
      quit,
      exit,
    });

    const current = event();
    await finalizer(current);

    expect(current.preventDefault).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
  });

  it("retries a transient failure within one initial quit event", async () => {
    const dispose = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient cleanup failed"))
      .mockResolvedValue(undefined);
    const complete = vi.fn();
    const quit = vi.fn();
    const exit = vi.fn();
    const error = vi.fn();
    const finalizer = createNarrativeMaintenanceQuitFinalizer({
      dispose,
      complete: { complete },
      waitForAllWindowsClosed: async () => {},
      quit,
      exit,
      error,
      maxAttempts: 3,
    });

    await finalizer(event());

    expect(dispose).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
  });

  it("exits fatally after the bounded retries in one quit event", async () => {
    const dispose = vi.fn().mockRejectedValue(new Error("cleanup failed"));
    const error = vi.fn();
    const quit = vi.fn();
    const exit = vi.fn();
    const finalizer = createNarrativeMaintenanceQuitFinalizer({
      dispose,
      complete: {},
      waitForAllWindowsClosed: async () => {},
      quit,
      exit,
      error,
      maxAttempts: 3,
    });

    await finalizer(event());
    expect(dispose).toHaveBeenCalledTimes(3);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(quit).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(3);
  });

  it("does not start a second dispose for a reentrant will-quit", async () => {
    let release!: () => void;
    const dispose = vi.fn(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    const finalizer = createNarrativeMaintenanceQuitFinalizer({
      dispose,
      complete: {},
      waitForAllWindowsClosed: async () => {},
      quit: vi.fn(),
      exit: vi.fn(),
    });

    const first = finalizer(event());
    const second = finalizer(event());
    expect(dispose).toHaveBeenCalledOnce();
    release();
    await Promise.all([first, second]);
  });

  it("runs independent cleanup while Native observation is stuck", async () => {
    const dispose = vi.fn(() => new Promise<void>(() => undefined));
    const complete = vi.fn().mockResolvedValue(undefined);
    const quit = vi.fn();
    const exit = vi.fn();
    const error = vi.fn();
    const finalizer = createNarrativeMaintenanceQuitFinalizer({
      dispose,
      complete: { complete },
      waitForAllWindowsClosed: () => new Promise<void>(() => {}),
      quit,
      exit,
      error,
      nativeObservationBudgetMs: 5,
    });

    await finalizer(event());

    expect(dispose).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
    expect(quit).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(error).toHaveBeenCalled();
  });

  describe("独立の後始末の期限", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("30 秒で未完了の名前だけを一行に記録し、確認してから一度だけ exit する", async () => {
      let release!: () => void;
      const pending = new Promise<void>((resolve) => (release = resolve));
      const confirmFatalExit = vi.fn().mockResolvedValue("exit");
      const exit = vi.fn();
      const quit = vi.fn();
      const error = vi.fn();
      const finalizer = createNarrativeMaintenanceQuitFinalizer({
        dispose: vi.fn(),
        complete: {
          freshness: () => pending,
          done: vi.fn(),
          failed: () => {
            throw new Error("private");
          },
          externalMount: () => pending,
        },
        waitForAllWindowsClosed: async () => {},
        confirmFatalExit,
        error,
        quit,
        exit,
      });
      const flight = finalizer(event());
      await vi.advanceTimersByTimeAsync(29_999);
      expect(confirmFatalExit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(confirmFatalExit).toHaveBeenCalledOnce();
      expect(confirmFatalExit).toHaveBeenCalledBefore(exit);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(error).toHaveBeenCalledExactlyOnceWith(
        "NEX_INDEPENDENT_SHUTDOWN_TIMEOUT: freshness,externalMount",
      );
      release();
      await flight;
      await vi.advanceTimersByTimeAsync(30_000);
      await finalizer(event());
      expect(confirmFatalExit).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenCalledOnce();
      expect(quit).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("主窓の保存中も、主窓が閉じてパネルだけが残っても数えない", async () => {
      const main = new EventEmitter();
      const panel = new EventEmitter();
      const windows = new Set([main]);
      const exit = vi.fn();
      const cleanup = vi.fn(() => new Promise<void>(() => {}));
      const finalizer = createNarrativeMaintenanceQuitFinalizer({
        dispose: vi.fn(),
        complete: { cleanup },
        waitForAllWindowsClosed: (signal) =>
          waitForAllWindowsClosed(() => [...windows], signal),
        quit: vi.fn(),
        exit,
      });
      const flight = finalizer(event());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(cleanup).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      windows.add(panel);
      windows.delete(main);
      main.emit("closed");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(vi.getTimerCount()).toBe(0);
      windows.delete(panel);
      panel.emit("closed");
      await vi.advanceTimersByTimeAsync(29_999);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      await flight;
    });

    it("独立の後始末が済んだ後に全窓が閉じても timer を張らない", async () => {
      let closed!: () => void;
      const windows = new Promise<void>((resolve) => (closed = resolve));
      const quit = vi.fn();
      const finalizer = createNarrativeMaintenanceQuitFinalizer({
        dispose: vi.fn(),
        complete: { cleanup: vi.fn() },
        waitForAllWindowsClosed: () => windows,
        quit,
        exit: vi.fn(),
      });
      await finalizer(event());
      expect(quit).toHaveBeenCalledOnce();
      closed();
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("stay で監視を外し、次の終了では窓を数え直す。正常完了なら期限を解除する", async () => {
      const panel = new EventEmitter();
      const windows = new Set([panel]);
      const count = vi.fn(() => [...windows]);
      const confirmFatalExit = vi.fn().mockResolvedValue("stay");
      let release!: () => void;
      const cleanup = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(
          () => new Promise<void>((resolve) => (release = resolve)),
        );
      const quit = vi.fn();
      const exit = vi.fn();
      const finalizer = createNarrativeMaintenanceQuitFinalizer({
        dispose: vi.fn().mockRejectedValueOnce(new Error("failed")),
        maxAttempts: 1,
        complete: { cleanup },
        waitForAllWindowsClosed: (signal) =>
          waitForAllWindowsClosed(count, signal),
        confirmFatalExit,
        quit,
        exit,
      });
      await finalizer(event());
      expect(panel.listenerCount("closed")).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(confirmFatalExit).toHaveBeenCalledOnce();
      const flight = finalizer(event());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(count).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
      windows.clear();
      panel.emit("closed");
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(1);
      release();
      await flight;
      expect(vi.getTimerCount()).toBe(0);
      expect(quit).toHaveBeenCalledOnce();
      expect(exit).not.toHaveBeenCalled();
      expect(confirmFatalExit).toHaveBeenCalledOnce();
    });

    it("index.ts は試行ごとに renderer と全 BrowserWindow の閉鎖を待つ", () => {
      const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8")
        .replace(/\/\/.*$/gm, "")
        .replace(/\s+/g, " ");
      expect(index).toContain(
        "waitForAllWindowsClosed: async (signal) => { await Promise.all([ rendererTeardown, waitForAllWindowsClosed(() => BrowserWindow.getAllWindows(), signal), ]); },",
      );
    });
  });

  describe("confirmFatalExit (PUB-G #36)", () => {
    const failing = () =>
      vi.fn().mockRejectedValue(new Error("cleanup failed"));

    it("asks before the fatal exit; exit keeps exit(1)", async () => {
      const order: string[] = [];
      const confirmFatalExit = vi.fn(async () => {
        order.push("confirm");
        return "exit" as const;
      });
      const exit = vi.fn(() => order.push("exit"));
      const finalizer = createNarrativeMaintenanceQuitFinalizer({
        dispose: failing(),
        complete: {},
        waitForAllWindowsClosed: async () => {},
        quit: vi.fn(),
        exit,
        confirmFatalExit,
        maxAttempts: 1,
      });

      await finalizer(event());

      expect(order).toEqual(["confirm", "exit"]);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    });

    it("stay cancels the exit and lets a later quit run the finalizer again", async () => {
      const dispose = failing();
      const exit = vi.fn();
      const quit = vi.fn();
      const confirmFatalExit = vi
        .fn<() => Promise<"exit" | "stay">>()
        .mockResolvedValueOnce("stay")
        .mockResolvedValueOnce("exit");
      const finalizer = createNarrativeMaintenanceQuitFinalizer({
        dispose,
        complete: {},
        waitForAllWindowsClosed: async () => {},
        quit,
        exit,
        confirmFatalExit,
        maxAttempts: 1,
      });

      const first = event();
      await finalizer(first);
      expect(first.preventDefault).toHaveBeenCalledOnce();
      expect(exit).not.toHaveBeenCalled();
      expect(quit).not.toHaveBeenCalled();

      // The author later quits again; the whole finalizer retries.
      const second = event();
      await finalizer(second);
      expect(second.preventDefault).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledTimes(2);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    });

    // The confirmation has no parent window: while it is open the renderer
    // can still close itself, and window-all-closed asks the app to quit. The
    // finalizer only vetoes that quit; whether a window is left to go back to
    // is the confirmation's own re-count (guard), so `stay` is kept here.
    it("a will-quit re-entering during the confirmation is only vetoed and stay stays", async () => {
      const exit = vi.fn();
      const quit = vi.fn();
      let release!: (value: "stay") => void;
      const confirmFatalExit = vi.fn(
        () => new Promise<"exit" | "stay">((resolve) => (release = resolve)),
      );
      const finalizer = createNarrativeMaintenanceQuitFinalizer({
        dispose: failing(),
        complete: {},
        waitForAllWindowsClosed: async () => {},
        quit,
        exit,
        confirmFatalExit,
        maxAttempts: 1,
      });

      const first = event();
      const pending = finalizer(first);
      await vi.waitFor(() => expect(confirmFatalExit).toHaveBeenCalled());
      const reentrant = event();
      await finalizer(reentrant);
      expect(reentrant.preventDefault).toHaveBeenCalledOnce();
      expect(exit).not.toHaveBeenCalled();

      release("stay");
      await pending;

      expect(exit).not.toHaveBeenCalled();
      expect(quit).not.toHaveBeenCalled();
    });

    it("a quit that re-entered before the confirmation does not count", async () => {
      const exit = vi.fn();
      let release!: (value: "stay") => void;
      let disposeCalls = 0;
      const finalizer = createNarrativeMaintenanceQuitFinalizer({
        dispose: () => {
          disposeCalls += 1;
          return Promise.reject(new Error("cleanup failed"));
        },
        complete: {},
        waitForAllWindowsClosed: async () => {},
        quit: vi.fn(),
        exit,
        confirmFatalExit: () =>
          new Promise<"exit" | "stay">((resolve) => (release = resolve)),
        maxAttempts: 1,
      });

      const pending = finalizer(event());
      // Re-entered while dispose is still being observed.
      await finalizer(event());
      await vi.waitFor(() => expect(release).toBeDefined());
      release("stay");
      await pending;

      expect(disposeCalls).toBe(1);
      expect(exit).not.toHaveBeenCalled();
    });

    it("a throwing confirmation keeps the fatal exit", async () => {
      const exit = vi.fn();
      const error = vi.fn();
      const finalizer = createNarrativeMaintenanceQuitFinalizer({
        dispose: failing(),
        complete: {},
        waitForAllWindowsClosed: async () => {},
        quit: vi.fn(),
        exit,
        error,
        confirmFatalExit: () => {
          throw new Error("dialog gone");
        },
        maxAttempts: 1,
      });

      await finalizer(event());

      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    });

    it("is not asked when shutdown succeeds", async () => {
      const confirmFatalExit = vi.fn();
      const quit = vi.fn();
      const finalizer = createNarrativeMaintenanceQuitFinalizer({
        dispose: vi.fn().mockResolvedValue(undefined),
        complete: {},
        waitForAllWindowsClosed: async () => {},
        quit,
        exit: vi.fn(),
        confirmFatalExit,
      });

      await finalizer(event());

      expect(confirmFatalExit).not.toHaveBeenCalled();
      expect(quit).toHaveBeenCalledOnce();
    });

    it("an independent cleanup failure is also confirmed before exit", async () => {
      const confirmFatalExit = vi.fn().mockResolvedValue("stay");
      const exit = vi.fn();
      const finalizer = createNarrativeMaintenanceQuitFinalizer({
        dispose: vi.fn().mockResolvedValue(undefined),
        complete: {
          cleanup: vi.fn().mockRejectedValue(new Error("cleanup failed")),
        },
        waitForAllWindowsClosed: async () => {},
        quit: vi.fn(),
        exit,
        confirmFatalExit,
      });

      await finalizer(event());

      expect(confirmFatalExit).toHaveBeenCalledOnce();
      expect(exit).not.toHaveBeenCalled();
    });
  });
});
