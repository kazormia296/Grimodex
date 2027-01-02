import { describe, expect, it, vi } from "vitest";
import { createChatRateLimitRetry } from "./chatRateLimitRetry";
import { createRetryRun } from "./chatRateLimitRetryRun";
import type { ChatTurnStoreActionCompositionPorts } from "./chatTurnStoreActions";
import type { TurnControl } from "@/features/chat/turn/turnCoordinator";

vi.mock("./chatSessionAuthority", () => ({
  isCapturedWorkspaceCurrent: () => true,
}));

const origin = {
  activeProjectId: "project",
  activeSceneId: "scene",
  activeSessionId: "a",
  chatScope: "project" as const,
  scopeAnchorId: null,
};

function setup() {
  const state = {
    ...origin,
    isRateLimitRetryPending: false,
    stopGeneration: vi.fn(),
    sendMessage: vi.fn(async () => {}),
  };
  const current = vi.fn(() => ({ preTransportAdmissionPending: false }));
  const ports = {
    get: () => state,
    set: (patch: Partial<typeof state>) => Object.assign(state, patch),
    subscribe: () => () => {},
    turnRuntime: { coordinator: { current, isCurrent: () => true } },
  } as unknown as ChatTurnStoreActionCompositionPorts;
  return { state, current, ports };
}

describe("会話ごとの429再送", () => {
  it("裏の会話が遅れて429になっても、表示中の会話の再送予約は外さない", () => {
    const { state, ports } = setup();
    state.activeSessionId = "b";
    const retry = createChatRateLimitRetry(ports);
    const restore = vi.fn(() => true);
    const schedule = (sessionId: string) => {
      const control = {
        sessionId,
        request: { projectId: "project", workspace: null },
      } as TurnControl;
      const ticket = retry.reserve(
        control,
        sessionId,
        undefined,
        { _onCliNoResponse: restore },
        origin,
      );
      ticket.notPreserved();
      ticket.schedule("429");
    };
    schedule("b");
    schedule("a");
    expect(restore).toHaveBeenCalledExactlyOnceWith("a", { text: "a" });
    expect(state.isRateLimitRetryPending).toBe(true);
    expect(retry.cancel()).toBe(true);
    expect(restore).toHaveBeenLastCalledWith("b", { text: "b" });
    expect(state.isRateLimitRetryPending).toBe(false);
  });

  it("再送を準備中に別の会話へ移っても、その会話を停止しない", async () => {
    const { current, state, ports } = setup();
    const ticket = {
      target: origin,
      attempt: 1,
      current: () => true,
      allowed: () => true,
      detach: vi.fn(),
      release: () => true,
      restore: () => true,
    };
    const retry = createRetryRun(ports, ticket, "再送");
    const sent = retry.run();
    state.activeSessionId = "b";
    retry.cancel();
    await sent;
    expect(state.stopGeneration).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledWith("a");
    expect(state.sendMessage).toHaveBeenCalledWith(
      "再送",
      undefined,
      expect.objectContaining({
        _retryTurn: expect.objectContaining({ target: origin }),
      }),
    );
  });
});
