import { describe, expect, it, vi } from "vitest";

import { runKouetsuTypo } from "./kouetsuTypoRun.js";

type Scene = { id: string; text: string };
const scenes: Scene[] = Array.from({ length: 5 }, (_, index) => ({
  id: String(index + 1),
  text: `text ${index + 1}`,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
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
    gates[3]!.resolve("4");
    gates[2]!.resolve("3");
    gates[1]!.resolve("2");
    gates[0]!.resolve("1");
    await vi.waitFor(() => expect(active).toBe(1));
    gates[4]!.resolve("5");
    const result = await run;
    expect(maximum).toBe(4);
    expect(saved).toEqual(["1", "2", "3", "4", "5"]);
    expect(result).toMatchObject({ kind: "done", savedCount: 5 });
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
    expect(result).toMatchObject({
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
    expect(result).toMatchObject({
      kind: "failed",
      savedCount: 0,
      summary: "全 2 シーンの解析に失敗しました。最初のエラー: bad",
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
    expect(result).toMatchObject({ kind: "done", savedCount: 1 });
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
    expect(result).toMatchObject({ kind: "done", savedCount: 0 });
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
    expect(result).toMatchObject({
      kind: "done",
      savedCount: 2,
      summary: expect.stringContaining("1/3"),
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
    expect(result.kind).toBe("cancelled");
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
    expect(result.kind).toBe("done");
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
    expect(result.kind).toBe("done");
  });

  it("returns cancelled when abort leaves unsent scenes", async () => {
    const controller = new AbortController();
    const gates = scenes.slice(0, 4).map(() => deferred<string>());
    const sent: string[] = [];
    const saved: string[] = [];
    const run = runKouetsuTypo({
      scenes: scenes.slice(0, 5),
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
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    controller.abort();
    gates.forEach((gate, index) => gate.resolve(String(index + 1)));
    const result = await run;
    expect(sent).toHaveLength(4);
    expect(saved).toEqual(["1", "2", "3", "4"]);
    expect(result.kind).toBe("cancelled");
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
