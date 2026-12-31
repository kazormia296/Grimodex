import { parseChatMessageMetadata } from "@/features/chat/chatTypes";
import { pageTextFromCalls } from "@/features/chat/page/pageMessageText";
import type { PhoneChatMessage } from "./PhoneChatSurface";

const REPLY_LIMIT = 128;

function readReply(metadata: PhoneChatMessage["metadata"]) {
  const calls = parseChatMessageMetadata(metadata).tool_calls;
  return {
    metadata,
    pageText: pageTextFromCalls(calls),
    // 描画行にはページの HTML や他のツールの結果を残さない。
    figureCalls: Array.isArray(calls)
      ? calls.filter(
          (call) =>
            call &&
            typeof call === "object" &&
            "name" in call &&
            call.name === "show_figure",
        )
      : undefined,
  };
}

export function createPhoneChatTranscript() {
  let previous = new Map<string, ReturnType<typeof readReply>>();
  return (messages: readonly PhoneChatMessage[]) => {
    // 長い会話の先頭を読み直す間に、末尾のキャッシュを追い出さない。
    const next = new Map<string, ReturnType<typeof readReply>>();
    const rows = messages.map((message) => {
      if (message.role !== "assistant" || !message.metadata)
        return { ...message, figureCalls: undefined };
      const cached = previous.get(message.id);
      const reply =
        cached && cached.metadata === message.metadata
          ? cached
          : readReply(message.metadata);
      next.set(message.id, reply);
      if (next.size > REPLY_LIMIT) next.delete(next.keys().next().value!);
      return {
        ...message,
        text: reply.pageText
          ? [message.text, reply.pageText].filter(Boolean).join("\n")
          : message.text,
        figureCalls: reply.figureCalls,
      };
    });
    previous = next;
    return rows;
  };
}
