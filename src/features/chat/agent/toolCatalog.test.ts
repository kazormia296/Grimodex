import { afterEach, describe, expect, it, vi } from "vitest";

// 道具の一覧は、読み込み前には使えず、読み込み後は定義と同じ内容を返す。
async function freshCatalog() {
  vi.resetModules();
  return import("./toolCatalog");
}

afterEach(() => {
  vi.doUnmock("./toolDefinitions");
  vi.resetModules();
});

describe("道具の一覧の読み込み（toolCatalog）", () => {
  it("読み込み前の送信は読み込みの完了を待つ", async () => {
    const catalog = await freshCatalog();
    expect(catalog.isToolCatalogLoaded()).toBe(false);
    expect(() => catalog.requireToolCatalog()).toThrow();
    expect(() => catalog.requireAgentToolsSnapshot()).toThrow();
    expect(catalog.peekAgentToolsSnapshot()).toBeNull();

    const waiting = catalog.awaitToolCatalogIfNeeded();
    expect(waiting).toBeInstanceOf(Promise);
    await waiting;
    expect(catalog.isToolCatalogLoaded()).toBe(true);
    expect(catalog.awaitToolCatalogIfNeeded()).toBeNull();
  });

  it("読み込みに失敗したら一覧を作らず、次の呼出しで読み直す", async () => {
    const catalog = await freshCatalog();
    vi.doMock("./toolDefinitions", () => ({
      get snapshotAgentTools(): never {
        throw new Error("道具の定義の読み込みに失敗");
      },
    }));
    await expect(catalog.loadAgentToolsSnapshot()).rejects.toThrow(
      "道具の定義の読み込みに失敗",
    );
    expect(catalog.isToolCatalogLoaded()).toBe(false);
    expect(() => catalog.requireAgentToolsSnapshot()).toThrow();

    vi.doUnmock("./toolDefinitions");
    const retried = await catalog.loadAgentToolsSnapshot();
    expect(retried.length).toBeGreaterThan(0);
    expect(catalog.isToolCatalogLoaded()).toBe(true);
  });

  it("読み込み後の一覧は、定義の直接の値と同じ", async () => {
    const catalog = await freshCatalog();
    const direct = await import("./toolDefinitions");
    const loaded = await catalog.loadAgentToolsSnapshot();
    expect(loaded).toEqual(direct.snapshotAgentTools());
    expect(catalog.requireAgentToolsSnapshot()).toEqual(loaded);
    expect(catalog.peekAgentToolsSnapshot()).toEqual(loaded);
    // 呼出しごとに別の複製を返す（呼び手が書き換えても共有されない）。
    expect(catalog.requireAgentToolsSnapshot()).not.toBe(
      catalog.requireAgentToolsSnapshot(),
    );
  });
});
