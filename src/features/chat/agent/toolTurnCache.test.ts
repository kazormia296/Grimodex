import { describe, it, expect, vi } from "vitest";
import {
  SharedLoader,
  registerToolTurnReset,
  beginAgentToolTurn,
  createAgentToolLoop,
} from "./toolTurnCache";

describe("SharedLoader", () => {
  it("同一 key の連続取得はロード 1 回に畳む", async () => {
    const load = vi.fn(async (key: string) => [key]);
    const loader = new SharedLoader(load);
    expect(await loader.get("p1")).toEqual(["p1"]);
    expect(await loader.get("p1")).toEqual(["p1"]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("in-flight 中の並行取得は同一 promise を共有する", async () => {
    let resolve!: (v: string[]) => void;
    const load = vi.fn(() => new Promise<string[]>((res) => (resolve = res)));
    const loader = new SharedLoader<string[]>(load);
    const p1 = loader.get("p1");
    const p2 = loader.get("p1");
    expect(p2).toBe(p1);
    expect(load).toHaveBeenCalledTimes(1);
    resolve(["done"]);
    expect(await p1).toEqual(["done"]);
  });

  it("key が変わると再ロードする", async () => {
    const load = vi.fn(async (key: string) => key);
    const loader = new SharedLoader(load);
    await loader.get("p1");
    await loader.get("p2");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("clear() 後は再ロードする", async () => {
    const load = vi.fn(async (key: string) => key);
    const loader = new SharedLoader(load);
    await loader.get("p1");
    loader.clear();
    await loader.get("p1");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("失敗はキャッシュせず次の取得で再試行する", async () => {
    const load = vi
      .fn<(key: string) => Promise<string>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue("ok");
    const loader = new SharedLoader(load);
    await expect(loader.get("p1")).rejects.toThrow("boom");
    expect(await loader.get("p1")).toBe("ok");
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe("beginAgentToolTurn", () => {
  it("登録済みリセットフックを全て呼ぶ", () => {
    const a = vi.fn();
    const b = vi.fn();
    registerToolTurnReset(a);
    registerToolTurnReset(b);
    beginAgentToolTurn();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });
});

describe("createAgentToolLoop の noteWritten", () => {
  const id = "event-1";
  const prefix = '{"id":"event-1"';
  const content = `${prefix},"title":"出来事"}`;

  /** 全部の欄を渡す読みを、commit の前まで進める。 */
  function readDetail(
    loop: ReturnType<typeof createAgentToolLoop>,
    version: number,
  ) {
    loop.beginBatch();
    loop.observe(id, version, prefix, { fullPrefix: prefix });
    loop.deliver(content);
  }

  it("基準版の次の版なら、読んだ版を進める", () => {
    const loop = createAgentToolLoop();
    readDetail(loop, 3);
    loop.commit();
    loop.noteWritten(id, 4, 3);
    expect(loop.versionFor(id)).toBe(4);
    expect(loop.fullVersionFor(id)).toBe(4);
  });

  it("基準版より 2 つ大きい版では進めず、読みのない出来事は基準版を記録する", () => {
    const loop = createAgentToolLoop();
    readDetail(loop, 3);
    loop.commit();
    loop.noteWritten(id, 5, 3);
    expect(loop.versionFor(id)).toBe(3);
    expect(loop.fullVersionFor(id)).toBe(3);

    loop.noteWritten("event-2", 5, 3);
    expect(loop.versionFor("event-2")).toBe(3);
  });

  it("基準版と同じ版と小さい版では進めない", () => {
    const loop = createAgentToolLoop();
    readDetail(loop, 3);
    loop.commit();
    loop.noteWritten(id, 3, 3);
    expect(loop.versionFor(id)).toBe(3);
    expect(loop.fullVersionFor(id)).toBe(3);
    loop.noteWritten(id, 2, 3);
    expect(loop.versionFor(id)).toBe(3);
    expect(loop.fullVersionFor(id)).toBe(3);
  });

  it("基準版を省くと、渡した版をそのまま記録する", () => {
    const loop = createAgentToolLoop();
    loop.noteWritten(id, 7);
    expect(loop.versionFor(id)).toBe(7);
    expect(loop.fullVersionFor(id)).toBe(7);
  });

  it("commit の前の読みも、基準版の次の版なら進める", () => {
    const loop = createAgentToolLoop();
    readDetail(loop, 3);
    loop.noteWritten(id, 4, 3);
    loop.commit();
    expect(loop.versionFor(id)).toBe(4);
    expect(loop.fullVersionFor(id)).toBe(4);
  });

  it("commit の前の読みも、基準版より 2 つ大きい版では進めない", () => {
    const loop = createAgentToolLoop();
    readDetail(loop, 3);
    loop.noteWritten(id, 5, 3);
    loop.commit();
    expect(loop.versionFor(id)).toBe(3);
    expect(loop.fullVersionFor(id)).toBe(3);
  });
});
