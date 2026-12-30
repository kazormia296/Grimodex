import { describe, expect, it, vi } from "vitest";
import type { AiSettings } from "@/features/chat/types";
import type { ResolvedChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import {
  createTurnControl,
  createTurnRequest,
} from "@/features/chat/turn/turnCoordinator";
import { createChatTurnLifecycle, stopTargetTurnId } from "./chatTurnLifecycle";
import { createChatTurnRuntime } from "./chatTurnRuntime";

vi.mock("@/lib/tauri", () => ({
  cancelCurrentChatInput: vi.fn(),
  captureCurrentChatInput: vi.fn(),
  isElectron: () => true,
  retireCurrentChatInput: vi.fn(),
}));

function lifecycle(turnRuntime = {}) {
  return createChatTurnLifecycle({
    set: vi.fn(),
    get: () => ({
      activeSessionId: "session-1",
      _cancelPendingUserQuestion: vi.fn(),
    }),
    turnRuntime,
    isCapturedWorkspaceCurrent: vi.fn(),
    getCurrentProjectId: vi.fn(),
    codexAppApi: {},
    debugLog: vi.fn(),
    errorDetail: vi.fn(),
  } as unknown as Parameters<typeof createChatTurnLifecycle>[0]);
}

function activeAgentTurn() {
  const runtime = createChatTurnRuntime();
  const control = createTurnControl({
    request: createTurnRequest({
      requestId: "turn-1",
      workspace: null,
      projectId: "project-1",
      sceneId: "scene-1",
      sessionId: "session-1",
      scope: "scene",
      scopeAnchorId: null,
      routeAuthorityKey: null,
    }),
    surface: "agent",
    transport: "http",
    userMessageId: "user-1",
    assistantMessageId: "assistant-1",
  });
  expect(runtime.coordinator.claim(control)).toBe(true);
  control.transportStarted = true;
  expect(runtime.coordinator.transition(control, "agent-running")).toBe(true);
  return { control, runtime, ...lifecycle(runtime) };
}

function eligibilityInput(baseUrl: string) {
  const aiSettingsEarly = {
    provider: "openai-compatible",
    model: "local-model",
    modelApiVariant: null,
    openaiCompatible: { baseUrl },
    openaiCompatibleEndpoints: [{ id: "local", label: "local", baseUrl }],
    activeOpenaiCompatibleEndpointId: "local",
  } as unknown as AiSettings;
  const turnRoute = {
    surface: "chat",
    source: "active",
    provider: "openai-compatible",
    providerOverride: null,
    transport: "http",
    endpointId: null,
    resolvedEndpointId: "local",
    apiVariant: null,
    toolProtocol: "native",
    model: "local-model",
  } as unknown as ResolvedChatTurnRoute;
  return {
    turnRoute,
    aiSettingsEarly,
    chatScope: "scene" as const,
    effectiveSceneId: "scene-1",
    activeSceneId: "scene-1",
    scopeAnchorId: null,
    threadFocusOverride: null,
    useAgentPath: false,
    capturedRagEnabled: false,
    ragActive: false,
    publicWebSearchPath: false,
  };
}

describe("captureRouteIsEligible", () => {
  it("関係の道を添えた送信は捕捉しない", () => {
    const input = eligibilityInput("http://127.0.0.1:1234/v1");
    expect(
      lifecycle().captureRouteIsEligible({
        ...input,
        options: { relationPath: {} as never },
      }),
    ).toBe(false);
  });

  it("accepts only 127.0.0.1 and [::1] IP literal endpoints", () => {
    const { captureRouteIsEligible } = lifecycle();
    for (const baseUrl of [
      "http://127.0.0.1:1234/v1",
      "http://127.0.0.1:1234/v1/",
      "http://[::1]:1234/v1",
      "http://[::1]:65535/v1/",
    ]) {
      expect(captureRouteIsEligible(eligibilityInput(baseUrl)), baseUrl).toBe(
        true,
      );
    }
  });

  it("rejects localhost, other 127/8 addresses, and alternate spellings", () => {
    const { captureRouteIsEligible } = lifecycle();
    for (const baseUrl of [
      "http://localhost:1234/v1",
      "http://LOCALHOST:1234/v1",
      "http://127.0.0.2:1234/v1",
      "http://127.1:1234/v1",
      "http://[::ffff:127.0.0.1]:1234/v1",
      "http://[0:0:0:0:0:0:0:1]:1234/v1",
      "http://0.0.0.0:1234/v1",
      "http://192.168.1.25:1234/v1",
      "https://127.0.0.1:1234/v1",
      "http://user@127.0.0.1:1234/v1",
      "http://127.0.0.1:1234/v1?x=1",
      "http://127.0.0.1:1234/v1/chat/completions",
      "http://127.0.0.1/v1",
      "http://127.0.0.1:+1234/v1",
      "http://127.0.0.1:01234/v1",
      "http://127.0.0.1:0/v1",
      "http://127.0.0.1:65536/v1",
      "http://127.0.0.1:123456/v1",
      "http://127.0.0.1:1234/v1\n",
    ]) {
      expect(captureRouteIsEligible(eligibilityInput(baseUrl)), baseUrl).toBe(
        false,
      );
    }
  });
});

describe("stopGeneration", () => {
  it("停止の対象は表示中の会話と一致する回の ID に限る", () => {
    const { control } = activeAgentTurn();
    expect(stopTargetTurnId("session-1", control)).toBe("turn-1");
    expect(stopTargetTurnId("session-2", control)).toBeNull();
    expect(stopTargetTurnId("session-1", null)).toBeNull();
  });

  it("表示中の回だけに停止を届け、裏の回の版・経路・後片付けを保つ", () => {
    const { runtime, control, stopGeneration, stopGenerationVersion } =
      activeAgentTurn();
    const other = createTurnControl({
      ...control,
      request: createTurnRequest({
        ...control.request,
        requestId: "turn-2",
        sessionId: "session-2",
      }),
    });
    expect(runtime.coordinator.claim(other)).toBe(true);
    const first = vi.fn();
    const second = vi.fn();
    runtime.setPendingDeltaFlusher(first, control);
    runtime.setPendingDeltaFlusher(second, other);
    const route = eligibilityInput("http://127.0.0.1:1234/v1").turnRoute;
    runtime.setActiveRoute(route, control);
    runtime.setActiveRoute(route, other);
    runtime.clearActiveRouteIf(route, control);
    expect(runtime.activeRoute(control)).toBeNull();
    expect(runtime.activeRoute(other)).toBe(route);
    stopGeneration();
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(control.aborted).toBe(true);
    expect(other.aborted).toBe(false);
    expect(stopGenerationVersion("session-1")).toBe(1);
    expect(stopGenerationVersion("session-2")).toBe(0);
  });

  it("同じ ID でも control ごとに登録を分け、停止した回だけを枠の解放後に片付ける", () => {
    const { runtime, control: first, stopGeneration } = activeAgentTurn();
    const second = createTurnControl({ ...first, surface: "chat" });
    const previous = vi.fn();
    runtime.setPendingDeltaFlusher(previous, first);
    runtime.setStoppedStreamFinalizer(previous, first);
    runtime.setStreamCleanup(previous, first);
    runtime.coordinator.release(first);
    expect(runtime.coordinator.claim(second)).toBe(true);
    second.transportStarted = true;

    const order: string[] = [];
    runtime.setPendingDeltaFlusher(previous, second);
    runtime.setPendingDeltaFlusher(() => order.push("flush"), second);
    runtime.clearPendingDeltaFlusherIf(previous, second);
    runtime.setStoppedStreamFinalizer(() => order.push("finalize"), second);
    runtime.setStreamCleanup(() => {
      expect(runtime.coordinator.current(second.sessionId)).toBeNull();
      order.push("cleanup");
    }, second);

    expect(runtime.finalizersFor(first)).toMatchObject({
      flushPendingDelta: previous,
      finalizeStoppedStream: previous,
      streamCleanup: previous,
    });
    stopGeneration();
    expect(order).toEqual(["flush", "finalize", "cleanup"]);
    expect(previous).not.toHaveBeenCalled();
    expect(runtime.finalizersFor(second)).toMatchObject({
      flushPendingDelta: null,
      streamCleanup: null,
    });
  });

  it("records project_switch before abort and keeps it on a second stop", () => {
    const { control, runtime, stopGeneration } = activeAgentTurn();
    const causeAtAbort = vi.fn();
    control.abortController.signal.addEventListener("abort", () => {
      causeAtAbort(control.stopCause);
    });

    stopGeneration("project_switch");
    expect(causeAtAbort).toHaveBeenCalledExactlyOnceWith("project_switch");
    expect(control.stopCause).toBe("project_switch");

    expect(runtime.coordinator.current(control.sessionId)).toBe(control);
    stopGeneration("window_close");
    expect(control.stopCause).toBe("project_switch");
  });

  it("does not record a stop cause for an already aborted turn", () => {
    const { control, runtime, stopGeneration } = activeAgentTurn();
    expect(runtime.coordinator.abort(control)).toBe(true);
    expect(runtime.coordinator.current(control.sessionId)).toBe(control);

    stopGeneration("project_switch");

    expect(control.stopCause).toBeUndefined();
  });

  it.each([
    ["missing cause", undefined],
    ["click event", new Event("click")],
    ["non-renderer stop word", "completed"],
  ] as const)("defaults to author_stop for a %s", (_label, input) => {
    const { control, stopGeneration } = activeAgentTurn();

    stopGeneration(input as never);

    expect(control.stopCause).toBe("author_stop");
  });
});
