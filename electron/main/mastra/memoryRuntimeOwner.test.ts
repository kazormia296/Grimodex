import { deferred } from "../../test-fixtures/deferred.js";
import { describe, expect, it, vi } from "vitest";

import { MemoryRuntimeOwner } from "./memoryRuntimeOwner.js";
import type {
  NativeMemoryBackend,
  ScopedMemoryBackend,
} from "./napiMemoryBackend.js";

function fixture() {
  const write = vi
    .fn<NativeMemoryBackend["memoryMessageWrite"]>()
    .mockResolvedValue("saved");
  const backend: Pick<NativeMemoryBackend, "memoryMessageWrite"> = {
    memoryMessageWrite: write,
  };
  const owner = new MemoryRuntimeOwner(backend as NativeMemoryBackend);
  const save = () =>
    owner.withTurn(
      () => {},
      (scope) => scope.memoryMessageWrite({}),
    );
  return { owner, write, save };
}

describe("MemoryRuntimeOwner", () => {
  it("releases Native commands that throw or reject and preserves the original error", async () => {
    const { owner, write, save } = fixture();
    const failure = new Error("Native write failed");
    write
      .mockImplementationOnce(() => {
        throw failure;
      })
      .mockRejectedValueOnce(failure);
    await expect(save()).rejects.toBe(failure);
    expect(owner.inFlight).toBe(0);
    await expect(save()).rejects.toBe(failure);
    expect(owner.inFlight).toBe(0);
    await expect(save()).resolves.toBe("saved");
  });

  it("counts Native before a reentrant switch and discards the old result after resume", async () => {
    const { owner, write, save } = fixture();
    const finish: ((value: string) => void)[] = [];
    const hold = () => new Promise<string>((resolve) => finish.push(resolve));
    write.mockImplementationOnce(hold).mockImplementationOnce(() => {
      expect(owner.inFlight).toBe(2);
      const resume = owner.beginSwitch();
      resume();
      return hold();
    });
    const first = save();
    const second = save();
    const bounded = owner.waitForIdle();
    const otherWaiter = owner.waitForIdle();
    const idle = vi.fn();
    const actualIdle = otherWaiter.settled.then(idle);
    bounded.release();
    await bounded.settled;
    expect(idle).not.toHaveBeenCalled();
    expect(owner.inFlight).toBe(2);
    await expect(save()).rejects.toThrow("MEMORY_ADMISSION_CLOSED");
    expect(write).toHaveBeenCalledTimes(2);

    finish[0]("first old result");
    await expect(first).rejects.toThrow("ADAPTER_CLOSED");
    expect(idle).not.toHaveBeenCalled();
    expect(owner.inFlight).toBe(1);
    await expect(save()).rejects.toThrow("MEMORY_ADMISSION_CLOSED");
    finish[1]("second old result");
    await expect(second).rejects.toThrow("ADAPTER_CLOSED");
    await actualIdle;
    expect(idle).toHaveBeenCalledOnce();
    expect(owner.inFlight).toBe(0);
    await expect(save()).resolves.toBe("saved");
  });

  it("keeps an admitted conversation occupied across SDK awaits and detached Native commands", async () => {
    const { owner, write } = fixture();
    const scope = { workspaceId: "w", projectId: "p", threadId: "thread" };
    const live = () => true;
    const native = deferred<string>();
    const otherTurn = deferred<string>();
    write.mockReturnValueOnce(native.promise);
    const clear = vi.fn(async () => "cleared");
    let detached!: Promise<string>;
    await owner.withTurn(
      live,
      async (backend) => {
        detached = backend.memoryMessageWrite({});
      },
      live,
      scope,
    );
    const active = owner.withTurn(live, () => otherTurn.promise, live, scope);
    await expect(
      owner.withObservationClear(scope, live, clear),
    ).rejects.toThrow("MEMORY_ADMISSION_CLOSED");
    otherTurn.resolve("done");
    await active;
    await expect(
      owner.withObservationClear(scope, live, clear),
    ).rejects.toThrow("MEMORY_ADMISSION_CLOSED");
    expect(clear).not.toHaveBeenCalled();
    for (const peer of [
      { ...scope, workspaceId: "other-workspace" },
      { ...scope, projectId: "other-project" },
      { ...scope, threadId: "other-thread" },
    ]) {
      await expect(owner.withObservationClear(peer, live, clear)).resolves.toBe(
        "cleared",
      );
    }
    native.resolve("old write committed");
    await expect(detached).rejects.toThrow("ADAPTER_CLOSED");
    await expect(owner.withObservationClear(scope, live, clear)).resolves.toBe(
      "cleared",
    );
  });

  it("a pending clear excludes this conversation until Native settles, including a rejected clear", async () => {
    const { owner } = fixture();
    const scope = { workspaceId: "w", projectId: "p", threadId: "thread" };
    const native = deferred<string>();
    const live = () => true;
    const work = vi.fn(async () => "done");
    const clearing = owner.withObservationClear(
      scope,
      live,
      () => native.promise,
    );
    expect(owner.inFlight).toBe(1);
    await expect(owner.withTurn(live, work, live, scope)).rejects.toThrow(
      "MEMORY_ADMISSION_CLOSED",
    );
    await expect(owner.withObservationClear(scope, live, work)).rejects.toThrow(
      "MEMORY_ADMISSION_CLOSED",
    );
    expect(work).not.toHaveBeenCalled();
    await expect(
      owner.withTurn(live, work, live, { ...scope, threadId: "peer" }),
    ).resolves.toBe("done");
    native.reject(new Error("Native failure"));
    await expect(clearing).rejects.toThrow("Native failure");
    expect(owner.inFlight).toBe(0);
    await expect(owner.withTurn(live, work, live, scope)).resolves.toBe("done");
  });

  it.each(["switch", "event"] as const)(
    "a %s that replaces the binding releases only stale SDK work from the conversation",
    async (boundary) => {
      const { owner, write } = fixture();
      const scope = {
        workspaceId: "same-path",
        projectId: "p",
        threadId: "thread",
      };
      let oldIdentityCurrent = true;
      const live = () => true;
      const oldModel = deferred<void>();
      const newModel = deferred<void>();
      const clear = vi.fn(async () => "cleared");
      let oldBackend!: ScopedMemoryBackend;
      const oldTurn = owner.withTurn(
        live,
        async (backend) => {
          oldBackend = backend;
          await oldModel.promise;
        },
        () => oldIdentityCurrent,
        scope,
      );
      owner.observeWorkspaceChange();
      await expect(
        owner.withObservationClear(scope, live, clear),
      ).rejects.toThrow("MEMORY_ADMISSION_CLOSED");
      expect(owner.inFlight).toBe(0);
      if (boundary === "switch") {
        const resume = owner.beginSwitch();
        resume();
      } else {
        oldIdentityCurrent = false;
        owner.observeWorkspaceChange();
      }
      await expect(
        owner.withObservationClear(scope, live, clear),
      ).resolves.toBe("cleared");
      await expect(oldBackend.memoryMessageWrite({})).rejects.toThrow(
        "ADAPTER_CLOSED",
      );
      expect(write).not.toHaveBeenCalled();

      const newTurn = owner.withTurn(live, () => newModel.promise, live, scope);
      owner.observeWorkspaceChange();
      oldModel.resolve();
      await expect(oldTurn).rejects.toThrow("ADAPTER_CLOSED");
      await expect(
        owner.withObservationClear(scope, live, clear),
      ).rejects.toThrow("MEMORY_ADMISSION_CLOSED");
      newModel.resolve();
      await newTurn;
      await expect(
        owner.withObservationClear(scope, live, clear),
      ).resolves.toBe("cleared");
    },
  );

  it("an old-generation Native write blocks a clear until it settles, even if the old model is still pending", async () => {
    const { owner, write } = fixture();
    const scope = {
      workspaceId: "same-path",
      projectId: "p",
      threadId: "thread",
    };
    const native = deferred<string>();
    const model = deferred<void>();
    const live = () => true;
    let oldIdentityCurrent = true;
    let writeResult!: Promise<string>;
    write.mockReturnValueOnce(native.promise);
    const oldTurn = owner.withTurn(
      live,
      async (backend) => {
        writeResult = backend.memoryMessageWrite({});
        await model.promise;
      },
      () => oldIdentityCurrent,
      scope,
    );
    oldIdentityCurrent = false;
    owner.observeWorkspaceChange();
    const clear = vi.fn(async () => "cleared");
    await expect(
      owner.withObservationClear(scope, live, clear),
    ).rejects.toThrow("MEMORY_ADMISSION_CLOSED");
    expect(clear).not.toHaveBeenCalled();
    native.resolve("committed");
    await expect(writeResult).rejects.toThrow("ADAPTER_CLOSED");
    await expect(owner.withObservationClear(scope, live, clear)).resolves.toBe(
      "cleared",
    );
    model.resolve();
    await expect(oldTurn).rejects.toThrow("ADAPTER_CLOSED");
  });

  it("keeps overlapping switches and permanent closure independent of a repeated resume", async () => {
    const { owner, write, save } = fixture();
    const first = owner.beginSwitch();
    const second = owner.beginSwitch();
    first();
    first();
    await expect(save()).rejects.toThrow("MEMORY_ADMISSION_CLOSED");
    owner.close();
    second();
    await expect(save()).rejects.toThrow("MEMORY_ADMISSION_CLOSED");
    expect(write).not.toHaveBeenCalled();
  });

  it("revokes the Native view retained by a completed SDK turn", async () => {
    const { owner, write } = fixture();
    const retained = await owner.withTurn(
      () => {},
      async (scope) => scope,
    );
    await expect(retained.memoryMessageWrite({})).rejects.toThrow(
      "ADAPTER_CLOSED",
    );
    expect(write).not.toHaveBeenCalled();
  });

  it.each(["admission", "dispatch"] as const)(
    "rejects a generation change inside the %s liveness check",
    async (stage) => {
      const { owner, write } = fixture();
      let enteredWork = false;
      const assertTurnLive = () => {
        if (stage === "admission" || enteredWork) {
          const resume = owner.beginSwitch();
          resume();
        }
      };
      const work = vi.fn(async (scope: ScopedMemoryBackend) => {
        enteredWork = true;
        return scope.memoryMessageWrite({});
      });
      await expect(owner.withTurn(assertTurnLive, work)).rejects.toThrow(
        stage === "admission" ? "MEMORY_ADMISSION_CLOSED" : "ADAPTER_CLOSED",
      );
      expect(work).toHaveBeenCalledTimes(stage === "admission" ? 0 : 1);
      expect(write).not.toHaveBeenCalled();
    },
  );
});
