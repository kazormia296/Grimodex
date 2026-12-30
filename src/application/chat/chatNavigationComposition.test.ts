import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __resetChatNavigationGuardForTests,
  isChatSceneTransitionBlocked,
  isChatNavigationBlocked,
  tryAcquireTreeCreationLease,
} from "@/lib/chatNavigationGuard";
import {
  publishSceneAuthorityCommit,
  registerSceneAuthorityCommitSink,
} from "@/application/tree/sceneAuthorityRegistry";
import { installChatNavigationBlockers } from "./chatNavigationComposition";
import { getActiveTurnStopper } from "@/lib/activeTurnStopRegistry";

afterEach(() => {
  __resetChatNavigationGuardForTests();
  registerSceneAuthorityCommitSink(null);
});

describe("installChatNavigationBlockers", () => {
  it("registers the generating turn and forwards the confirmed stop cause", () => {
    const stopGeneration = vi.fn();
    installChatNavigationBlockers({
      getState: () => ({
        agentMode: false,
        isStreaming: true,
        setActiveSceneId: vi.fn(),
        stopGeneration,
      }),
      hasPendingPersistence: () => false,
      activeTurnSurface: () => "chat",
    });

    expect(getActiveTurnStopper()?.isActive()).toBe(true);
    getActiveTurnStopper()?.stop("workspace_switch");
    expect(stopGeneration).toHaveBeenCalledExactlyOnceWith("workspace_switch");
  });

  it("裏で応答中は切替と削除だけを拒み、場面移動は許可する", () => {
    installChatNavigationBlockers({
      getState: () => ({
        activeSessionId: "b",
        streamingSessionIds: new Set(["a"]),
        turnStartGeneration: 7,
        agentMode: false,
        isStreaming: false,
        setActiveSceneId: vi.fn(),
        stopGeneration: vi.fn(),
      }),
      hasPendingPersistence: () => false,
      activeTurnSurface: () => null,
    });
    expect(isChatSceneTransitionBlocked()).toBe(false);
    expect(isChatNavigationBlocked()).toBe(true);
    expect(getActiveTurnStopper()?.scope?.()).toEqual({
      sessionId: "b",
      generation: 7,
      hasOtherTurn: true,
    });
    expect(getActiveTurnStopper()?.isActive()).toBe(true);
  });

  it("Agent の応答中も場面を移れるが、木の作成は許可しない", () => {
    installChatNavigationBlockers({
      getState: () => ({
        agentMode: false,
        isStreaming: true,
        setActiveSceneId: vi.fn(),
        stopGeneration: vi.fn(),
      }),
      hasPendingPersistence: () => false,
      activeTurnSurface: () => "agent",
    });

    expect(isChatSceneTransitionBlocked()).toBe(false);
    expect(tryAcquireTreeCreationLease()).toBeNull();
  });

  it("does not overblock an accepted normal turn when Agent mode was overridden off", () => {
    installChatNavigationBlockers({
      getState: () => ({
        agentMode: true,
        isStreaming: true,
        setActiveSceneId: vi.fn(),
        stopGeneration: vi.fn(),
      }),
      hasPendingPersistence: () => false,
      activeTurnSurface: () => "chat",
    });

    expect(isChatSceneTransitionBlocked()).toBe(false);
  });

  it("installs the synchronous Tree to Chat authority mirror", () => {
    const setActiveSceneId = vi.fn();
    installChatNavigationBlockers({
      getState: () => ({
        agentMode: false,
        isStreaming: false,
        setActiveSceneId,
        stopGeneration: vi.fn(),
      }),
      hasPendingPersistence: () => false,
      activeTurnSurface: () => null,
    });

    publishSceneAuthorityCommit("scene-2");

    expect(setActiveSceneId).toHaveBeenCalledWith("scene-2");
  });
});
