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
      controls: [],
    });
    expect(getActiveTurnStopper()?.isActive()).toBe(true);
  });

  it("表示中の会話の Agent の応答中は場面を移さず、木の作成も許可しない", () => {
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

    expect(isChatSceneTransitionBlocked()).toBe(true);
    expect(tryAcquireTreeCreationLease()).toBeNull();
  });

  it("別の会話の Agent の応答中は場面を移せ、表示中の会話の木の作成は止める", () => {
    installChatNavigationBlockers({
      getState: () => ({
        activeSessionId: "shown",
        agentMode: false,
        isStreaming: true,
        streamingSessionIds: ["background"],
        setActiveSceneId: vi.fn(),
        stopGeneration: vi.fn(),
      }),
      hasPendingPersistence: () => false,
      activeTurnSurface: () => null,
      activeTurn: (id: string) =>
        id === "background" ? { surface: "agent" } : undefined,
    } as never);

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
