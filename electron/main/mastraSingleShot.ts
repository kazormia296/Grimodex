import type { NapiBackendLike } from "../shared/ipcContract.js";
import { mainRoundTripStreamTap } from "./roundTripStreamTap.js";
import { isRecord } from "./agentToolInputDigest.js";
import {
  loadMastraRoundTrip,
  type MastraRoundTripInput,
} from "./mastraAgentLoader.js";

/** 1 往復の送信の結果（Mastra の wire 応答）。 */
type RoundTripSendResult = Awaited<ReturnType<MastraRoundTripInput["send"]>>;

/**
 * 1 往復の実行口。製品は bundle を読む（既定）。差し込みは main の生成時の引数だけで、
 * env・IPC・preload からは渡せない（製品の入口は渡さない）。
 */
export type SingleShotRoundTrip = (
  input: MastraRoundTripInput,
) => Promise<unknown>;

export function streamShotBackend(
  backend: NapiBackendLike,
  open: boolean,
  roundTrip?: SingleShotRoundTrip,
): NapiBackendLike {
  if (!open) return backend;
  const send: NapiBackendLike["sendChatMessageStream"] = async (
    args,
    settings,
    apiKey,
  ) => {
    if (
      !isRecord(args) ||
      typeof args.streamId !== "string" ||
      !Array.isArray(args.messages) ||
      !args.messages.every(
        (message: unknown) =>
          isRecord(message) &&
          Object.keys(message).length === 2 &&
          (message.role === "system" ||
            message.role === "user" ||
            message.role === "assistant") &&
          typeof message.content === "string",
      )
    ) {
      throw new Error("invalid messages for send_chat_message_stream");
    }
    const run = roundTrip ?? loadMastraRoundTrip(open);
    const dispose = mainRoundTripStreamTap.register(args.streamId, () => {});
    try {
      await run({
        mode: "stream",
        signal: new AbortController().signal,
        request: args as MastraRoundTripInput["request"],
        settingsProvider:
          isRecord(settings) && typeof settings.provider === "string"
            ? settings.provider
            : null,
        async send(request) {
          await backend.sendChatMessageStream(request, settings, apiKey);
          return { blocks: [], stopReason: "end_turn" };
        },
      });
    } finally {
      dispose();
    }
  };
  return new Proxy(backend, {
    get(target, property) {
      if (property === "sendChatMessageStream") return send;
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function singleShotBackend(
  backend: NapiBackendLike,
  open: boolean,
  roundTrip?: SingleShotRoundTrip,
): NapiBackendLike {
  if (!open) return backend;
  const send: NapiBackendLike["sendChatMessage"] = async (
    args,
    settings,
    apiKey,
  ) => {
    // SDK が添付や URL を解釈しないよう、単発のテキスト履歴だけを通す。
    if (
      !isRecord(args) ||
      !Array.isArray(args.messages) ||
      !args.messages.every(
        (message: unknown) =>
          isRecord(message) &&
          Object.keys(message).length === 2 &&
          (message.role === "system" ||
            message.role === "user" ||
            message.role === "assistant") &&
          typeof message.content === "string",
      )
    ) {
      throw new Error("invalid messages for send_chat_message");
    }
    const run = roundTrip ?? loadMastraRoundTrip(open);
    let wire: string | undefined;
    await run({
      mode: "generate",
      signal: new AbortController().signal,
      request: args as MastraRoundTripInput["request"],
      settingsProvider:
        isRecord(settings) && typeof settings.provider === "string"
          ? settings.provider
          : null,
      async send(request) {
        wire = await backend.sendChatMessage(request, settings, apiKey);
        return JSON.parse(wire) as RoundTripSendResult;
      },
    });
    // IPC には SDK の表現ではなく Native の JSON をそのまま渡す。
    if (wire === undefined) throw new Error("MASTRA_ROUND_TRIP_NOT_SENT");
    return wire;
  };
  return new Proxy(backend, {
    get(target, property) {
      if (property === "sendChatMessage") return send;
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
