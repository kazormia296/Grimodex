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
  cancelPendingRetry?(): void;
  stop(cause?: ChatStopCause): void;
}

let stopper: ActiveTurnStopper | null = null;

export function registerActiveTurnStopper(next: ActiveTurnStopper): void {
  stopper = next;
}

export function getActiveTurnStopper(): ActiveTurnStopper | null {
  return stopper;
}
