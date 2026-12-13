import { describe, expect, it, vi } from "vitest";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import {
  beginSceneEditWrite,
  invalidatePendingSceneEditWrites,
  readSceneEditWrites,
} from "./sceneEditWrites.js";

const scene = { projectId: "project", sceneId: "scene" };
const owner = Symbol();

function accept(
  binding: string,
  document: () => symbol | undefined = () => owner,
) {
  return beginSceneEditWrite(
    "save_scene_body_bundle",
    {},
    () => binding,
    document,
  )!;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function holdNative() {
  const pending = deferred<string>();
  const backend = {
    saveSceneBodyBundle: vi.fn(() => pending.promise),
  } as unknown as NapiBackendLike;
  return { backend, ...pending };
}

describe("場面の実保存", () => {
  it("最初の await 前から検査中・列待ちを含め、発行の瞬間にも残数を切らさない", async () => {
    const read = () => readSceneEditWrites("queue");
    const validation = deferred<void>();
    const queue = deferred<void>();
    const native = holdNative();
    const atIssue = vi.fn(read);
    vi.mocked(native.backend.saveSceneBodyBundle!).mockImplementation(() => {
      atIssue();
      return native.promise;
    });
    const run = async () => {
      const write = accept("queue");
      try {
        await validation.promise;
        await queue.promise;
        return await write.wrap(native.backend)!.saveSceneBodyBundle!(scene);
      } finally {
        write.finish();
      }
    };
    const result = run();
    expect(read()).toEqual({
      total: 1,
      issued: 0,
      unclassified: 1,
      unknown: 0,
    });
    validation.resolve();
    await Promise.resolve();
    expect(read()).toMatchObject({ total: 1, issued: 0, unclassified: 1 });
    queue.resolve();
    await Promise.resolve();
    expect(atIssue.mock.results[0].value).toEqual({
      total: 1,
      issued: 1,
      unclassified: 0,
      unknown: 0,
    });
    native.resolve("saved");
    await expect(result).resolves.toBe("saved");
    expect(read().total).toBe(0);
  });

  it.each(["成功", "例外"])(
    "Native の%sで本人だけ一度減り、窓消滅・再読込・返答消失では減らない",
    async (end) => {
      let document: symbol | undefined = owner;
      const write = accept("old", () => document);
      const other = accept("old");
      const next = accept("new");
      const native = holdNative();
      const result = write.wrap(native.backend)!.saveSceneBodyBundle!(scene);
      document = Symbol();
      write.finish();
      document = undefined;
      write.finish();
      expect(readSceneEditWrites("old")).toMatchObject({ total: 2, issued: 1 });
      expect(readSceneEditWrites("old", scene).total).toBe(1);
      expect(readSceneEditWrites("new", scene).total).toBe(0);
      if (end === "成功") {
        native.resolve("saved");
        await expect(result).resolves.toBe("saved");
      } else {
        const error = new Error("worker failed");
        native.reject(error);
        await expect(result).rejects.toBe(error);
      }
      write.finish();
      expect(readSceneEditWrites("old")).toMatchObject({ total: 1, issued: 0 });
      expect(readSceneEditWrites("new").total).toBe(1);
      other.finish();
      next.finish();
    },
  );

  it("同じ場面 ID でも作品と旧束縛を分け、特定できない分は合計にだけ残す", async () => {
    const native = holdNative();
    const issue = (binding: string, payload: unknown) =>
      accept(binding).wrap(native.backend)!.saveSceneBodyBundle!(payload);
    const all = [
      issue("a", scene),
      issue("a", { ...scene, projectId: "other" }),
      issue("a", { ...scene, sceneId: "other" }),
      issue("a", {}),
      issue("b", scene),
    ];
    expect(readSceneEditWrites("a")).toMatchObject({
      total: 4,
      unclassified: 1,
    });
    expect(readSceneEditWrites("a", scene).total).toBe(1);
    expect(readSceneEditWrites("b", scene).total).toBe(1);
    native.resolve("saved");
    await Promise.all(all);
    expect(readSceneEditWrites("a").total).toBe(0);
    expect(readSceneEditWrites("b").total).toBe(0);
  });

  it("未発行だけ失効でき、遅着と二重発行で Native を呼ばない", async () => {
    const native = holdNative();
    const pending = accept("waiting");
    const late = pending.wrap(native.backend)!;
    const issued = accept("waiting").wrap(native.backend)!;
    const other = accept("other");
    const done = issued.saveSceneBodyBundle!(scene);
    invalidatePendingSceneEditWrites("waiting");
    invalidatePendingSceneEditWrites("waiting");
    expect(() => late.saveSceneBodyBundle!(scene)).toThrow();
    expect(() =>
      issued.saveSceneBodyBundle!({ ...scene, sceneId: "other" }),
    ).toThrow();
    expect(readSceneEditWrites("waiting", scene).total).toBe(1);
    pending.finish();
    expect(native.backend.saveSceneBodyBundle).toHaveBeenCalledOnce();
    expect(readSceneEditWrites("waiting").total).toBe(1);
    expect(readSceneEditWrites("other").total).toBe(1);
    native.resolve("saved");
    await done;
    expect(readSceneEditWrites("waiting").total).toBe(0);
    other.finish();
  });

  it("束縛が読めなくても発行を妨げず、不明のまま実決着を待つ", async () => {
    const write = beginSceneEditWrite(
      "save_scene_body_bundle",
      {},
      () => {
        throw new Error("not ready");
      },
      () => owner,
    )!;
    const native = holdNative();
    const done = write.wrap(native.backend)!.saveSceneBodyBundle!(scene);
    expect(readSceneEditWrites(null)).toMatchObject({ total: 1, unknown: 1 });
    native.resolve("saved");
    await done;
    expect(readSceneEditWrites(null).total).toBe(0);
  });

  it("worker を待つ Promise を取得できない同期例外は終端不明で残す", () => {
    const write = accept("unknown");
    const backend = write.wrap({
      saveSceneBodyBundle() {
        throw new Error("no receipt");
      },
    } as unknown as NapiBackendLike)!;
    expect(() => backend.saveSceneBodyBundle!(scene)).toThrow("no receipt");
    write.finish();
    invalidatePendingSceneEditWrites("unknown");
    expect(readSceneEditWrites("unknown")).toMatchObject({
      total: 1,
      issued: 1,
      unknown: 1,
    });
  });
});
