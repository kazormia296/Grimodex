import type { AgentMessagePayload } from "@/features/chat/agent/agentTypes";
import type { ChatMessage } from "@/features/chat/chatTypes";
import { stripToolProtocol } from "@/features/chat/toolProtocol";

/** 通常の会話の本文。模倣を防ぐため、返答から擬似ツール記法を外す。 */
export function buildChatPayloadMessages(
  messages: ReadonlyArray<Pick<ChatMessage, "role" | "content">>,
) {
  return messages.map(({ role, content }) => ({
    role,
    content: role === "assistant" ? stripToolProtocol(content) : content,
  }));
}

export function buildAgentPayloadMessages({
  systemPrompt,
  history,
  content,
}: {
  systemPrompt: string;
  history: ReadonlyArray<Pick<ChatMessage, "role" | "content">>;
  content: string;
}): AgentMessagePayload[] {
  const agentMsgs: AgentMessagePayload[] = [];
  if (systemPrompt) {
    agentMsgs.push({ role: "system", content: systemPrompt });
  }
  for (const msg of history) {
    if (msg.role === "system") continue;
    if (msg.role === "user") {
      agentMsgs.push({ role: "user", content: msg.content });
    } else if (msg.role === "assistant") {
      // 過去ターンの assistant 本文に擬似ツール記法が混入していると、
      // モデルがそれを few-shot として模倣し続ける。履歴を戻す前に除去。
      agentMsgs.push({
        role: "assistant",
        content: stripToolProtocol(msg.content),
      });
    }
  }
  agentMsgs.push({ role: "user", content });
  return agentMsgs;
}
