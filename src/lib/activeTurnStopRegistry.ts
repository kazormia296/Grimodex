import type { TurnControl } from "@/features/chat/turn/turnCoordinator";
import type { AgentRunStopWord } from "@/../electron/shared/agentRunStopReason";

export type ChatStopCause = Extract<
  AgentRunStopWord,
  "author_stop" | "project_switch" | "workspace_switch" | "window_close"
>;

/**
 * 生成中の応答を持つ機能（chat の store）が登録する口。終了や切替の前の確認が使う。
 * 切替の側（projectStore など）が chat の store を直接読まないためにある。
 */
export interface ActiveTurnStopper {
  isActive(): boolean;
  scope?(): {
    sessionId: string | null;
    generation: number;
    hasOtherTurn: boolean;
    controls?: readonly TurnControl[];
  };
  stopAll?(
    cause: ChatStopCause | undefined,
    controls: readonly TurnControl[],
  ): void;
  cancelPendingRetry?(): void;
  stop(cause?: ChatStopCause): void;
}

// 入力欄の chunk が置き場を作った後だけ、静止の入口から同期で書き出す。
export let flushUnboundChatInputReturns: (() => void) | undefined;

export function registerChatInputReturnFlush(flush: () => void): void {
  flushUnboundChatInputReturns = flush;
}

let stopper: ActiveTurnStopper | null = null;

export function registerActiveTurnStopper(next: ActiveTurnStopper): void {
  stopper = next;
}

export function getActiveTurnStopper(): ActiveTurnStopper | null {
  return stopper;
}

/** 確認や保存の間に始まり、すでに終わった回も開始世代で検出する。 */
export function captureChatStopScope() {
  const initial = stopper?.scope?.();
  const wasActive = stopper?.isActive();
  const isCurrent = (current = stopper?.scope?.()) =>
    (initial?.generation ?? 0) === (current?.generation ?? 0) &&
    (wasActive
      ? initial?.sessionId === current?.sessionId
      : !stopper?.isActive());
  return {
    initial,
    isCurrent,
    canSwitch: (afterStop = false) => {
      const current = stopper?.scope?.();
      return (
        isCurrent(current) &&
        !current?.hasOtherTurn &&
        (!afterStop || !current?.controls?.length)
      );
    },
  };
}

/** 確認なしの経路では、最初から裏で動いている回も拒む。 */
export function captureChatSwitchGuard(): () => boolean {
  const { initial, canSwitch } = captureChatStopScope();
  return () => !initial?.hasOtherTurn && canSwitch();
}
