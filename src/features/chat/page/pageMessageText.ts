import { parseStoredChatPage } from "@/../electron/shared/chatPage";
import { parseChatMessageMetadata, type ChatMessage } from "../chatTypes";

export function storedPageCall(call: unknown) {
  if (
    call &&
    typeof call === "object" &&
    "name" in call &&
    call.name === "show_page" &&
    "page" in call &&
    call.page != null
  )
    return parseStoredChatPage(call.page);
  return undefined;
}

export function pageMessageText(
  message: ChatMessage,
  content = message.content,
) {
  if (message.role !== "assistant") return content;
  const calls = parseChatMessageMetadata(message.metadata).tool_calls;
  if (!Array.isArray(calls)) return content;
  for (const call of calls) {
    const page = storedPageCall(call);
    if (page)
      return [content, page.title, page.summary].filter(Boolean).join("\n");
  }
  return content;
}
