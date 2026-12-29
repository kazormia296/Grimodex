import { describe, expect, it, vi } from "vitest";
import type { AiSettings } from "@/features/chat/types";
import type { ResolvedChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import {
  createTurnControl,
  createTurnRequest,
} from "@/features/chat/turn/turnCoordinator";
import { createChatTurnLifecycle } from "./chatTurnLifecycle";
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
    get: () => ({ _cancelPendingUserQuestion: vi.fn() }),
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
  it("同じ ID でも control ごとに登録を分け、停止した回だけを枠の解放後に片付ける", () => {
    const { runtime, control: first, stopGeneration } = activeAgentTurn();
    const second = createTurnControl({ ...first, surface: "chat" });
    const previous = vi.fn();
    runtime.setPendingDeltaFlusher(previous);
    runtime.setStoppedStreamFinalizer(previous);
    runtime.setStreamCleanup(previous);
    runtime.coordinator.release(first);
    expect(runtime.coordinator.claim(second)).toBe(true);
    second.transportStarted = true;

    const order: string[] = [];
    runtime.setPendingDeltaFlusher(previous);
    runtime.setPendingDeltaFlusher(() => order.push("flush"));
    runtime.clearPendingDeltaFlusherIf(previous);
    runtime.setStoppedStreamFinalizer(() => order.push("finalize"));
    runtime.setStreamCleanup(() => {
      expect(runtime.coordinator.current()).toBeNull();
      order.push("cleanup");
    });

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

    expect(runtime.coordinator.current()).toBe(control);
    stopGeneration("window_close");
    expect(control.stopCause).toBe("project_switch");
  });

  it("does not record a stop cause for an already aborted turn", () => {
    const { control, runtime, stopGeneration } = activeAgentTurn();
    expect(runtime.coordinator.abort(control)).toBe(true);
    expect(runtime.coordinator.current()).toBe(control);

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
