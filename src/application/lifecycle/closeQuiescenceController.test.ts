import { afterEach, describe, expect, it, vi } from "vitest";
import { createCloseQuiescenceController } from "./closeQuiescenceController";
import {
  confirmStopActiveTurn,
  useChatStopConfirmStore,
} from "./chatStopConfirm";
import { registerActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import {
  acquireQuiescenceLease,
  _resetQuiescenceLeasesForTests,
  canScheduleQuiescenceMutation,
  isQuiescenceLeaseActive,
  isRendererTeardownStarted,
  subscribeQuiescenceLease,
} from "./quiescenceLease";
import {
  createAutoSave,
  registerAutoSaveForQuiesce,
} from "@/hooks/useAutoSave";
import { flushStrictQuiescence } from "./quiescenceCoordinator";
import { enqueueIpc, resetIpcQueueForTests } from "@/lib/ipcQueue";
import {
  _resetTimelapseGenesisBarriersForTests,
  beginTimelapseGenesisBarrier,
  registerTimelapseGenesisRetry,
} from "@/features/timelapse/genesisBarrier";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  clearQuiescenceDiagnostics,
  getQuiescenceDiagnostics,
} from "./quiescenceDiagnostics";

// 動的な読み込みを挟む結果も、混んだ環境で待てるようにする。
const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });

afterEach(() => {
  useChatStopConfirmStore.getState().request?.answer(false);
  registerActiveTurnStopper({ isActive: () => false, stop: () => {} });
  _resetQuiescenceLeasesForTests();
  _resetTimelapseGenesisBarriersForTests();
  publishCurrentProjectId(null);
  resetIpcQueueForTests();
  clearQuiescenceDiagnostics();
});

