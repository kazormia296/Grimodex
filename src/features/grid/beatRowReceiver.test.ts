// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import { applyReceivedBeatRows } from "./beatRowApply";
import { useBeatRowReceiver } from "./beatRowReceiver";

const { registerSpy, unregisterSpy } = vi.hoisted(() => ({
  registerSpy: vi.fn(),
  unregisterSpy: vi.fn(),
}));

vi.mock("./beatRowRefresh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./beatRowRefresh")>()),
  registerBeatRowReceiver: registerSpy,
}));

afterEach(() => {
  cleanup();
  registerSpy.mockReset();
  unregisterSpy.mockReset();
});

describe("表示中のグリッドパネルの受け手（W10r-2）", () => {
  it("表示中は反映の関数を一つ登録し、外れると解く", () => {
    registerSpy.mockReturnValue(unregisterSpy);

    const view = renderHook(({ enabled }) => useBeatRowReceiver(enabled), {
      initialProps: { enabled: true },
    });

    expect(registerSpy).toHaveBeenCalledTimes(1);
    expect(registerSpy).toHaveBeenCalledWith(applyReceivedBeatRows);
    view.unmount();
    expect(unregisterSpy).toHaveBeenCalledTimes(1);
  });

  it("隠れているパネルは受け手を登録しない", () => {
    renderHook(() => useBeatRowReceiver(false));

    expect(registerSpy).not.toHaveBeenCalled();
  });

  it("表示から隠れると解き、表示に戻ると登録し直す", () => {
    registerSpy.mockReturnValue(unregisterSpy);

    const view = renderHook(({ enabled }) => useBeatRowReceiver(enabled), {
      initialProps: { enabled: true },
    });
    view.rerender({ enabled: false });
    expect(unregisterSpy).toHaveBeenCalledTimes(1);

    view.rerender({ enabled: true });
    expect(registerSpy).toHaveBeenCalledTimes(2);
  });
});
