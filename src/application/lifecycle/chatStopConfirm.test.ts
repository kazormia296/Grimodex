import { afterEach, describe, expect, it, vi } from "vitest";
import { registerActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import {
  canProceedAfterChatStop,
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
    ["restore", "workspace_switch"],
  ] as const)("passes the accepted %s cause %s", async (kind, cause) => {
    const stop = vi.fn();
    registerActiveTurnStopper({ isActive: () => true, stop });

    const decision = confirmStopActiveTurn(kind, cause);
    expect(stop).not.toHaveBeenCalled();
    useChatStopConfirmStore.getState().request?.answer(true);

    expect(canProceedAfterChatStop(await decision)).toBe(true);
    expect(stop).toHaveBeenCalledExactlyOnceWith(cause);
  });

  it.each(["close", "switch", "restore"] as const)(
    "%s は裏の回も確認し、停止要求が届かなければ進まない",
    async (kind) => {
      const stopAll = vi.fn();
      registerActiveTurnStopper({
        isActive: () => true,
        scope: () => ({ sessionId: "a", generation: 2, hasOtherTurn: true }),
        stop: vi.fn(),
        stopAll,
      });
      const decision = confirmStopActiveTurn(kind);
      const request = useChatStopConfirmStore.getState().request;
      expect(request?.kind).toBe(kind);
      expect(stopAll).not.toHaveBeenCalled();
      request?.answer(true);
      expect(await decision).toBe(false);
      expect(stopAll).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { sessionId: "a", generation: 2, hasOtherTurn: true },
    { sessionId: "b", generation: 1, hasOtherTurn: false },
    { sessionId: "a", generation: 2, hasOtherTurn: false },
  ])("確認中に対象が変われば承諾を使わない: %j", async (next) => {
    const stop = vi.fn();
    let scope = { sessionId: "a", generation: 1, hasOtherTurn: false };
    registerActiveTurnStopper({
      isActive: () => true,
      scope: () => scope,
      stop,
    });
    const decision = confirmStopActiveTurn("switch", "project_switch");
    scope = next;
    const first = useChatStopConfirmStore.getState().request!;
    first.answer(true);
    expect(useChatStopConfirmStore.getState().request).toBeNull();
    expect(confirmStopActiveTurn("switch")).toBe(decision);
    await vi.waitFor(() =>
      expect(useChatStopConfirmStore.getState().request?.kind).toBe("switch"),
    );
    const second = useChatStopConfirmStore.getState().request!;
    expect(second).not.toBe(first);
    first.answer(true);
    expect(useChatStopConfirmStore.getState().request).toBe(second);
    second.answer(false);
    second.answer(true);
    expect(await decision).toBe(false);
    expect(stop).not.toHaveBeenCalled();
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

    expect(canProceedAfterChatStop(await first)).toBe(true);
    expect(stop).toHaveBeenCalledExactlyOnceWith("project_switch");
  });
});
