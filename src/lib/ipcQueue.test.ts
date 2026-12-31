import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  acquireIpcDerivedAdmissionBarrier,
  acquireIpcMutationAdmissionBarrier,
  cancelDerivedIpcCallersForLifecycle,
  enqueueIpc,
  enqueueTrackedMutationIpc,
  resetIpcQueueForTests,
  waitForIpcMutationBarrierRelease,
} from "./ipcQueue";
import { flushQuiescenceProviderStage } from "./quiescenceProviders";

describe("enqueueIpc", () => {
  beforeEach(() => {
    resetIpcQueueForTests();
  });

  it("limits concurrent execution", async () => {
    let active = 0;
    let maxActive = 0;

    const tasks = Array.from({ length: 8 }, (_, i) =>
      enqueueIpc(
        `cmd-${i}`,
        async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 10));
          active--;
          return i;
        },
        1_000,
      ),
    );

    const results = await Promise.all(tasks);
    expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(maxActive).toBeLessThanOrEqual(4);
  });

  it("runs turn answers and cancel outside full queue slots", async () => {
    const gates = Array.from({ length: 4 }, () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { gate, release };
    });
    const queued = gates.map(({ gate }, index) =>
      enqueueIpc(`blocked-${index}`, () => gate, null, "mutation"),
    );
    const answer = vi.fn(async () => "answered");
    const cancel = vi.fn(async () => "cancelled");

    await expect(
      enqueueTrackedMutationIpc("mastra_agent_turn_answer", answer),
    ).resolves.toBe("answered");
    await expect(
      enqueueTrackedMutationIpc("mastra_agent_turn_cancel", cancel),
    ).resolves.toBe("cancelled");
    expect(answer).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();

    gates.forEach(({ release }) => release());
    await Promise.all(queued);
  });

  it("tracks a turn answer admitted after drain starts and waits for it", async () => {
    let releaseBlocker!: () => void;
    const blocker = enqueueIpc(
      "blocked-mutation",
      () =>
        new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        }),
      null,
      "mutation",
    );
    let releaseAnswer!: () => void;
    const answer = new Promise<string>((resolve) => {
      releaseAnswer = () => resolve("answered");
    });
    let drained = false;
    const drain = flushQuiescenceProviderStage("ipc-actual-tasks").then(() => {
      drained = true;
    });

    await Promise.resolve();
    expect(drained).toBe(false);
    const caller = enqueueTrackedMutationIpc(
      "mastra_agent_turn_answer",
      () => answer,
    );
    releaseBlocker();
    await Promise.resolve();
    expect(drained).toBe(false);
    releaseAnswer();
    await expect(caller).resolves.toBe("answered");
    await expect(blocker).resolves.toBeUndefined();
    await expect(drain).resolves.toBeUndefined();
    expect(drained).toBe(true);
  });

  it("rejects a turn answer admitted under the mutation barrier", async () => {
    const releaseBarrier = acquireIpcMutationAdmissionBarrier();
    const answer = vi.fn(async () => "answered");
    await expect(
      enqueueTrackedMutationIpc("mastra_agent_turn_answer", answer),
    ).rejects.toMatchObject({
      message: expect.stringContaining("IPC_MUTATION_CANCELLED"),
    });
    expect(answer).not.toHaveBeenCalled();
    releaseBarrier();
  });

  it("完了通知の再送待ちは最後の書込み遮断が解除された時だけ起こす", async () => {
    expect(waitForIpcMutationBarrierRelease()).toBeNull();
    const first = acquireIpcMutationAdmissionBarrier();
    const second = acquireIpcMutationAdmissionBarrier();
    const wake = vi.fn();
    const waiting = waitForIpcMutationBarrierRelease()!.then(wake);
    first();
    first();
    await Promise.resolve();
    expect(wake).not.toHaveBeenCalled();
    second();
    await waiting;
    expect(wake).toHaveBeenCalledOnce();
    expect(waitForIpcMutationBarrierRelease()).toBeNull();
  });

  it("starts timeout when execution begins, not while queued", async () => {
    vi.useFakeTimers();

    const blockers = Array.from({ length: 4 }, () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { gate, release };
    });

    for (const blocker of blockers) {
      void enqueueIpc("block", () => blocker.gate.then(() => "blocked"), 100);
    }

    const queued = enqueueIpc("queued", () => Promise.resolve("ok"), 100);

    await vi.advanceTimersByTimeAsync(99);
    blockers.forEach((b) => b.release());
    await expect(queued).resolves.toBe("ok");

    vi.useRealTimers();
  });

  it("keeps a timed-out task's slot until its actual run settles", async () => {
    vi.useFakeTimers();

    const blockers = Array.from({ length: 4 }, () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { gate, release };
    });
    const timedOut = blockers.map((blocker, index) =>
      enqueueIpc(
        `block-${index}`,
        () => blocker.gate.then(() => index),
        100,
      ).catch((error: unknown) => error),
    );
    const fifthRun = vi.fn(async () => "fifth");
    const fifth = enqueueIpc("fifth", fifthRun, 100);

    await vi.advanceTimersByTimeAsync(100);
    const timeoutResults = await Promise.all(timedOut);
    expect(
      timeoutResults.every(
        (result) =>
          result instanceof Error && result.message.includes("IPC timeout"),
      ),
    ).toBe(true);
    expect(fifthRun).not.toHaveBeenCalled();

    blockers[0]!.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(fifthRun).toHaveBeenCalledOnce();
    await expect(fifth).resolves.toBe("fifth");

    blockers.slice(1).forEach((blocker) => blocker.release());
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
  });

  it("does not let an unabortable timed-out read block strict quiescence", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const actual = new Promise<string>((resolve) => {
      release = () => resolve("late result");
    });

    const caller = enqueueIpc("read-only", () => actual, 100, "read").catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(100);
    await expect(caller).resolves.toMatchObject({
      message: "IPC timeout after 100ms: read-only",
    });

    await expect(
      flushQuiescenceProviderStage("ipc-actual-tasks"),
    ).resolves.toBeUndefined();

    release();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
  });

  it("does not wait for an optional read while draining strict quiescence", async () => {
    const caller = enqueueIpc(
      "foreshadow_get_scene_context",
      async () => {
        throw new Error("D2A_EGRESS_DENIED: plaintext-publication");
      },
      null,
      "read",
    ).catch((error: unknown) => error);

    await expect(
      flushQuiescenceProviderStage("ipc-actual-tasks"),
    ).resolves.toBeUndefined();
    await expect(caller).resolves.toMatchObject({
      message: expect.stringContaining("IPC_READ_CANCELLED"),
    });
  });

  it("keeps a required mutation denial as a quiescence failure", async () => {
    const caller = enqueueIpc(
      "save_scene_body_bundle",
      async () => {
        throw new Error("D2A_EGRESS_DENIED: native-mutation");
      },
      null,
      "mutation",
    ).catch((error: unknown) => error);

    const stageError = await flushQuiescenceProviderStage(
      "ipc-actual-tasks",
    ).catch((error: unknown) => error);
    expect(stageError).toMatchObject({
      name: "QuiescenceProviderStageError",
      providerFailures: [
        {
          originalError: expect.objectContaining({
            message: "D2A_EGRESS_DENIED: native-mutation",
          }),
        },
      ],
    });
    await expect(caller).resolves.toMatchObject({
      message: "D2A_EGRESS_DENIED: native-mutation",
    });
  });

  it("reserves a slot for mutations when three timed-out reads never settle", async () => {
    vi.useFakeTimers();
    const readGates = Array.from({ length: 4 }, () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { gate, release };
    });

    const readCallers = readGates.map((gate, index) =>
      enqueueIpc(`read-${index}`, () => gate.gate, 100, "read").catch(
        (error: unknown) => error,
      ),
    );
    const mutationRun = vi.fn(async () => "saved");
    const mutation = enqueueIpc("save", mutationRun, null, "mutation");

    await vi.advanceTimersByTimeAsync(0);
    expect(mutationRun).toHaveBeenCalledOnce();
    await expect(mutation).resolves.toBe("saved");

    await vi.advanceTimersByTimeAsync(100);
    expect(
      (await Promise.all(readCallers.slice(0, 3))).every(
        (result) => result instanceof Error,
      ),
    ).toBe(true);
    expect(readCallers[3]).not.toBeUndefined();

    readGates.forEach((gate) => gate.release());
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
  });

  it("bounds derived index work and keeps a slot available for manuscript mutations", async () => {
    const derivedGates = Array.from({ length: 2 }, () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { gate, release };
    });
    const firstDerivedRun = vi.fn(() => derivedGates[0]!.gate);
    const secondDerivedRun = vi.fn(() => derivedGates[1]!.gate);
    const firstDerived = enqueueIpc(
      "semantic_reindex_all",
      firstDerivedRun,
      null,
      "derived",
    );
    const secondDerived = enqueueIpc(
      "semantic_index_scene",
      secondDerivedRun,
      null,
      "derived",
    );
    const mutationRun = vi.fn(async () => "saved");
    const mutation = enqueueIpc("save_scene", mutationRun, null, "mutation");

    await Promise.resolve();
    expect(firstDerivedRun).toHaveBeenCalledOnce();
    expect(secondDerivedRun).not.toHaveBeenCalled();
    await expect(mutation).resolves.toBe("saved");

    // Derived indexes are rebuildable and must not hold document quiescence.
    await expect(
      flushQuiescenceProviderStage("ipc-actual-tasks"),
    ).resolves.toBeUndefined();

    derivedGates[0]!.release();
    await firstDerived;
    await vi.waitFor(() => expect(secondDerivedRun).toHaveBeenCalledOnce());
    derivedGates[1]!.release();
    await secondDerived;
  });

  it("cancels derived callers without releasing their actual native slot early", async () => {
    let releaseDerived!: () => void;
    const actualDerived = new Promise<void>((resolve) => {
      releaseDerived = resolve;
    });
    const firstRun = vi.fn(() => actualDerived);
    const secondRun = vi.fn(async () => "second");
    const firstCaller = enqueueIpc(
      "semantic_reindex_all",
      firstRun,
      null,
      "derived",
    ).catch((error: unknown) => error);
    const secondCaller = enqueueIpc(
      "semantic_index_scene",
      secondRun,
      null,
      "derived",
    ).catch((error: unknown) => error);

    cancelDerivedIpcCallersForLifecycle();

    await expect(firstCaller).resolves.toMatchObject({
      message: expect.stringContaining("IPC_DERIVED_CANCELLED"),
    });
    await expect(secondCaller).resolves.toMatchObject({
      message: expect.stringContaining("IPC_DERIVED_CANCELLED"),
    });
    expect(firstRun).toHaveBeenCalledOnce();
    expect(secondRun).not.toHaveBeenCalled();

    // The single derived lane remains owned by the real native task.
    const lateRun = vi.fn(async () => "late");
    const late = enqueueIpc("codex_reindex_all", lateRun, null, "derived");
    expect(lateRun).not.toHaveBeenCalled();
    releaseDerived();
    await vi.waitFor(() => expect(lateRun).toHaveBeenCalledOnce());
    await expect(late).resolves.toBe("late");
  });

  it("lets only the pair of the running derived item join it, one extra item at most (RS-JOIN, DR-RSJ-2)", async () => {
    const gate = () => {
      let release!: () => void;
      const promise = new Promise<string>((resolve) => {
        release = () => resolve("done");
      });
      return { promise, release };
    };
    const ir = gate();
    const graph = gate();
    const irRun = vi.fn(() => ir.promise);
    const graphRun = vi.fn(() => graph.promise);
    const otherPairRun = vi.fn(async () => "other");
    const secondPairRun = vi.fn(async () => "second");
    const beginRun = vi.fn(async () => "begin");
    const irCall = enqueueIpc(
      "related_scenes_continue",
      irRun,
      null,
      "derived",
      "ticket-1",
    );
    // Queued first: neither a pairless item nor another operation's pair joins.
    const begin = enqueueIpc("related_scenes_begin", beginRun, null, "derived");
    const otherPair = enqueueIpc(
      "related_scenes_graph_continue",
      otherPairRun,
      null,
      "derived",
      "ticket-2",
    );
    const graphCall = enqueueIpc(
      "related_scenes_graph_continue",
      graphRun,
      null,
      "derived",
      "ticket-1",
    );
    // A second item of the same pair waits: the extra slot is one.
    const secondPair = enqueueIpc(
      "related_scenes_graph_continue",
      secondPairRun,
      null,
      "derived",
      "ticket-1",
    );
    await Promise.resolve();
    expect(irRun).toHaveBeenCalledOnce();
    expect(graphRun).toHaveBeenCalledOnce();
    expect(beginRun).not.toHaveBeenCalled();
    expect(otherPairRun).not.toHaveBeenCalled();
    expect(secondPairRun).not.toHaveBeenCalled();

    // The IR continue ends; the Graph await keeps the one derived slot, so the
    // rest still wait (the pair's partner is gone).
    ir.release();
    await irCall;
    await Promise.resolve();
    expect(beginRun).not.toHaveBeenCalled();
    expect(secondPairRun).not.toHaveBeenCalled();
    graph.release();
    await graphCall;
    await expect(begin).resolves.toBe("begin");
    await expect(otherPair).resolves.toBe("other");
    await expect(secondPair).resolves.toBe("second");
    expect(beginRun).toHaveBeenCalledOnce();
  });

  it("never runs two items of the same command and pair together (RS-JOIN, DR-RSJ-2)", async () => {
    let release!: () => void;
    const firstRun = vi.fn(
      () =>
        new Promise<string>((resolve) => (release = () => resolve("first"))),
    );
    const secondRun = vi.fn(async () => "second");
    const first = enqueueIpc(
      "related_scenes_continue",
      firstRun,
      null,
      "derived",
      "ticket-1",
    );
    const second = enqueueIpc(
      "related_scenes_continue",
      secondRun,
      null,
      "derived",
      "ticket-1",
    );
    await Promise.resolve();
    expect(firstRun).toHaveBeenCalledOnce();
    expect(secondRun).not.toHaveBeenCalled();
    release();
    await expect(first).resolves.toBe("first");
    await expect(second).resolves.toBe("second");
  });

  it("cancels a joined pair item with the derived callers (RS-JOIN, DR-RSJ-2)", async () => {
    let releaseIr!: () => void;
    let releaseGraph!: () => void;
    const irRun = vi.fn(
      () => new Promise<void>((resolve) => (releaseIr = resolve)),
    );
    const graphRun = vi.fn(
      () => new Promise<void>((resolve) => (releaseGraph = resolve)),
    );
    const irCaller = enqueueIpc(
      "related_scenes_continue",
      irRun,
      null,
      "derived",
      "ticket-1",
    ).catch((error: unknown) => error);
    const graphCaller = enqueueIpc(
      "related_scenes_graph_continue",
      graphRun,
      null,
      "derived",
      "ticket-1",
    ).catch((error: unknown) => error);
    await Promise.resolve();
    expect(graphRun).toHaveBeenCalledOnce();

    cancelDerivedIpcCallersForLifecycle();
    await expect(irCaller).resolves.toMatchObject({
      message: expect.stringContaining("IPC_DERIVED_CANCELLED"),
    });
    await expect(graphCaller).resolves.toMatchObject({
      message: expect.stringContaining("IPC_DERIVED_CANCELLED"),
    });
    // Both actual tasks keep their slots until they settle.
    const lateRun = vi.fn(async () => "late");
    const late = enqueueIpc("codex_reindex_all", lateRun, null, "derived");
    releaseIr();
    await Promise.resolve();
    expect(lateRun).not.toHaveBeenCalled();
    releaseGraph();
    await expect(late).resolves.toBe("late");
  });

  it("rejects new derived work while a lifecycle admission barrier is active", async () => {
    const releaseBarrier = acquireIpcDerivedAdmissionBarrier();
    const run = vi.fn(async () => "not-started");

    await expect(
      enqueueIpc("semantic_index_scene", run, null, "derived"),
    ).rejects.toThrow("IPC_DERIVED_CANCELLED");
    expect(run).not.toHaveBeenCalled();

    releaseBarrier();
    await expect(
      enqueueIpc("semantic_index_scene", run, null, "derived"),
    ).resolves.toBe("not-started");
    expect(run).toHaveBeenCalledOnce();
  });

  it("cancels old-scope read callers and removes queued reads before lifecycle mutation", async () => {
    const readGates = Array.from({ length: 3 }, () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { gate, release };
    });
    const activeCallers = readGates.map((gate, index) =>
      enqueueIpc(`active-read-${index}`, () => gate.gate, 10_000, "read").catch(
        (error: unknown) => error,
      ),
    );
    const queuedReadRun = vi.fn(async () => "wrong-workspace");
    const queuedCaller = enqueueIpc(
      "queued-read",
      queuedReadRun,
      10_000,
      "read",
    ).catch((error: unknown) => error);

    await expect(
      flushQuiescenceProviderStage("ipc-actual-tasks"),
    ).resolves.toBeUndefined();
    expect(queuedReadRun).not.toHaveBeenCalled();
    await expect(queuedCaller).resolves.toMatchObject({
      message: expect.stringContaining("cancelled before lifecycle transition"),
    });
    expect(
      (await Promise.all(activeCallers)).every(
        (result) =>
          result instanceof Error &&
          result.message.includes("cancelled before lifecycle transition"),
      ),
    ).toBe(true);

    const lifecycleRun = vi.fn(async () => "opened");
    await expect(
      enqueueIpc("open-workspace", lifecycleRun, null, "mutation"),
    ).resolves.toBe("opened");
    expect(lifecycleRun).toHaveBeenCalledOnce();

    readGates.forEach((gate) => gate.release());
    await Promise.resolve();
    await Promise.resolve();
  });
});
