import { describe, expect, it } from "vitest";
import { runKouetsuConsistencyIntra } from "./kouetsuConsistencyIntra.js";

const scenes = ["a", "b", "c", "d", "e"].map((id) => ({ id, text: id }));
const noChange = () => false;
const saveNone = async () => {};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("runKouetsuConsistencyIntra", () => {
  it("runs both single sends in parallel", async () => {
    const started = new Set<string>();
    const waits = [deferred<string>(), deferred<string>()];
    let index = 0;
    const run = runKouetsuConsistencyIntra<string>({
      scenes: [scenes[0]!],
      mode: "single",
      signal: new AbortController().signal,
      send: async (effect, _scene, accepted) => {
        started.add(effect);
        accepted();
        return waits[index++]!.promise;
      },
      save: saveNone,
      isBodyChanged: noChange,
    });
    for (let attempt = 0; attempt < 10 && started.size < 2; attempt += 1)
      await Promise.resolve();
    expect(started).toEqual(new Set(["consistency", "intra_scene"]));
    waits.forEach((wait) => wait.resolve("ok"));
    await run;
  });

  it("starts both runs before either finishes", async () => {
    const started = new Set<string>();
    const waits = [deferred<string>(), deferred<string>()];
    let index = 0;
    const run = runKouetsuConsistencyIntra<string>({
      scenes: [scenes[0]!],
      mode: "multi",
      signal: new AbortController().signal,
      send: async (effect, _scene, accepted) => {
        started.add(effect);
        accepted();
        return waits[index++]!.promise;
      },
      save: saveNone,
      isBodyChanged: noChange,
    });
    for (let attempt = 0; attempt < 10 && started.size < 2; attempt += 1)
      await Promise.resolve();
    expect(started).toEqual(new Set(["consistency", "intra_scene"]));
    waits.forEach((wait) => wait.resolve("ok"));
    await run;
  });

  it("skips intra when consistency is not accepted", async () => {
    let sends = 0;
    const result = await runKouetsuConsistencyIntra<string>({
      scenes: [scenes[0]!],
      mode: "multi",
      signal: new AbortController().signal,
      send: async () => {
        sends += 1;
        throw new Error("not accepted");
      },
      save: saveNone,
      isBodyChanged: noChange,
    });
    expect(result.intra.kind).toBe("skipped");
    expect(sends).toBe(1);
  });

  it("checks empty multi scenes without sending them", async () => {
    const emptyScenes = [{ id: "blank", text: "  " }];
    const sent: string[] = [];
    const checked: string[] = [];
    const result = await runKouetsuConsistencyIntra<string>({
      scenes: emptyScenes,
      mode: "multi",
      signal: new AbortController().signal,
      send: async (effect) => {
        sent.push(effect);
        return "ok";
      },
      save: saveNone,
      isBodyChanged: (scene) => {
        checked.push(scene.id);
        return true;
      },
    });
    expect(sent).toEqual([]);
    expect(checked).toEqual(["blank"]);
    expect(result).toEqual({
      consistency: { kind: "failed", savedCount: 0, summary: "本文が変わりました" },
      intra: { kind: "skipped", savedCount: 0 },
    });
  });

  it("completes intra when consistency accepts only empty scenes", async () => {
    const result = await runKouetsuConsistencyIntra<string>({
      scenes: [{ id: "blank", text: "  " }],
      mode: "multi",
      signal: new AbortController().signal,
      send: async () => "ok",
      save: saveNone,
      isBodyChanged: noChange,
    });
    expect(result).toEqual({
      consistency: { kind: "done", savedCount: 0 },
      intra: { kind: "done", savedCount: 0 },
    });
  });

  it("checks empty scenes but excludes them from failure totals", async () => {
    const mixed = [scenes[0]!, { id: "blank", text: "" }];
    const checked: string[] = [];
    const sent: string[] = [];
    const result = await runKouetsuConsistencyIntra<string>({
      scenes: mixed,
      mode: "multi",
      signal: new AbortController().signal,
      send: async (effect, scene, accepted) => {
        sent.push(`${effect}:${scene.id}`);
        accepted();
        if (effect === "consistency") throw new Error("bad");
        return "ok";
      },
      save: saveNone,
      isBodyChanged: (scene) => {
        checked.push(scene.id);
        return false;
      },
    });
    expect(checked).toEqual(["a", "blank"]);
    expect(sent).toEqual(["consistency:a", "intra_scene:a"]);
    expect(result.consistency).toEqual({
      kind: "failed",
      savedCount: 0,
      summary: "全 1 シーンの解析に失敗しました。最初のエラー: bad",
    });
  });

  it("checks every scene before sending and skips intra when changed", async () => {
    let checks = 0;
    const sent: string[] = [];
    const result = await runKouetsuConsistencyIntra<string>({
      scenes,
      mode: "multi",
      signal: new AbortController().signal,
      send: async (effect, scene, accepted) => {
        sent.push(`${effect}:${scene.id}`);
        accepted();
        return scene.id;
      },
      save: saveNone,
      isBodyChanged: (scene) => {
        checks += 1;
        return scene.id === "e";
      },
    });
    expect(checks).toBe(5);
    expect(sent).toEqual([]);
    expect(result.consistency.kind).toBe("failed");
    expect(result.intra.kind).toBe("skipped");
  });

  it("checks each scene before sending", async () => {
    let checks = 0;
    const result = await runKouetsuConsistencyIntra<string>({
      scenes,
      mode: "multi",
      signal: new AbortController().signal,
      send: async (_effect, _scene, accepted) => {
        accepted();
        return "ok";
      },
      save: saveNone,
      isBodyChanged: () => {
        checks += 1;
        return false;
      },
    });
    expect(checks).toBe(scenes.length);
    expect(result.consistency.kind).toBe("done");
  });

  it("does not dispatch a fifth multi send after cancellation", async () => {
    const controller = new AbortController();
    const sent: string[] = [];
    const waits = scenes.slice(0, 4).map(() => deferred<string>());
    const run = runKouetsuConsistencyIntra<string>({
      scenes,
      mode: "multi",
      signal: controller.signal,
      send: async (effect, scene, accepted) => {
        if (effect === "consistency") sent.push(scene.id);
        accepted();
        return waits[scenes.indexOf(scene)]!.promise;
      },
      save: saveNone,
      isBodyChanged: noChange,
    });
    for (let attempt = 0; attempt < 10 && sent.length < 4; attempt += 1)
      await Promise.resolve();
    expect(sent).toEqual(["a", "b", "c", "d"]);
    controller.abort();
    waits[0]!.resolve("one");
    waits.slice(1).forEach((wait) => wait.resolve("ok"));
    const result = await run;
    expect(sent).toEqual(["a", "b", "c", "d"]);
    expect(result.consistency.kind).toBe("cancelled");
  });

  it("rechecks cancellation after the body check", async () => {
    const controller = new AbortController();
    const checked = deferred<boolean>();
    let checkStarted!: () => void;
    const started = new Promise<void>((resolve) => (checkStarted = resolve));
    const sent: string[] = [];
    const run = runKouetsuConsistencyIntra<string>({
      scenes,
      mode: "multi",
      signal: controller.signal,
      send: async (effect, _scene, accepted) => {
        sent.push(effect);
        accepted();
        return "ok";
      },
      save: saveNone,
      isBodyChanged: () => {
        checkStarted();
        return checked.promise;
      },
    });
    await started;
    controller.abort();
    checked.resolve(false);
    const result = await run;
    expect(sent).toEqual([]);
    expect(result.consistency.kind).toBe("cancelled");
    expect(result.intra.kind).toBe("skipped");
  });

  it("counts successful saves for each effect", async () => {
    const result = await runKouetsuConsistencyIntra<string>({
      scenes: scenes.slice(0, 2),
      mode: "multi",
      signal: new AbortController().signal,
      send: async (_effect, scene, accepted) => {
        accepted();
        return scene.id;
      },
      save: saveNone,
      isBodyChanged: noChange,
    });
    expect(result.consistency).toEqual({ kind: "done", savedCount: 2 });
    expect(result.intra).toEqual({ kind: "done", savedCount: 2 });
  });

  it("reports save failures in the attempted total", async () => {
    const result = await runKouetsuConsistencyIntra<string>({
      scenes: [scenes[0]!],
      mode: "multi",
      signal: new AbortController().signal,
      send: async (_effect, _scene, accepted) => {
        accepted();
        return "ok";
      },
      save: async (effect) => {
        if (effect === "consistency") throw new Error("save failed");
      },
      isBodyChanged: noChange,
    });
    expect(result.consistency).toEqual({
      kind: "failed",
      savedCount: 0,
      summary: "全 1 シーンの解析に失敗しました。最初のエラー: save failed",
    });
    expect(result.intra).toEqual({ kind: "done", savedCount: 1 });
  });

  it("cancels after a send failure when a later save succeeds", async () => {
    const controller = new AbortController();
    const saveStarted = deferred<void>();
    const saveResult = deferred<void>();
    const resultPromise = runKouetsuConsistencyIntra<string>({
      scenes: scenes.slice(0, 2),
      mode: "multi",
      signal: controller.signal,
      send: async (effect, scene, accepted) => {
        if (effect === "consistency") {
          accepted();
          return "ok";
        }
        if (scene.id === "a") throw new Error("send failed");
        return "ok";
      },
      save: async (effect) => {
        if (effect === "intra_scene") {
          saveStarted.resolve();
          await saveResult.promise;
        }
      },
      isBodyChanged: noChange,
    });
    await saveStarted.promise;
    controller.abort();
    saveResult.resolve();
    const result = await resultPromise;
    expect(result.intra).toEqual({ kind: "cancelled", savedCount: 1 });
  });

  it("cancels when a save fails after cancellation", async () => {
    const controller = new AbortController();
    const saveStarted = deferred<void>();
    const saveResult = deferred<void>();
    const run = runKouetsuConsistencyIntra<string>({
      scenes: [scenes[0]!],
      mode: "multi",
      signal: controller.signal,
      send: async (_effect, _scene, accepted) => {
        accepted();
        return "ok";
      },
      save: async (effect) => {
        if (effect === "consistency") {
          saveStarted.resolve();
          await saveResult.promise;
        }
      },
      isBodyChanged: noChange,
    });
    await saveStarted.promise;
    controller.abort();
    saveResult.reject(new Error("save failed"));
    const result = await run;
    expect(result.consistency).toEqual({ kind: "cancelled", savedCount: 0 });
  });

  it("stops when an empty scene body changed", async () => {
    const sent: string[] = [];
    const result = await runKouetsuConsistencyIntra<string>({
      scenes: [{ id: "blank", text: "" }],
      mode: "multi",
      signal: new AbortController().signal,
      send: async (effect) => {
        sent.push(effect);
        return "ok";
      },
      save: saveNone,
      isBodyChanged: () => true,
    });
    expect(sent).toEqual([]);
    expect(result.consistency).toEqual({
      kind: "failed",
      savedCount: 0,
      summary: "本文が変わりました",
    });
  });

  it("reports one-scene send failures", async () => {
    const result = await runKouetsuConsistencyIntra<string>({
      scenes: [scenes[0]!],
      mode: "single",
      signal: new AbortController().signal,
      send: async (effect, _scene, accepted) => {
        accepted();
        if (effect === "consistency") throw new Error("send failed");
        return "ok";
      },
      save: saveNone,
      isBodyChanged: noChange,
    });
    expect(result.consistency).toEqual({
      kind: "failed",
      savedCount: 0,
      summary: "send failed",
    });
    expect(result.intra).toEqual({ kind: "done", savedCount: 1 });
  });

  it("returns done when every send succeeds before cancellation", async () => {
    const controller = new AbortController();
    const result = await runKouetsuConsistencyIntra<string>({
      scenes: [scenes[0]!],
      mode: "multi",
      signal: controller.signal,
      send: async (_effect, scene, accepted) => {
        accepted();
        return scene.id;
      },
      save: async (effect) => {
        if (effect === "intra_scene") controller.abort();
      },
      isBodyChanged: noChange,
    });
    expect(result.consistency.kind).toBe("done");
    expect(result.intra.kind).toBe("done");
  });

  it("reports cancellation during intra processing", async () => {
    const controller = new AbortController();
    const intraWait = deferred<string>();
    const intraStarted = deferred<void>();
    const run = runKouetsuConsistencyIntra<string>({
      scenes: [scenes[0]!],
      mode: "multi",
      signal: controller.signal,
      send: async (effect, _scene, accepted) => {
        accepted();
        if (effect === "intra_scene") {
          intraStarted.resolve();
          return intraWait.promise;
        }
        return "ok";
      },
      save: saveNone,
      isBodyChanged: noChange,
    });
    await intraStarted.promise;
    controller.abort();
    intraWait.resolve("ok");
    const result = await run;
    expect(result.intra).toEqual({ kind: "cancelled", savedCount: 1 });
  });

  it("fails consistency and skips intra when the body check throws", async () => {
    const result = await runKouetsuConsistencyIntra<string>({
      scenes,
      mode: "multi",
      signal: new AbortController().signal,
      send: async () => "ok",
      save: saveNone,
      isBodyChanged: () => {
        throw new Error("check failed");
      },
    });
    expect(result.consistency).toEqual({
      kind: "failed",
      savedCount: 0,
      summary: "check failed",
    });
    expect(result.intra.kind).toBe("skipped");
  });

  it("keeps single sends and saves even when already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const sent: string[] = [];
    const saved: string[] = [];
    await runKouetsuConsistencyIntra<string>({
      scenes: [scenes[0]!],
      mode: "single",
      signal: controller.signal,
      send: async (effect, scene, accepted) => {
        accepted();
        sent.push(`${effect}:${scene.id}`);
        return scene.id;
      },
      save: async (effect, scene) => {
        saved.push(`${effect}:${scene.id}`);
      },
      isBodyChanged: noChange,
    });
    expect(sent).toHaveLength(2);
    expect(saved).toHaveLength(2);
  });

  it("counts partial failures and fails when every scene fails", async () => {
    const partial = await runKouetsuConsistencyIntra<string>({
      scenes: scenes.slice(0, 3),
      mode: "multi",
      signal: new AbortController().signal,
      send: async (effect, scene, accepted) => {
        accepted();
        if (effect === "consistency" && scene.id === "a")
          throw new Error("bad");
        return scene.id;
      },
      save: saveNone,
      isBodyChanged: noChange,
    });
    expect(partial.consistency.kind).toBe("done");
    expect(partial.consistency.summary).toBe(
      "1/3 シーンの解析に失敗しました（他 2 シーンは完了）。最初のエラー: bad",
    );

    const all = await runKouetsuConsistencyIntra<string>({
      scenes: scenes.slice(0, 2),
      mode: "multi",
      signal: new AbortController().signal,
      send: async (effect, _scene, accepted) => {
        accepted();
        if (effect === "consistency") throw new Error("bad");
        return "ok";
      },
      save: saveNone,
      isBodyChanged: noChange,
    });
    expect(all.consistency.kind).toBe("failed");
    expect(all.consistency.summary).toContain("全 2 シーン");
  });

  it("saves only the contiguous input prefix with one save active", async () => {
    const saves: string[] = [];
    const replies = scenes.slice(0, 3).map(() => deferred<string>());
    const saveWaits = scenes.slice(0, 3).map(() => deferred<void>());
    let activeSaves = 0;
    let peakSaves = 0;
    const run = runKouetsuConsistencyIntra<string>({
      scenes: scenes.slice(0, 3),
      mode: "multi",
      signal: new AbortController().signal,
      send: async (_effect, scene, accepted) => {
        accepted();
        return replies[scenes.indexOf(scene)]!.promise;
      },
      save: async (effect, scene) => {
        if (effect !== "consistency") return;
        saves.push(scene.id);
        activeSaves += 1;
        peakSaves = Math.max(peakSaves, activeSaves);
        await saveWaits[scenes.indexOf(scene)]!.promise;
        activeSaves -= 1;
      },
      isBodyChanged: noChange,
    });
    replies[2]!.resolve("c");
    replies[1]!.resolve("b");
    for (let attempt = 0; attempt < 10; attempt += 1) await Promise.resolve();
    expect(saves).toEqual([]);
    replies[0]!.resolve("a");
    for (let attempt = 0; attempt < 10 && saves.length < 1; attempt += 1)
      await Promise.resolve();
    expect(saves).toEqual(["a"]);
    saveWaits[0]!.resolve();
    for (let attempt = 0; attempt < 10 && saves.length < 2; attempt += 1)
      await Promise.resolve();
    expect(saves).toEqual(["a", "b"]);
    saveWaits[1]!.resolve();
    for (let attempt = 0; attempt < 10 && saves.length < 3; attempt += 1)
      await Promise.resolve();
    expect(saves).toEqual(["a", "b", "c"]);
    saveWaits[2]!.resolve();
    await run;
    expect(peakSaves).toBe(1);
  });

  it("limits multi sends to four active requests", async () => {
    const waits = scenes.map(() => deferred<string>());
    const active = new Map<string, number>();
    const peakActive = new Map<string, number>();
    const run = runKouetsuConsistencyIntra<string>({
      scenes,
      mode: "multi",
      signal: new AbortController().signal,
      send: async (effect, scene, accepted) => {
        const count = (active.get(effect) ?? 0) + 1;
        active.set(effect, count);
        peakActive.set(effect, Math.max(peakActive.get(effect) ?? 0, count));
        accepted();
        const result = await waits[scenes.indexOf(scene)]!.promise;
        active.set(effect, count - 1);
        return result;
      },
      save: saveNone,
      isBodyChanged: noChange,
    });
    for (
      let attempt = 0;
      attempt < 10 &&
      ((peakActive.get("consistency") ?? 0) < 4 ||
        (peakActive.get("intra_scene") ?? 0) < 4);
      attempt += 1
    )
      await Promise.resolve();
    expect(peakActive.get("consistency")).toBe(4);
    expect(peakActive.get("intra_scene")).toBe(4);
    waits.forEach((wait) => wait.resolve("ok"));
    await run;
  });
});
