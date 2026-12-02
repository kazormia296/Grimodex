export interface StreamCompletion {
  stopReason: string;
  inputTokens?: number;
  outputTokens?: number;
  cost?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface StreamCallbacks {
  onTextDelta: (delta: string) => void;
  onThinkingDelta: (delta: string) => void;
  onDone: (info: StreamCompletion) => void;
  onError: (message: string) => void;
}

/** Audit failure ends local observation. It makes no claim about provider termination. */
export type TransportResult =
  | {
      status: "completed" | "stopped";
      info: StreamCompletion;
      text: string;
      thinking: string;
    }
  | { status: "failed"; source: "transport" | "audit"; message: string };

export interface ProjectionAttachment {
  unsubscribe(): void;
}

export interface TransportExecutionHandle {
  readonly executionId: string;
  /** Resolves once after the terminal audit barrier, or with a local audit failure. */
  readonly result: Promise<TransportResult>;
  subscribe(callbacks: StreamCallbacks): ProjectionAttachment;
  /** Remove current projections. A later subscription receives only new events. */
  detach(): void;
  /** Request termination. The observed terminal, rather than the request, settles the stream. */
  cancel(): void;
}

export interface CancellationDelivery {
  /** Projection state at the first accepted abort request. */
  readonly uiDeliveryEnded: boolean;
  readonly cleanupReturnedBeforeTerminalAuditDurable?: true;
}

/** The transport owns the audit listener. Projections receive only confirmed events. */
export function createTransportExecution(
  executionId: string,
  initial: StreamCallbacks,
  requestCancel: (delivery: CancellationDelivery) => void,
) {
  const subscribers = new Map<ProjectionAttachment, StreamCallbacks>();
  let ended = false;
  let resolve!: (result: TransportResult) => void;
  const result = new Promise<TransportResult>((settle) => {
    resolve = settle;
  });
  const handle: TransportExecutionHandle = {
    executionId,
    result,
    subscribe(callbacks) {
      const attachment = {
        unsubscribe: () => {
          subscribers.delete(attachment);
        },
      };
      if (!ended) subscribers.set(attachment, callbacks);
      return attachment;
    },
    detach() {
      subscribers.clear();
    },
    cancel() {
      requestCancel({ uiDeliveryEnded: subscribers.size === 0 });
    },
  };
  handle.subscribe(initial);

  // Capture memberships when the event arrives. Detach/unsubscribe may happen
  // while its audit write is pending, including from another projection callback.
  function delivery(notify: (callbacks: StreamCallbacks) => void): () => void {
    const recipients = [...subscribers.keys()];
    return () => {
      for (const recipient of recipients) {
        const callbacks = subscribers.get(recipient);
        if (!callbacks) continue;
        try {
          notify(callbacks);
        } catch {
          console.error("Chat stream projection callback failed");
        }
      }
    };
  }
  function finish(outcome: TransportResult, notify: () => void) {
    if (ended) return;
    ended = true;
    resolve(Object.freeze(outcome));
    try {
      notify();
    } finally {
      handle.detach();
    }
  }
  return {
    handle,
    delivery,
    finish,
    /** The existing UI cleanup ends delivery and requests a stop. */
    legacyCleanup() {
      handle.detach();
      requestCancel({
        uiDeliveryEnded: true,
        cleanupReturnedBeforeTerminalAuditDurable: true,
      });
    },
  };
}
