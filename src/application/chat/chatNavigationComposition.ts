import type { ChatState } from "./chatStoreTypes";
import type {
  TurnControl,
  TurnCoordinator,
} from "@/features/chat/turn/turnCoordinator";
import {
  parseChangePayload,
  payloadStringArray,
} from "@/features/concurrency/changeEventPayload";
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
  type ActiveTurnStopper,
  flushUnboundChatInputReturns,
  registerActiveTurnStopper,
} from "@/lib/activeTurnStopRegistry";

type ChatNavigationState = Pick<
  ChatState,
  "agentMode" | "isStreaming" | "setActiveSceneId" | "stopGeneration"
> & { stopConfirmedTurns?: ActiveTurnStopper["stopAll"] } & Partial<
    Pick<
      ChatState,
      | "activeSessionId"
      | "streamingSessionIds"
      | "hasQueuedSend"
      | "turnStartGeneration"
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
  activeTurn?: TurnCoordinator["current"];
}): void {
  const isActive = () => {
    const state = input.getState();
    return state.isStreaming || !!state.streamingSessionIds?.size;
  };
  setChatNavigationBlocker(() =>
    isChatAuthorityMutationBlocked({
      isStreaming: isActive(),
      hasPendingCompletedTurnPersistence: input.hasPendingPersistence(),
    }),
  );
  setChatTreeMoveBlocker(() => input.hasPendingPersistence());
  setChatSceneTransitionBlocker((operation) => {
    if (input.hasPendingPersistence()) return true;
    const state = input.getState();
    // 表示中の会話は、送信中の一覧に無くても isStreaming で数える（master と同じ判定）。
    const shown = state.isStreaming ? [state.activeSessionId ?? null] : [];
    const sessions = [
      ...new Set([...(state.streamingSessionIds ?? []), ...shown]),
    ];
    for (const id of sessions) {
      if (state.pendingUserQuestionBySession?.has(id)) continue;
      const isActive = id === (state.activeSessionId ?? null);
      // 場面の選択は、表示中の会話の Agent 回だけを止める。別の会話の回は止めない。
      if (operation === "select" && !isActive) continue;
      const surface = isActive
        ? input.activeTurnSurface()
        : input.activeTurn?.(id)?.surface;
      if (surface === "agent" || (!surface && state.agentMode)) return true;
    }
    return false;
  });
  registerSceneAuthorityCommitSink((sceneId) => {
    input.getState().setActiveSceneId(sceneId);
  });
  // 外部書込みの再読込後だけ、表示先でなく質問の起点の削除を確認する。
  unsubscribeExternalWrites?.();
  unsubscribeExternalWrites = subscribeExternalWrites((events) => {
    const chat = input.getState();
    if (!chat.pendingUserQuestionBySession?.size) return;
    const tree = useTreeStore.getState();
    for (const {
      sessionId,
      projectId,
      sceneId,
    } of chat.pendingUserQuestionBySession.values()) {
      if (projectId !== tree.projectId) continue;
      const turn = input.activeTurn?.(sessionId);
      const origin =
        turn?.sessionId === sessionId && turn.request.projectId === projectId
          ? turn.request
          : undefined;
      const target = sceneId ?? origin?.scopeAnchorId;
      if (!target) continue;
      const missing = !tree.nodes.some((node) => node.id === target);
      if (
        events.some((event) => {
          if (event.projectId !== projectId) return false;
          if (!sceneId && origin?.scope !== "folder") {
            return (
              event.entityId === target &&
              event.domain === origin?.scope &&
              ((event.domain === "codex" && event.opType === "entry.delete") ||
                (event.domain === "snippet" &&
                  event.opType === "snippet.delete"))
            );
          }
          if (event.domain === "grid") return missing;
          if (event.domain !== "tree") return false;
          const data = parseChangePayload(event.payload);
          if (event.opType === "tree.aiPlanUndo")
            return (
              missing &&
              payloadStringArray(data, "affectedIds").includes(target)
            );
          if (event.opType !== "tree.node.delete") return false;
          const deleted = payloadStringArray(data, "deletedIds");
          return deleted.length ? deleted.includes(target) : missing;
        })
      ) {
        chat._cancelPendingUserQuestion?.(sessionId);
      }
    }
  });
  // 終了や切替の前の確認（chatStopConfirm）が使う。
  registerActiveTurnStopper({
    // 前の回の解放後、次の送信が枠を取るまでの確認でも列を停止する。
    isActive: () => isActive() || !!input.getState().hasQueuedSend,
    scope: () => {
      const state = input.getState();
      const sessionId = state.activeSessionId ?? null;
      const ids = new Set(state.streamingSessionIds);
      if (state.isStreaming) ids.add(sessionId);
      const controls: TurnControl[] = [];
      let hasOtherTurn = false;
      for (const id of ids) {
        const control = input.activeTurn?.(id);
        if (control?.aborted) continue;
        if (control) controls.push(control);
        if (id !== sessionId) hasOtherTurn = true;
      }
      return {
        sessionId,
        generation: state.turnStartGeneration ?? 0,
        hasOtherTurn,
        controls,
      };
    },
    stopAll: (cause, controls) =>
      input.getState().stopConfirmedTurns?.(cause, controls),
    cancelPendingRetry: () => {
      input.getState().cancelRateLimitRetry?.();
      flushUnboundChatInputReturns?.();
    },
    stop: (cause) => input.getState().stopGeneration(cause),
  });
}
