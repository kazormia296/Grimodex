import { describe, expect, it, vi } from "vitest";

import { runKouetsuTypo } from "./kouetsuTypoRun.js";

type Scene = { id: string; text: string };
const scenes: Scene[] = Array.from({ length: 5 }, (_, index) => ({
  id: String(index + 1),
  text: `text ${index + 1}`,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("runKouetsuTypo", () => {
  it("limits parallel sends to four and saves in input order", async () => {
    let active = 0;
    let maximum = 0;
    const saved: string[] = [];
    const gates = scenes.map(() => deferred<string>());
    const sent: string[] = [];
    const run = runKouetsuTypo({
      scenes,
      mode: "multi",
      signal: new AbortController().signal,
      send: vi.fn(async (scene) => {
        sent.push(scene.id);
        active += 1;
        maximum = Math.max(maximum, active);
        const value = await gates[Number(scene.id) - 1]!.promise;
        active -= 1;
        return value;
      }),
      save: vi.fn(async (scene) => {
        saved.push(scene.id);
      }),
    });
    await vi.waitFor(() => expect(maximum).toBe(4));
    expect(sent).toEqual(["1", "2", "3", "4"]);
    gates[1]!.resolve("2");
    await vi.waitFor(() => expect(sent).toHaveLength(5));
    expect(saved).toEqual([]);
    gates[0]!.resolve("1");
    await vi.waitFor(() => expect(saved).toEqual(["1", "2"]));
    gates[3]!.resolve("4");
    gates[2]!.resolve("3");
    await vi.waitFor(() => expect(active).toBe(1));
    gates[4]!.resolve("5");
    const result = await run;
    expect(maximum).toBe(4);
    expect(saved).toEqual(["1", "2", "3", "4", "5"]);
    expect(result).toEqual({ kind: "done", savedCount: 5 });
  });

  it("serializes saves in input order", async () => {
    const firstSave = deferred<void>();
    const saved: string[] = [];
    let activeSaves = 0;
    let maximumActiveSaves = 0;
    const save = vi.fn(async (scene: Scene) => {
      saved.push(scene.id);
      activeSaves += 1;
      maximumActiveSaves = Math.max(maximumActiveSaves, activeSaves);
      if (scene.id === "1") await firstSave.promise;
      activeSaves -= 1;
    });
    const secondSent = deferred<void>();
    const run = runKouetsuTypo({
      scenes: scenes.slice(0, 2),
      mode: "multi",
      signal: new AbortController().signal,
      send: async (scene) => {
        if (scene.id === "2") secondSent.resolve();
        return scene.id;
      },
      save,
    });

    await vi.waitFor(() => expect(saved).toEqual(["1"]));
    await secondSent.promise;
    expect(save).toHaveBeenCalledTimes(1);
    expect(saved).toEqual(["1"]);
    firstSave.resolve();

    const result = await run;
    expect(saved).toEqual(["1", "2"]);
    expect(maximumActiveSaves).toBe(1);
    expect(result).toEqual({ kind: "done", savedCount: 2 });
  });

  it("saves successful scenes around a failed scene", async () => {
    const saved: string[] = [];
    const result = await runKouetsuTypo({
      scenes: scenes.slice(0, 3),
      mode: "multi",
      signal: new AbortController().signal,
      send: async (scene) => {
        if (scene.id === "2") throw new Error("bad");
        return scene.id;
      },
      save: async (scene) => {
        saved.push(scene.id);
      },
    });
    expect(saved).toEqual(["1", "3"]);
    expect(result).toEqual({
      kind: "done",
      savedCount: 2,
      summary:
        "1/3 シーンの解析に失敗しました（他 2 シーンは完了）。最初のエラー: bad",
    });
  });

  it("returns failed when every attempted scene fails", async () => {
    const result = await runKouetsuTypo({
      scenes: scenes.slice(0, 2),
      mode: "multi",
      signal: new AbortController().signal,
      send: async () => {
        throw new Error("bad");
      },
      save: vi.fn(),
    });
    expect(result).toEqual({
      kind: "failed",
      savedCount: 0,
      summary: "全 2 シーンの解析に失敗しました。最初のエラー: bad",
    });
  });

  it("reports mixed blank, failed, and successful scenes as 1/2", async () => {
    const saved: string[] = [];
    const result = await runKouetsuTypo({
      scenes: [
        { id: "blank", text: " " },
        { id: "bad", text: "text" },
        { id: "good", text: "text" },
      ],
      mode: "multi",
      signal: new AbortController().signal,
      send: async (scene) => {
        if (scene.id === "bad") throw new Error("bad");
        return scene.id;
      },
      save: async (scene) => {
        saved.push(scene.id);
      },
    });
    expect(saved).toEqual(["good"]);
    expect(result).toEqual({
      kind: "done",
      savedCount: 1,
      summary:
        "1/2 シーンの解析に失敗しました（他 1 シーンは完了）。最初のエラー: bad",
    });
  });

  it("skips blank scenes and excludes them from the count", async () => {
    const sent: string[] = [];
    const result = await runKouetsuTypo({
      scenes: [
        { id: "a", text: "" },
        { id: "b", text: "text" },
      ],
      mode: "multi",
      signal: new AbortController().signal,
      send: async (scene) => {
        sent.push(scene.id);
        return scene.id;
      },
      save: async () => undefined,
    });
    expect(sent).toEqual(["b"]);
    expect(result).toEqual({ kind: "done", savedCount: 1 });
  });

  it("finishes normally when every scene is blank", async () => {
    const send = vi.fn();
    const result = await runKouetsuTypo({
      scenes: [{ id: "a", text: " " }],
      mode: "multi",
      signal: new AbortController().signal,
      send,
      save: vi.fn(),
    });
    expect(send).not.toHaveBeenCalled();
    expect(result).toEqual({ kind: "done", savedCount: 0 });
  });

  it("continues after a save failure", async () => {
    const saved: string[] = [];
    const result = await runKouetsuTypo({
      scenes: scenes.slice(0, 3),
      mode: "multi",
      signal: new AbortController().signal,
      send: async (scene) => scene.id,
      save: async (scene) => {
        if (scene.id === "2") throw new Error("disk");
        saved.push(scene.id);
      },
    });
    expect(saved).toEqual(["1", "3"]);
    expect(result).toEqual({
      kind: "done",
      savedCount: 2,
      summary:
        "1/3 シーンの解析に失敗しました（他 2 シーンは完了）。最初のエラー: disk",
    });
  });

  it("does not send when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const send = vi.fn();
    const result = await runKouetsuTypo({
      scenes,
      mode: "multi",
      signal: controller.signal,
      send,
      save: vi.fn(),
    });
    expect(send).not.toHaveBeenCalled();
    expect(result).toEqual({ kind: "cancelled", savedCount: 0 });
  });

  it("keeps done when abort follows full completion", async () => {
    const controller = new AbortController();
    const result = await runKouetsuTypo({
      scenes: scenes.slice(0, 2),
      mode: "multi",
      signal: controller.signal,
      send: async (scene) => scene.id,
      save: async () => {
        if (controller.signal.aborted) return;
        controller.abort();
      },
    });
    expect(result).toEqual({ kind: "done", savedCount: 2 });
  });

  it("collects active sends after abort without starting more", async () => {
    const controller = new AbortController();
    const gates = [deferred<string>(), deferred<string>(), deferred<string>()];
    const sent: string[] = [];
    const saved: string[] = [];
    const run = runKouetsuTypo({
      scenes: scenes.slice(0, 3),
      mode: "multi",
      signal: controller.signal,
      send: vi.fn(async (scene) => {
        sent.push(scene.id);
        return gates[Number(scene.id) - 1]!.promise;
      }),
      save: async (scene) => {
        saved.push(scene.id);
      },
    });
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    controller.abort();
    gates[2]!.resolve("3");
    gates[1]!.resolve("2");
    gates[0]!.resolve("1");
    const result = await run;
    expect(sent).toEqual(["1", "2", "3"]);
    expect(saved).toEqual(["1", "2", "3"]);
    expect(result).toEqual({ kind: "done", savedCount: 3 });
  });

  it("does not start a fifth send after abort while collecting four active sends", async () => {
    const controller = new AbortController();
    const gates = scenes.map(() => deferred<string>());
    const firstSave = deferred<void>();
    const sent: string[] = [];
    const saved: string[] = [];
    const run = runKouetsuTypo({
      scenes,
      mode: "multi",
      signal: controller.signal,
      send: vi.fn(async (scene) => {
        sent.push(scene.id);
        return gates[Number(scene.id) - 1]!.promise;
      }),
      save: async (scene) => {
        saved.push(scene.id);
        if (scene.id === "1") await firstSave.promise;
      },
    });
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    gates[0]!.resolve("1");
    await vi.waitFor(() => expect(saved).toEqual(["1"]));
    controller.abort();
    firstSave.resolve();
    gates[4]!.resolve("5");
    gates[1]!.reject(new Error("bad"));
    gates[2]!.resolve("3");
    gates[3]!.resolve("4");

    const result = await run;
    expect(sent).toHaveLength(4);
    expect(sent).not.toContain("5");
    expect(saved).toEqual(["1", "3", "4"]);
    expect(result).toEqual({ kind: "cancelled", savedCount: 3 });
  });

  it("cancels when only a blank scene remains unstarted", async () => {
    const controller = new AbortController();
    const gates = scenes.slice(0, 4).map(() => deferred<string>());
    const sent: string[] = [];
    const run = runKouetsuTypo({
      scenes: [...scenes.slice(0, 4), { id: "5", text: " " }],
      mode: "multi",
      signal: controller.signal,
      send: vi.fn(async (scene) => {
        sent.push(scene.id);
        return gates[Number(scene.id) - 1]!.promise;
      }),
      save: vi.fn(),
    });
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    controller.abort();
    gates.forEach((gate, index) => gate.resolve(String(index + 1)));
    expect(await run).toEqual({ kind: "cancelled", savedCount: 4 });
  });

  it("cancels when an active send fails after abort", async () => {
    const controller = new AbortController();
    const gates = scenes.slice(0, 4).map(() => deferred<string>());
    const sent: string[] = [];
    const run = runKouetsuTypo({
      scenes,
      mode: "multi",
      signal: controller.signal,
      send: vi.fn((scene) => {
        sent.push(scene.id);
        return gates[Number(scene.id) - 1]!.promise;
      }),
      save: vi.fn(),
    });
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    controller.abort();
    gates[0]!.resolve("1");
    gates[1]!.reject(new Error("bad"));
    gates[2]!.resolve("3");
    gates[3]!.resolve("4");
    expect(await run).toEqual({ kind: "cancelled", savedCount: 3 });
  });

  it("saves one successful single scene and skips a blank single scene", async () => {
    const save = vi.fn(async () => undefined);
    const send = vi.fn(async (scene: Scene) => scene.id);
    const result = await runKouetsuTypo({
      scenes: [scenes[0]!, { id: "blank", text: "  " }],
      mode: "single",
      signal: new AbortController().signal,
      send,
      save,
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(scenes[0], "1");
    expect(result).toEqual({ kind: "done", savedCount: 1 });

    const blankSave = vi.fn();
    const blankSend = vi.fn();
    const blankResult = await runKouetsuTypo({
      scenes: [{ id: "blank", text: "  " }],
      mode: "single",
      signal: new AbortController().signal,
      send: blankSend,
      save: blankSave,
    });
    expect(blankSend).not.toHaveBeenCalled();
    expect(blankSave).not.toHaveBeenCalled();
    expect(blankResult).toEqual({ kind: "done", savedCount: 0 });
  });

  it("rethrows the original single-scene error", async () => {
    const error = new Error("single failure");
    await expect(
      runKouetsuTypo({
        scenes: [scenes[0]!],
        mode: "single",
        signal: new AbortController().signal,
        send: async () => {
          throw error;
        },
        save: vi.fn(),
      }),
    ).rejects.toBe(error);
  });
});
