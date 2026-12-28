import type { ChatState } from "./chatStoreTypes";
import { subscribeExternalWrites } from "@/features/concurrency/externalWriteListReloads";
import { useTreeStore } from "@/features/tree/treeStore";
import { isChatAuthorityMutationBlocked } from "./chatScopeStoreActions";
import {
  setChatNavigationBlocker,
  setChatSceneTransitionBlocker,
  setChatTreeMoveBlocker,
} from "@/lib/chatNavigationGuard";
import { registerSceneAuthorityCommitSink } from "@/application/tree/sceneAuthorityRegistry";
import {
  flushUnboundChatInputReturns,
  registerActiveTurnStopper,
} from "@/lib/activeTurnStopRegistry";

type ChatNavigationState = Pick<
  ChatState,
  "agentMode" | "isStreaming" | "setActiveSceneId" | "stopGeneration"
> &
  Partial<
    Pick<
      ChatState,
      | "cancelRateLimitRetry"
      | "pendingUserQuestionBySession"
      | "_cancelPendingUserQuestion"
    >
  >;

let unsubscribeExternalWrites: (() => void) | undefined;

export function installChatNavigationBlockers(input: {
  getState: () => ChatNavigationState;
  hasPendingPersistence: () => boolean;
  activeTurnSurface: () => "chat" | "agent" | null;
}): void {
  setChatNavigationBlocker(() => {
    const state = input.getState();
    return isChatAuthorityMutationBlocked({
      isStreaming: state.isStreaming,
      hasPendingCompletedTurnPersistence: input.hasPendingPersistence(),
    });
  });
  setChatTreeMoveBlocker(() => input.hasPendingPersistence());
  setChatSceneTransitionBlocker(() => {
    const state = input.getState();
    const activeTurnSurface = input.activeTurnSurface();
    return (
      input.hasPendingPersistence() ||
      (state.isStreaming &&
        !state.pendingUserQuestionBySession?.size &&
        (activeTurnSurface === "agent" ||
          (activeTurnSurface === null && state.agentMode)))
    );
  });
  registerSceneAuthorityCommitSink((sceneId) => {
    input.getState().setActiveSceneId(sceneId);
  });
  // 外部書込みの再読込後だけ、切替先でなく起点の場面が消えたかを確認する。
  unsubscribeExternalWrites?.();
  unsubscribeExternalWrites = subscribeExternalWrites((events) => {
    const chat = input.getState();
    if (!chat.pendingUserQuestionBySession?.size) return;
    const tree = useTreeStore.getState();
    if (
      !events.some(
        (event) =>
          event.projectId === tree.projectId && event.domain === "grid",
      )
    )
      return;
    for (const {
      sessionId,
      projectId,
      sceneId,
    } of chat.pendingUserQuestionBySession.values()) {
      if (
        projectId === tree.projectId &&
        sceneId &&
        !tree.nodes.some((node) => node.id === sceneId)
      ) {
        chat._cancelPendingUserQuestion?.(sessionId);
      }
    }
  });
  // 終了や切替の前の確認（chatStopConfirm）が使う。
  registerActiveTurnStopper({
    isActive: () => input.getState().isStreaming,
    cancelPendingRetry: () => {
      input.getState().cancelRateLimitRetry?.();
      flushUnboundChatInputReturns?.();
    },
    stop: (cause) => input.getState().stopGeneration(cause),
  });
}
