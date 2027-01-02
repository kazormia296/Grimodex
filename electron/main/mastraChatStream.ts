import type { CommandArgs, NapiBackendLike } from "../shared/ipcContract.js";
import { MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX } from "../shared/mastraAgentTurnWire.js";
import type { AgentWireResponse } from "./mastra/agentWire.js";
import type { RoundTripStreamTap } from "./roundTripStreamTap.js";

// 遅着した通知も全窓への配信から外せるよう、本体で発行する実行 ID を区別する。
export const MASTRA_CHAT_STREAM_PREFIX = "mastra-chat:";

/** Native の完了と EventQueue の終端は到着順が決まっていない。両方を待つ。 */
export async function sendMastraChatStream(
  tap: RoundTripStreamTap,
  backend: NapiBackendLike,
  args: CommandArgs & { streamId: string },
  settings: unknown,
  apiKey: string,
  signal: AbortSignal,
  publish: (delta: string) => void,
): Promise<AgentWireResponse> {
  const { streamId } = args;
  let text = "";
  let thinking = "";
  let invalid = false;
  const abort = () => {
    void backend.abortChatStream(streamId).catch(() => {});
  };
  let finish!: (response: AgentWireResponse | null) => void;
  const terminal = new Promise<AgentWireResponse | null>((resolve) => {
    finish = resolve;
  });
  const unregister = tap.register(streamId, ({ channel, payload }) => {
    const data = payload as Record<string, unknown>;
    if (channel === "chat:stream-chunk") {
      if (invalid) return;
      const delta = data.delta;
      if (
        typeof delta !== "string" ||
        (data.block_type !== "text" && data.block_type !== "thinking") ||
        text.length + thinking.length + delta.length >
          MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX
      ) {
        invalid = true;
        abort();
      } else if (data.block_type === "thinking") {
        thinking += delta;
      } else if (delta) {
        text += delta;
        // 停止の後は画面に出さない。本文は、最後まで届いた応答の記録に使う。
        if (!signal.aborted) publish(delta);
      }
      return;
    }
    if (
      invalid ||
      channel !== "chat:stream-done" ||
      typeof data.stop_reason !== "string"
    ) {
      finish(null);
      return;
    }
    const usage = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) ? value : null;
    finish({
      blocks: [
        ...(thinking ? [{ type: "thinking" as const, content: thinking }] : []),
        { type: "text", content: text },
      ],
      stopReason: data.stop_reason,
      inputTokens: usage(data.input_tokens),
      outputTokens: usage(data.output_tokens),
      cacheReadTokens: usage(data.cache_read_tokens),
      cacheWriteTokens: usage(data.cache_write_tokens),
      cost: usage(data.cost),
    });
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    await backend.sendChatMessageStream(args, settings, apiKey);
    timer = setTimeout(() => finish(null), 5000);
    const response = await terminal;
    if (!response) throw new Error("MASTRA_AGENT_TURN_FAILED");
    return response;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    unregister();
  }
}
