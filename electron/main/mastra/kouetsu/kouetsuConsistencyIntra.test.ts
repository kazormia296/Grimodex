import { describe, expect, it } from "vitest";
import { runKouetsuConsistencyIntra } from "./kouetsuConsistencyIntra.js";

const scenes = ["a", "b", "c", "d", "e"].map((id) => ({ id, text: id }));
const noChange = () => false;
const saveNone = async () => {};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

describe("runKouetsuConsistencyIntra", () => {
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

  it("stops consistency after a body change while intra finishes its scenes", async () => {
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
      isBodyChanged: (scene) => scene.id === "e",
    });
    expect(result.consistency.kind).toBe("failed");
    expect(
      sent.filter((entry) => entry.startsWith("consistency:")),
    ).toHaveLength(4);
    expect(
      sent.filter((entry) => entry.startsWith("intra_scene:")),
    ).toHaveLength(5);
  });

  it("does not dispatch new multi sends after cancellation", async () => {
    const controller = new AbortController();
    const sent: string[] = [];
    const first = deferred<string>();
    const second = deferred<string>();
    const run = runKouetsuConsistencyIntra<string>({
      scenes,
      mode: "multi",
      signal: controller.signal,
      send: async (_effect, scene, accepted) => {
        sent.push(scene.id);
        accepted();
        return sent.length === 1 ? first.promise : second.promise;
      },
      save: saveNone,
      isBodyChanged: noChange,
    });
    controller.abort();
    first.resolve("one");
    second.resolve("two");
    const result = await run;
    expect(sent).toHaveLength(4);
    expect(result.consistency.kind).toBe("cancelled");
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
    expect(partial.consistency.kind).toBe("failed");
    expect(partial.consistency.summary).toContain("1/3");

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

  it("saves results in input order, only through the contiguous prefix", async () => {
    const saves: string[] = [];
    const replies = scenes.slice(0, 3).map(() => deferred<string>());
    const run = runKouetsuConsistencyIntra<string>({
      scenes: scenes.slice(0, 3),
      mode: "multi",
      signal: new AbortController().signal,
      send: async (_effect, scene, accepted) => {
        accepted();
        return replies[scenes.indexOf(scene)]!.promise;
      },
      save: async (effect, scene) => {
        if (effect === "consistency") saves.push(scene.id);
      },
      isBodyChanged: noChange,
    });
    replies[2]!.resolve("c");
    replies[1]!.resolve("b");
    expect(saves).toEqual([]);
    replies[0]!.resolve("a");
    await run;
    expect(saves).toEqual(["a", "b", "c"]);
  });
});
