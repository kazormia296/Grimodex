import { describe, expect, it, vi } from "vitest";

import {
  createKeyedTurnCoordinator,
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

  it("新規の枠は一つだけで、別の会話を上書きせずに実 ID へ付け替える", () => {
    const coordinator = createTurnCoordinator();
    const provisional = control(request({ sessionId: null }));
    const next = control(request({ sessionId: null }));
    const existing = control();
    expect(coordinator.claim(provisional)).toBe(true);
    expect(coordinator.claim(next)).toBe(false);
    expect(coordinator.claim(existing)).toBe(true);
    expect(coordinator.adopt(next, "session-b")).toBe(false);
    expect(coordinator.adopt(provisional, "session-a")).toBe(false);
    expect(coordinator.current(null)).toBe(provisional);
    expect(coordinator.adopt(provisional, "session-b")).toBe(true);
    expect(provisional.sessionId).toBe("session-b");
    expect(coordinator.current(null)).toBeNull();
    expect(coordinator.current("session-b")).toBe(provisional);
    expect(coordinator.claim(next)).toBe(true);
    expect(coordinator.release(provisional)).toBe(true);
    expect(coordinator.current(null)).toBe(next);
    expect(coordinator.current("session-a")).toBe(existing);
  });

  it("排他的な再開では同じ会話の所有者だけを差し替え、古い解放を無視する", () => {
    const coordinator = createTurnCoordinator();
    const old = control();
    const next = control(request({ requestId: "turn-2" }));
    const other = control(request({ sessionId: "session-b" }));
    expect(coordinator.claim(other)).toBe(true);
    expect(coordinator.claimExclusive(old)).toBe(false);
    expect(coordinator.release(other)).toBe(true);
    expect(coordinator.claimExclusive(old)).toBe(true);
    expect(coordinator.replace(old, other)).toBe(false);
    expect(coordinator.replace(old, next)).toBe(true);
    expect(coordinator.release(old)).toBe(false);
    expect(coordinator.replace(old, control())).toBe(false);
    expect(coordinator.any()).toBe(next);
    const blocked = control(request({ sessionId: "session-b" }));
    expect(coordinator.claim(blocked)).toBe(false);
    expect(coordinator.release(next)).toBe(true);
    expect(coordinator.claim(blocked)).toBe(true);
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
    expect(coordinator.current(turn.sessionId)).toBeNull();
  });

  it("does not let a stale turn replace or mutate the active turn", () => {
    const coordinator = createTurnCoordinator();
    const first = control();
    const second = control(request({ requestId: "turn-2" }));

    expect(coordinator.claim(first)).toBe(true);
    expect(coordinator.claim(second)).toBe(false);
    expect(coordinator.isCurrent(second)).toBe(false);
    expect(coordinator.transition(second, "streaming")).toBe(false);
    expect(coordinator.current(first.sessionId)).toBe(first);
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
    expect(coordinator.current(turn.sessionId)).toBeNull();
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

describe("会話ごとのターン管理", () => {
  it("別の会話は同時に枠を取得でき、進行と解放は互いに影響しない", () => {
    const coordinator = createKeyedTurnCoordinator();
    const first = control();
    const second = control(request({ sessionId: "session-b" }));

    expect(coordinator.claim("a", first)).toBe(true);
    expect(coordinator.claim("b", second)).toBe(true);
    expect(coordinator.current("a")).toBe(first);
    expect(coordinator.current("b")).toBe(second);
    expect(coordinator.isCurrent("b", first)).toBe(false);
    expect(coordinator.transition("a", first, "streaming")).toBe(true);
    expect(first.phase).toBe("streaming");
    expect(second.phase).toBe("preparing");
    expect(coordinator.release("a", first, "failed")).toBe(true);
    expect(first.phase).toBe("failed");
    expect(coordinator.current("a")).toBeNull();
    expect(coordinator.isCurrent("b", second)).toBe(true);
  });

  it("同じ会話では所有者の再取得を許し、解放までは別のターンを拒む", () => {
    const coordinator = createKeyedTurnCoordinator();
    const first = control();
    const next = control(request({ requestId: "turn-2" }));

    expect(coordinator.claim("a", first)).toBe(true);
    expect(coordinator.claim("a", first)).toBe(true);
    expect(coordinator.claim("a", next)).toBe(false);
    expect(coordinator.current("a")).toBe(first);
    expect(coordinator.release("a", first)).toBe(true);
    expect(coordinator.claim("a", next)).toBe(true);
    expect(coordinator.current("a")).toBe(next);
  });

  it("同じ会話の以前の所有者は次のターンを解放・中断・遷移できない", () => {
    const coordinator = createKeyedTurnCoordinator();
    const previous = control();
    const current = control();

    coordinator.claim("a", previous);
    coordinator.release("a", previous);
    coordinator.claim("a", current);
    expect(coordinator.isCurrent("a", previous)).toBe(false);
    expect(coordinator.release("a", previous)).toBe(false);
    expect(coordinator.abort("a", previous)).toBe(false);
    expect(coordinator.transition("a", previous, "streaming")).toBe(false);
    expect(coordinator.current("a")).toBe(current);
    expect(current.phase).toBe("preparing");
    expect(current.abortController.signal.aborted).toBe(false);
  });

  it("指定した会話だけを中断し、解放までは所有を保つ", () => {
    const coordinator = createKeyedTurnCoordinator();
    const first = control();
    const second = control(request({ sessionId: "session-b" }));

    coordinator.claim("a", first);
    coordinator.claim("b", second);
    expect(coordinator.abort("a", first, "approval_timeout")).toBe(true);
    expect(first.abortController.signal.aborted).toBe(true);
    expect(first.stopReason).toBe("approval_timeout");
    expect(coordinator.isCurrent("a", first)).toBe(true);
    expect(coordinator.claim("a", control())).toBe(false);
    expect(second.abortController.signal.aborted).toBe(false);
    expect(coordinator.transition("b", second, "streaming")).toBe(true);
    expect(coordinator.release("a", first)).toBe(true);
    expect(first.phase).toBe("aborted");
    expect(coordinator.abort("a", first)).toBe(false);
  });
});
