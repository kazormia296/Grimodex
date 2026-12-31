import type { ChatTurnStoreActionCompositionPorts } from "./chatTurnStoreActions";
import type { ChatState } from "./chatStoreTypes";
import type { ChatRetryTarget } from "./chatRateLimitRetry";

interface RetryTicket {
  target: ChatRetryTarget;
  attempt: number;
  current(): boolean;
  allowed(): boolean;
  detach(): void;
  release(): boolean;
  restore(): boolean;
}

export function createRetryRun(
  { get, set, turnRuntime }: ChatTurnStoreActionCompositionPorts,
  ticket: RetryTicket,
  text: string,
  instruction?: string,
  options?: Parameters<ChatState["sendMessage"]>[2],
) {
  let started = false;
  let saved = false;
  let accepted = false;
  let awaitingCapture = false;
  let cancelled = false;
  const restore = () => !saved && ticket.restore();
  const cancel = (stopping = false) => {
    cancelled = true;
    const { activeSessionId, activeProjectId } = ticket.target;
    const turn = started
      ? turnRuntime.coordinator.current(activeSessionId)
      : null;
    awaitingCapture = !!turn?.preTransportAdmissionPending;
    ticket.release();
    // release の同期通知中に表示先や回そのものが替わる場合がある。
    const state = get();
    if (
      turn &&
      !stopping &&
      state.activeSessionId === activeSessionId &&
      state.activeProjectId === activeProjectId &&
      turnRuntime.coordinator.isCurrent(turn)
    )
      state.stopGeneration();
    return !awaitingCapture && restore();
  };
  const run = async () => {
    if (!ticket.allowed() || get().isStreaming) {
      cancel();
      return;
    }
    started = true;
    try {
      await get().sendMessage(text, instruction, {
        ...options,
        _rateLimitRetry: ticket.attempt,
        _retryTurn: {
          target: ticket.target,
          current: () =>
            !cancelled && (ticket.current() || accepted) && ticket.allowed(),
          saved: () => {
            saved = true;
          },
          aborted: () => {
            if (accepted) restore();
          },
        },
        _onAccepted: () => {
          if (!ticket.current()) return;
          accepted = true;
          // 同期通知からの停止も、transport の開始前はこの札で受ける。
          try {
            set({ isRateLimitRetryPending: false });
            if (ticket.current()) options?._onAccepted?.();
          } finally {
            if (ticket.current()) ticket.detach();
          }
        },
      });
    } finally {
      if (!accepted && (awaitingCapture || ticket.release())) restore();
    }
  };
  return { run, cancel };
}
