import type { NapiBackendLike } from "../shared/ipcContract.js";
import { isRecord } from "./agentToolInputDigest.js";
import type { AgentWireResponse } from "./mastra/agentWire.js";
import {
  loadMastraRoundTrip,
  type MastraRoundTripInput,
} from "./mastraAgentLoader.js";

export function singleShotBackend(
  backend: NapiBackendLike,
  open: boolean,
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
    const run = loadMastraRoundTrip(open);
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
        return JSON.parse(wire) as AgentWireResponse;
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
