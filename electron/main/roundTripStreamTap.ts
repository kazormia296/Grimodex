export type RoundTripStreamEvent = {
  readonly channel:
    | "chat:stream-chunk"
    | "chat:stream-done"
    | "chat:stream-error"
    | "inline-ai:stream-chunk"
    | "inline-ai:stream-done"
    | "inline-ai:stream-error";
  readonly payload: unknown;
};

export type RoundTripStreamTap = {
  register(
    streamId: string,
    receive: (event: RoundTripStreamEvent) => void,
  ): () => void;
  handleBackendEvent(channel: string, payload: unknown): void;
  cancel(streamId: string): void;
  clear(): void;
  size(): number;
};

const STREAM_CHANNELS = new Set<RoundTripStreamEvent["channel"]>([
  "chat:stream-chunk",
  "chat:stream-done",
  "chat:stream-error",
  "inline-ai:stream-chunk",
  "inline-ai:stream-done",
  "inline-ai:stream-error",
]);

function eventStreamId(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload))
    return null;
  const streamId = (payload as { streamId?: unknown }).streamId;
  return typeof streamId === "string" && streamId.length > 0 ? streamId : null;
}

export function createRoundTripStreamTap(): RoundTripStreamTap {
  const receivers = new Map<
    string,
    { receive: (event: RoundTripStreamEvent) => void }
  >();

  const cancel = (streamId: string): void => {
    receivers.delete(streamId);
  };

  return {
    register(streamId, receive) {
      if (!streamId || receivers.has(streamId)) {
        throw new Error("streamId must be non-empty and unique");
      }
      const registration = { receive };
      receivers.set(streamId, registration);
      return () => {
        if (receivers.get(streamId) === registration) cancel(streamId);
      };
    },
    handleBackendEvent(channel, payload) {
      if (!STREAM_CHANNELS.has(channel as RoundTripStreamEvent["channel"]))
        return;
      const streamId = eventStreamId(payload);
      if (!streamId) return;
      const registration = receivers.get(streamId);
      if (!registration) return;
      const event = {
        channel: channel as RoundTripStreamEvent["channel"],
        payload,
      };
      if (
        channel.endsWith(":stream-done") ||
        channel.endsWith(":stream-error")
      ) {
        receivers.delete(streamId);
      }
      registration.receive(event);
    },
    cancel,
    clear() {
      receivers.clear();
    },
    size() {
      return receivers.size;
    },
  };
}

export const mainRoundTripStreamTap = createRoundTripStreamTap();

export function observeMainBackendEvent(
  channel: string,
  payload: unknown,
): void {
  mainRoundTripStreamTap.handleBackendEvent(channel, payload);
}
