import type { ChatTurnStoreActionCompositionPorts } from "./chatTurnStoreActions";
import type { ChatState } from "./chatStoreTypes";

interface RetryTicket {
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
    awaitingCapture =
      started &&
      !!turnRuntime.coordinator.current()?.preTransportAdmissionPending;
    ticket.release();
    if (started && !stopping) get().stopGeneration();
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