describe("createCloseQuiescenceController", () => {
  it("passes window_close when the default close confirmation is accepted", async () => {
    const stop = vi.fn();
    registerActiveTurnStopper({ isActive: () => true, stop });
    const close = vi.fn(async () => {});
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: vi.fn(async () => {}),
      close,
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    const request = useChatStopConfirmStore.getState().request;
    expect(request?.kind).toBe("close");
    request?.answer(true);

    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(stop).toHaveBeenCalledExactlyOnceWith("window_close");
  });

  it("終了確認の直後に別の回が始まったら静止を始めない", async () => {
    let generation = 1;
    const cancelPendingRetry = vi.fn();
    registerActiveTurnStopper({
      isActive: () => true,
      scope: () => ({ sessionId: "a", generation, hasOtherTurn: false }),
      cancelPendingRetry,
      stop: vi.fn(),
    });
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      onFailure: vi.fn(),
    });
    controller.handleCloseRequest({ preventDefault: vi.fn() });
    useChatStopConfirmStore.getState().request?.answer(true);
    generation++;
    await Promise.resolve();
    await Promise.resolve();
    expect(cancelPendingRetry).not.toHaveBeenCalled();
  });

  it("再確認の描画待ちに終了要求が取り消されたら、次の要求に持ち越さない", async () => {
    let generation = 1;
    const stop = vi.fn();
    registerActiveTurnStopper({
      isActive: () => true,
      scope: () => ({ sessionId: "a", generation, hasOtherTurn: false }),
      stop,
    });
    const close = vi.fn(async () => {});
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: vi.fn(async () => {}),
      close,
      onFailure: vi.fn(),
    });
    const send = (phase: "request" | "continue" | "cancel") =>
      controller.handleCloseRequest({
        request: { requestId: 1, phase },
        preventDefault: vi.fn(),
      });
    send("request");
    send("continue");
    generation++;
    useChatStopConfirmStore.getState().request!.answer(true);
    const pending = confirmStopActiveTurn("close");
    send("cancel");
    expect(await pending).toBe(false);
    expect(useChatStopConfirmStore.getState().request).toBeNull();
    expect(stop).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it("asks again after a declined close without flushing or closing", async () => {
    registerActiveTurnStopper({ isActive: () => true, stop: vi.fn() });
    const flush = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const confirmClose = vi.fn(() => confirmStopActiveTurn("close"));
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      confirmClose,
      flush,
      close,
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    const firstRequest = useChatStopConfirmStore.getState().request;
    expect(firstRequest?.kind).toBe("close");
    firstRequest?.answer(false);
    await Promise.resolve();
    await Promise.resolve();

    expect(flush).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    controller.handleCloseRequest({ preventDefault: vi.fn() });
    expect(confirmClose).toHaveBeenCalledTimes(2);
    expect(useChatStopConfirmStore.getState().request).not.toBe(firstRequest);
    useChatStopConfirmStore.getState().request?.answer(false);
  });

  it("stops before flush and close and ignores a duplicate request while confirming", async () => {
    const order: string[] = [];
    let active = true;
    registerActiveTurnStopper({
      isActive: () => active,
      stop: vi.fn(() => {
        order.push("stop");
        active = false;
      }),
    });
    const flush = vi.fn(async () => {
      order.push("flush");
    });
    const close = vi.fn(async () => {
      order.push("close");
    });
    const confirmClose = vi.fn(() => confirmStopActiveTurn("close"));
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      confirmClose,
      flush,
      close,
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    const request = useChatStopConfirmStore.getState().request;
    controller.handleCloseRequest({ preventDefault: vi.fn() });
    expect(confirmClose).toHaveBeenCalledOnce();
    expect(useChatStopConfirmStore.getState().request).toBe(request);

    request?.answer(true);
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(order).toEqual(["stop", "flush", "close"]);
  });

  it("does not close when a pending confirmation is accepted after cancel", async () => {
    registerActiveTurnStopper({ isActive: () => true, stop: vi.fn() });
    const flush = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const confirmClose = vi.fn(() => confirmStopActiveTurn("close"));
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      confirmClose,
      flush,
      close,
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    const request = useChatStopConfirmStore.getState().request;
    controller.cancel();
    request?.answer(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(flush).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it("starts immediately without a confirmation when no turn is active", async () => {
    registerActiveTurnStopper({ isActive: () => false, stop: vi.fn() });
    const confirmClose = vi.fn(() => confirmStopActiveTurn("close"));
    const close = vi.fn(async () => {});
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      confirmClose,
      flush: vi.fn(async () => {}),
      close,
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await waitFor(() => expect(close).toHaveBeenCalledOnce());

    expect(confirmClose).toHaveBeenCalledOnce();
    expect(useChatStopConfirmStore.getState().request).toBeNull();
  });

  it("cancels a slow-genesis prelude without leaking mutation admission or a late lease", async () => {
    publishCurrentProjectId("project-slow");
    const genesis = beginTimelapseGenesisBarrier("project-slow");
    const close = vi.fn(async () => {});
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: vi.fn(async () => {}),
      close,
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    expect(canScheduleQuiescenceMutation()).toBe(false);
    expect(isQuiescenceLeaseActive()).toBe(false);

    controller.cancel();
    await waitFor(() => expect(canScheduleQuiescenceMutation()).toBe(true));
    genesis.complete();
    await Promise.resolve();
    await Promise.resolve();

    expect(isQuiescenceLeaseActive()).toBe(false);
    expect(close).not.toHaveBeenCalled();
  });

  it("settles a successful genesis prelude before strict quiescence", async () => {
    publishCurrentProjectId("project-genesis-success");
    const genesis = beginTimelapseGenesisBarrier("project-genesis-success");
    const close = vi.fn(async () => {});
    const failure = vi.fn();
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: vi.fn(async () => {}),
      close,
      onFailure: failure,
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await Promise.resolve();
    expect(close).not.toHaveBeenCalled();
    genesis.complete();

    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(failure).not.toHaveBeenCalled();
    expect(getQuiescenceDiagnostics()).toEqual([]);
  });

  it("attributes a failed genesis prelude without entering strict quiescence", async () => {
    publishCurrentProjectId("project-genesis-failure");
    const genesis = beginTimelapseGenesisBarrier("project-genesis-failure");
    const genesisError = new Error("genesis failed");
    genesis.fail(genesisError);
    const flush = vi.fn(async () => {});
    const failure = vi.fn();
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush,
      close: vi.fn(async () => {}),
      onFailure: failure,
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await waitFor(() => expect(failure).toHaveBeenCalledOnce());

    expect(failure.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(failure.mock.calls[0]?.[1]).toBe("genesis-prelude");
    expect(flush).not.toHaveBeenCalled();
    expect(getQuiescenceDiagnostics()).toEqual([
      {
        closePhase: "genesis-prelude",
        errorName: "TimelapseGenesisBarrierError",
        causeCode: "Error",
        closeAttemptId: 1,
      },
    ]);
  });

  it("retries genesis that fails during the first close and flushes in that attempt", async () => {
    const projectId = "project-genesis-failure";
    publishCurrentProjectId(projectId);
    const genesis = beginTimelapseGenesisBarrier(projectId);
    const retry = vi.fn(async () => {
      const error = Object.assign(new Error("private title and path"), {
        code: "IPC_BACKEND_UNAVAILABLE",
      });
      beginTimelapseGenesisBarrier(projectId).fail(error, 42);
      throw error;
    });
    const unregister = registerTimelapseGenesisRetry(
      retry,
      () => import("@/features/timelapse/recorder"),
    );
    const close = vi.fn(async () => {});
    const onFailure = vi.fn();
    const flush = vi.fn(async () => {
      expect(retry).toHaveBeenCalledOnce();
      expect(close).not.toHaveBeenCalled();
      await flushStrictQuiescence();
    });
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush,
      close,
      onFailure,
    });
    try {
      controller.handleCloseRequest({ preventDefault: vi.fn() });
      expect(retry).not.toHaveBeenCalled();
      genesis.fail(new Error("first failure"), 42);
      await waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(flush).toHaveBeenCalledOnce();
      expect(onFailure).not.toHaveBeenCalled();
      expect(getQuiescenceDiagnostics()).toMatchObject([
        {
          causeCode: "IPC_BACKEND_UNAVAILABLE",
          genesisGeneration: 42,
          closeAttemptId: 1,
        },
      ]);
      expect(JSON.stringify(getQuiescenceDiagnostics())).not.toContain(
        "private title and path",
      );
    } finally {
      unregister();
      controller.cancel();
    }
  });

  it("labels a successful native close as renderer teardown", async () => {
    const changes: Array<{
      active: boolean;
      releaseDisposition?: string;
    }> = [];
    const unsubscribe = subscribeQuiescenceLease((change) => {
      changes.push(change);
    });
    const close = vi.fn(async () => {});
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: vi.fn(async () => {}),
      close,
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });

    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(changes.at(-1)).toMatchObject({
      active: false,
      releaseDisposition: "renderer-teardown",
    });
    expect(isRendererTeardownStarted()).toBe(true);
    expect(canScheduleQuiescenceMutation()).toBe(false);
    unsubscribe();
  });

  it("keeps the teardown disposition when the page unmounts during native close", async () => {
    const changes: Array<{
      active: boolean;
      releaseDisposition?: string;
    }> = [];
    const unsubscribe = subscribeQuiescenceLease((change) => {
      changes.push(change);
    });
    const close = vi.fn(() => new Promise<void>(() => {}));
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: vi.fn(async () => {}),
      close,
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    controller.cancel();

    expect(changes.at(-1)).toMatchObject({
      active: false,
      releaseDisposition: "renderer-teardown",
    });
    unsubscribe();
  });

  it("flushes a debounced AutoSave and waits for its real write before closing", async () => {
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const save = vi.fn(() => saveGate);
    const autoSave = createAutoSave(save, 2_000);
    const unregister = registerAutoSaveForQuiesce(autoSave);
    const close = vi.fn(async () => {});
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: flushStrictQuiescence,
      close,
      onFailure: vi.fn(),
    });

    try {
      expect(autoSave.schedule()).toBe(true);
      controller.handleCloseRequest({ preventDefault: vi.fn() });
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      expect(close).not.toHaveBeenCalled();

      releaseSave();
      await waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(isQuiescenceLeaseActive()).toBe(false);
    } finally {
      autoSave.cancel();
      unregister();
    }
  });

  it("synchronously vetoes, waits for flush, then lets the second close pass", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const secondPrevent = vi.fn();
    const close = vi.fn(async () => {
      controller.handleCloseRequest({ preventDefault: secondPrevent });
    });
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: () => gate,
      close,
      onFailure: vi.fn(),
    });
    const firstPrevent = vi.fn();

    controller.handleCloseRequest({ preventDefault: firstPrevent });
    expect(firstPrevent).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(canScheduleQuiescenceMutation()).toBe(false);
    await waitFor(() => expect(isQuiescenceLeaseActive()).toBe(true));

    release();
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(secondPrevent).not.toHaveBeenCalled();
    expect(isQuiescenceLeaseActive()).toBe(false);
  });

  it("waits for a Workspace lifecycle and its nested Project load without deadlock", async () => {
    const workspaceLease = acquireQuiescenceLease("workspace-open");
    const flush = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush,
      close,
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await Promise.resolve();
    expect(flush).not.toHaveBeenCalled();

    // A same-path Workspace reopen can start its nested Project load after the
    // close request began. It must be allowed to finish, not blocked by the
    // close holder or omitted from the wait set.
    const projectLease = acquireQuiescenceLease("project-load");
    workspaceLease.release();
    await Promise.resolve();
    expect(flush).not.toHaveBeenCalled();

    projectLease.release();
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(flush).toHaveBeenCalledOnce();
    expect(isQuiescenceLeaseActive()).toBe(false);
  });

  it("does not block target reads needed by a Workspace lifecycle it is waiting for", async () => {
    const workspaceLease = acquireQuiescenceLease("workspace-open");
    workspaceLease.openTargetReadPhase();
    const flush = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush,
      close,
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await Promise.resolve();
    expect(flush).not.toHaveBeenCalled();

    const hydrateRead = vi.fn(async () => "hydrated");
    await expect(
      enqueueIpc("workspace-target-read", hydrateRead, 10_000, "read"),
    ).resolves.toBe("hydrated");
    expect(hydrateRead).toHaveBeenCalledOnce();

    workspaceLease.release();
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(flush).toHaveBeenCalledOnce();
    expect(isQuiescenceLeaseActive()).toBe(false);
  });

  it("seals read admission immediately before the native close", async () => {
    const lateRead = vi.fn(async () => "too late");
    const close = vi.fn(async () => {
      await expect(
        enqueueIpc("read-during-close", lateRead, 10_000, "read"),
      ).rejects.toThrow("IPC_READ_CANCELLED");
    });
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: vi.fn(async () => {}),
      close,
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });

    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(lateRead).not.toHaveBeenCalled();
    expect(isQuiescenceLeaseActive()).toBe(false);
  });

  it("does not wait on its own or another window-close lease", async () => {
    const otherWindowLease = acquireQuiescenceLease("window-close");
    const flush = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush,
      close,
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });

    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(flush).toHaveBeenCalledOnce();
    // The controller released its own holder; the other window still owns one.
    expect(isQuiescenceLeaseActive()).toBe(true);
    otherWindowLease.release();
    expect(isQuiescenceLeaseActive()).toBe(false);
  });

  it.each(["project-load", "workspace-open"] as const)(
    "includes %s scheduled immediately after the close request",
    async (reason) => {
      const flush = vi.fn(async () => {});
      const close = vi.fn(async () => {});
      const controller = createCloseQuiescenceController({
        hasImmediateVeto: () => false,
        flush,
        close,
        onFailure: vi.fn(),
      });

      controller.handleCloseRequest({ preventDefault: vi.fn() });
      const lifecycleLease = acquireQuiescenceLease(reason);
      await Promise.resolve();
      expect(flush).not.toHaveBeenCalled();

      lifecycleLease.release();
      await waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(flush).toHaveBeenCalledOnce();
      expect(isQuiescenceLeaseActive()).toBe(false);
    },
  );

  it.each(["project-load", "workspace-open"] as const)(
    "waits again when %s starts while close flush is running",
    async (reason) => {
      let releaseFlush!: () => void;
      const flushGate = new Promise<void>((resolve) => {
        releaseFlush = resolve;
      });
      const flush = vi.fn(() => flushGate);
      const close = vi.fn(async () => {});
      const controller = createCloseQuiescenceController({
        hasImmediateVeto: () => false,
        flush,
        close,
        onFailure: vi.fn(),
      });

      controller.handleCloseRequest({ preventDefault: vi.fn() });
      await waitFor(() => expect(flush).toHaveBeenCalledOnce());
      const lifecycleLease = acquireQuiescenceLease(reason);

      releaseFlush();
      await Promise.resolve();
      await Promise.resolve();
      expect(close).not.toHaveBeenCalled();

      lifecycleLease.release();
      await waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(isQuiescenceLeaseActive()).toBe(false);
    },
  );

  it("waits for data deletion that began before the close request", async () => {
    const dataDeleteLease = acquireQuiescenceLease("data-delete");
    const flush = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush,
      close,
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await Promise.resolve();
    expect(flush).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    dataDeleteLease.release();
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(flush).toHaveBeenCalledOnce();
    expect(isQuiescenceLeaseActive()).toBe(false);
  });

  it("cancels safely while waiting for a Workspace lifecycle", async () => {
    const workspaceLease = acquireQuiescenceLease("workspace-open");
    const flush = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush,
      close,
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await Promise.resolve();
    controller.cancel();
    workspaceLease.release();
    await Promise.resolve();
    await Promise.resolve();

    expect(flush).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(isQuiescenceLeaseActive()).toBe(false);
  });

  it("keeps the window open and exposes retry after a failed flush", async () => {
    const failure = vi.fn();
    const close = vi.fn(async () => {});
    const flush = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValueOnce(undefined);
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush,
      close,
      onFailure: failure,
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await waitFor(() => expect(failure).toHaveBeenCalledOnce());
    expect(close).not.toHaveBeenCalled();
    expect(canScheduleQuiescenceMutation()).toBe(false);

    controller.retry();
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(isQuiescenceLeaseActive()).toBe(false);
  });

  it("reopens read admission when retrying after a failed native close", async () => {
    const failure = vi.fn();
    const persistenceRead = vi.fn(async () => "current");
    const flush = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        await enqueueIpc(
          "retry-persistence-read",
          persistenceRead,
          10_000,
          "read",
        );
      });
    const close = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("native close failed"))
      .mockResolvedValueOnce(undefined);
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush,
      close,
      onFailure: failure,
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await waitFor(() => expect(failure).toHaveBeenCalledOnce());

    controller.retry();

    await waitFor(() => expect(close).toHaveBeenCalledTimes(2));
    expect(persistenceRead).toHaveBeenCalledOnce();
    expect(isQuiescenceLeaseActive()).toBe(false);
  });

  it("attributes strict and native failures while preserving the original dialog error", async () => {
    const strictFailure = vi.fn();
    const strictController = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: vi.fn().mockRejectedValue(new Error("strict failure")),
      close: vi.fn(async () => {}),
      onFailure: strictFailure,
    });
    strictController.handleCloseRequest({ preventDefault: vi.fn() });
    await waitFor(() => expect(strictFailure).toHaveBeenCalledOnce());
    expect(strictFailure.mock.calls[0]?.[1]).toBe("strict-quiescence");
    expect(getQuiescenceDiagnostics()).toEqual([
      {
        closePhase: "strict-quiescence",
        errorName: "Error",
        closeAttemptId: 1,
      },
    ]);
    strictController.cancel();

    const nativeFailure = vi.fn();
    const nativeController = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: vi.fn(async () => {}),
      close: vi.fn().mockRejectedValue(new Error("native failure")),
      onFailure: nativeFailure,
    });
    nativeController.handleCloseRequest({ preventDefault: vi.fn() });
    await waitFor(() => expect(nativeFailure).toHaveBeenCalledOnce());
    expect(nativeFailure.mock.calls[0]?.[1]).toBe("native-close");
  });

  it("keeps discard authority/read-seal failures in the native-close phase", async () => {
    const failure = vi.fn();
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: vi.fn(async () => {
        throw new Error("flush must not run for discard");
      }),
      close: vi.fn().mockRejectedValue(new Error("discard close failed")),
      onFailure: failure,
    });

    controller.discardAndClose();
    await waitFor(() => expect(failure).toHaveBeenCalledOnce());
    expect(failure.mock.calls[0]?.[1]).toBe("native-close");
  });

  it("always invokes the failure dialog once with a hostile original rejection", async () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const failure = vi.fn();
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: vi.fn().mockRejectedValue(revoked.proxy),
      close: vi.fn(async () => {}),
      onFailure: failure,
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await waitFor(() => expect(failure).toHaveBeenCalledOnce());
    expect(failure).toHaveBeenCalledTimes(1);
    expect(failure.mock.calls[0]?.[0]).toBe(revoked.proxy);
    expect(failure.mock.calls[0]?.[1]).toBe("strict-quiescence");
    expect(getQuiescenceDiagnostics()).toEqual([
      {
        closePhase: "strict-quiescence",
        errorName: "UnknownError",
        closeAttemptId: 1,
      },
    ]);
  });

  it("releases a failed close lease when the user cancels", async () => {
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: vi.fn().mockRejectedValue(new Error("disk full")),
      close: vi.fn(async () => {}),
      onFailure: vi.fn(),
    });

    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await waitFor(() => expect(isQuiescenceLeaseActive()).toBe(true));

    controller.cancel();

    expect(isQuiescenceLeaseActive()).toBe(false);
    expect(canScheduleQuiescenceMutation()).toBe(true);
  });

  it("leaves the window and draft alone when inline AI vetoes discard", async () => {
    const close = vi.fn(async () => {});
    const discard = vi.fn();
    const flush = vi.fn(async () => {});
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => true,
      flush,
      close,
      discard,
      onFailure: vi.fn(),
    });

    controller.discardAndClose();
    expect(canScheduleQuiescenceMutation()).toBe(true);
    await Promise.resolve();
    expect(close).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();
    expect(controller.allowDiscardUnload()).toBe(false);
  });

  it("holds the lease through explicit discard and releases after close", async () => {
    let release!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const close = vi.fn(() => closeGate);
    const onFailure = vi.fn();
    const discard = vi.fn();
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: vi.fn().mockRejectedValue(new Error("disk full")),
      close,
      discard,
      onFailure,
    });
    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await waitFor(() => expect(onFailure).toHaveBeenCalledOnce());
    expect(isQuiescenceLeaseActive()).toBe(true);

    const workspaceLease = acquireQuiescenceLease("workspace-open");
    controller.discardAndClose();
    await Promise.resolve();
    expect(close).not.toHaveBeenCalled();

    workspaceLease.release();
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(isQuiescenceLeaseActive()).toBe(true);
    expect(discard).not.toHaveBeenCalled();

    release();
    await closeGate;
    expect(isQuiescenceLeaseActive()).toBe(true);
    const veto = vi.fn();
    controller.handleCloseRequest({ preventDefault: veto });
    expect(veto).not.toHaveBeenCalled();
    expect(controller.allowDiscardUnload()).toBe(true);
    expect(discard).not.toHaveBeenCalled();
    controller.commitDiscardOnPageHide();
    expect(discard).toHaveBeenCalledOnce();
    expect(isQuiescenceLeaseActive()).toBe(false);
    expect(isRendererTeardownStarted()).toBe(true);
  });

  it.each([
    "IPC failure",
    "Main veto",
    "unload veto",
    "inline AI veto",
  ] as const)(
    "keeps drafts available after a discard attempt with %s",
    async (failure) => {
      let draft: string | null = "unsaved";
      const onFailure = vi.fn();
      const close = vi.fn(async () => {
        if (failure === "IPC failure") throw new Error("native close failed");
        if (failure === "unload veto") {
          controller.handleCloseRequest({ preventDefault: vi.fn() });
          expect(controller.allowDiscardUnload()).toBe(true);
        }
        if (failure === "inline AI veto") {
          controller.handleCloseRequest({ preventDefault: vi.fn() });
          expect(controller.allowDiscardUnload(false)).toBe(false);
        }
      });
      const controller = createCloseQuiescenceController({
        hasImmediateVeto: () => false,
        flush: vi.fn(async () => {}),
        close,
        onFailure,
        discard: () => {
          draft = null;
        },
      });
      controller.discardAndClose();
      await waitFor(() => expect(close).toHaveBeenCalledOnce());
      if (failure === "IPC failure") {
        await waitFor(() => expect(onFailure).toHaveBeenCalledOnce());
        expect(controller.allowDiscardUnload()).toBe(false);
      }
      if (failure === "Main veto")
        expect(controller.allowDiscardUnload()).toBe(false);
      if (failure === "unload veto" || failure === "inline AI veto") {
        expect(controller.allowDiscardUnload()).toBe(false);
        controller.commitDiscardOnPageHide();
      }
      expect(draft).toBe("unsaved");
      controller.cancel();
      controller.commitDiscardOnPageHide();
      expect(draft).toBe("unsaved");
      expect(canScheduleQuiescenceMutation()).toBe(true);
    },
  );
});
