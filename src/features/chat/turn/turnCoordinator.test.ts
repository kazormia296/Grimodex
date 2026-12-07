import { describe, expect, it, vi } from "vitest";

import {
  createTurnControl,
  createTurnCoordinator,
  createTurnRequest,
} from "./turnCoordinator";

function request(
  overrides: Partial<Parameters<typeof createTurnRequest>[0]> = {},
) {
  return createTurnRequest({
    requestId: "turn-1",
    workspace: { path: "/workspace-a", openRevision: 3 },
    projectId: "project-a",
    sceneId: "scene-a",
    sessionId: "session-a",
    scope: "scene",
    scopeAnchorId: null,
    routeAuthorityKey: "route-a",
    ...overrides,
  });
}

function control(turnRequest = request()) {
  return createTurnControl({
    request: turnRequest,
    surface: "chat",
    userMessageId: "user-1",
    assistantMessageId: "assistant-1",
    transport: "http",
  });
}

describe("turn coordinator", () => {
  it("freezes the captured workspace and turn identity", () => {
    const source = { path: "/workspace-a", openRevision: 3 };
    const turnRequest = request({ workspace: source });

    source.path = "/workspace-b";
    source.openRevision = 4;

    expect(turnRequest.workspace).toEqual({
      path: "/workspace-a",
      openRevision: 3,
    });
    expect(Object.isFrozen(turnRequest)).toBe(true);
    expect(Object.isFrozen(turnRequest.workspace)).toBe(true);
  });

  it("enforces the preparing -> transport -> persistence lifecycle", () => {
    const coordinator = createTurnCoordinator();
    const turn = control();

    expect(coordinator.claim(turn)).toBe(true);
    expect(turn.phase).toBe("preparing");
    expect(coordinator.transition(turn, "streaming")).toBe(true);
    expect(coordinator.transition(turn, "persisting")).toBe(true);
    expect(coordinator.transition(turn, "completed")).toBe(true);
    expect(coordinator.release(turn)).toBe(true);
    expect(coordinator.current()).toBeNull();
  });

  it("does not let a stale turn replace or mutate the active turn", () => {
    const coordinator = createTurnCoordinator();
    const first = control();
    const second = control(request({ requestId: "turn-2" }));

    expect(coordinator.claim(first)).toBe(true);
    expect(coordinator.claim(second)).toBe(false);
    expect(coordinator.isCurrent(second)).toBe(false);
    expect(coordinator.transition(second, "streaming")).toBe(false);
    expect(coordinator.current()).toBe(first);
  });

  it("marks an active turn aborted before releasing its slot", () => {
    const coordinator = createTurnCoordinator();
    const turn = control();

    coordinator.claim(turn);
    coordinator.transition(turn, "streaming");
    expect(turn.abortController.signal.aborted).toBe(false);
    expect(coordinator.abort(turn)).toBe(true);
    expect(turn.aborted).toBe(true);
    expect(turn.abortController.signal.aborted).toBe(true);
    expect(turn.phase).toBe("aborted");
    expect(turn.stopReason).toBeUndefined();
    expect(turn.stopCause).toBeUndefined();
    expect(coordinator.isCurrent(turn)).toBe(true);
    expect(coordinator.release(turn)).toBe(true);
    expect(coordinator.current()).toBeNull();
  });

  it("承認満了の理由を中断の通知より先に立て、停止原因は付けない", () => {
    const coordinator = createTurnCoordinator();
    const turn = control();
    coordinator.claim(turn);
    const onAbort = vi.fn();
    turn.abortController.signal.addEventListener("abort", () =>
      onAbort(turn.stopReason, turn.stopCause),
    );
    expect(coordinator.abort(turn, "approval_timeout")).toBe(true);
    expect(onAbort).toHaveBeenCalledExactlyOnceWith(
      "approval_timeout",
      undefined,
    );
    expect(turn.stopReason).toBe("approval_timeout");
    expect(turn.stopCause).toBeUndefined();
  });
});
