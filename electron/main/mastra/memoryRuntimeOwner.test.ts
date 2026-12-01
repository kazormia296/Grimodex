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
