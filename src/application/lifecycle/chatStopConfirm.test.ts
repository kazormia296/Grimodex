import { afterEach, describe, expect, it, vi } from "vitest";
import { registerActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import {
  confirmStopActiveTurn,
  useChatStopConfirmStore,
} from "./chatStopConfirm";

afterEach(() => {
  useChatStopConfirmStore.getState().request?.answer(false);
  registerActiveTurnStopper({ isActive: () => false, stop: vi.fn() });
});

describe("confirmStopActiveTurn", () => {
  it.each([
    ["close", "window_close"],
    ["switch", "project_switch"],
    ["switch", "workspace_switch"],
  ] as const)("passes the accepted %s cause %s", async (kind, cause) => {
    const stop = vi.fn();
    registerActiveTurnStopper({ isActive: () => true, stop });

    const decision = confirmStopActiveTurn(kind, cause);
    expect(stop).not.toHaveBeenCalled();
    useChatStopConfirmStore.getState().request?.answer(true);

    await expect(Promise.resolve(decision)).resolves.toBe(true);
    expect(stop).toHaveBeenCalledExactlyOnceWith(cause);
  });

  it("does not stop after a declined switch", async () => {
    const stop = vi.fn();
    registerActiveTurnStopper({ isActive: () => true, stop });

    const decision = confirmStopActiveTurn("switch", "workspace_switch");
    useChatStopConfirmStore.getState().request?.answer(false);

    await expect(Promise.resolve(decision)).resolves.toBe(false);
    expect(stop).not.toHaveBeenCalled();
  });

  it("uses the first switch cause when sharing a pending confirmation", async () => {
    const stop = vi.fn();
    registerActiveTurnStopper({ isActive: () => true, stop });

    const first = confirmStopActiveTurn("switch", "project_switch");
    const second = confirmStopActiveTurn("switch", "workspace_switch");
    expect(second).toBe(first);
    useChatStopConfirmStore.getState().request?.answer(true);

    await expect(Promise.resolve(first)).resolves.toBe(true);
    expect(stop).toHaveBeenCalledExactlyOnceWith("project_switch");
  });
});
