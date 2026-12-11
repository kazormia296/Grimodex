// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserMock } from "./browser-mock";

type TauriModuleWithBrowserMockInjection = typeof import("./tauri") & {
  installBrowserMock(mock: BrowserMock): void;
};

beforeEach(() => {
  vi.resetModules();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  delete (window as unknown as Record<string, unknown>).grimodex;
});

afterEach(() => {
  vi.doUnmock("./browser-mock");
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  delete (window as unknown as Record<string, unknown>).grimodex;
});

describe("browser mock injection", () => {
  it.each([false, true])(
    "Web の永続化先取得中に替わった競合では書かない（初期化済み=%s）",
    async (installed) => {
      const { useExternalWriteStore } =
        await import("@/features/concurrency/externalWriteStore");
      const store = useExternalWriteStore.getState();
      const key = { kind: "snippet", id: "X" } as const;
      const a = {
        documentKey: key,
        sceneId: key.id,
        entityId: key.id,
        domain: "snippet",
        opType: "update",
      };
      const b = { ...a };
      store.pushConflict(a);
      const mock: BrowserMock = {
        invoke: vi.fn().mockResolvedValue("written"),
      };
      vi.doMock("./browser-mock", () => ({
        createBrowserMock: async () => mock,
      }));
      const tauri = await import("./tauri");
      if (installed) tauri.installBrowserMock(mock);
      try {
        const writing = tauri.invoke(
          "snippet_update",
          {},
          {
            allow: () => useExternalWriteStore.getState().conflicts[0] === a,
            cancelledValue: null,
          },
        );
        // キューが実行を開始し、BrowserMock の取得で一度制御を返した後。
        await Promise.resolve();
        store.shiftConflict(key);
        store.pushConflict(b);
        const result = await writing;
        expect(mock.invoke).not.toHaveBeenCalled();
        expect(result).toBeNull();
        expect(useExternalWriteStore.getState().conflicts[0]).toBe(b);
      } finally {
        store.clear();
      }
    },
  );

  it("uses a preinstalled BrowserMock for the first browser invoke without creating the default mock", async () => {
    const createBrowserMock = vi.fn(() =>
      Promise.reject(new Error("default BrowserMock must not be created")),
    );
    vi.doMock("./browser-mock", () => ({ createBrowserMock }));

    const tauri =
      (await import("./tauri")) as TauriModuleWithBrowserMockInjection;
    const preinstalled: BrowserMock = {
      invoke: vi.fn().mockResolvedValue({ source: "preinstalled" }),
    };

    tauri.installBrowserMock(preinstalled);

    await expect(tauri.invoke("get_global_settings")).resolves.toEqual({
      source: "preinstalled",
    });
    expect(preinstalled.invoke).toHaveBeenCalledWith(
      "get_global_settings",
      undefined,
    );
    expect(createBrowserMock).not.toHaveBeenCalled();
  });
});
