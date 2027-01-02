/**
 * 出典の会話（`source_chat_message_id`、`chat_messages` への検証／FK）に実行中の
 * assistant message を使う書き込み tool。実行の前にその行が保存されている必要がある。
 */
export const SOURCE_CHAT_MESSAGE_TOOL_NAMES = [
  "create_codex_entry",
  "create_snippet",
] as const;
export type SourceChatMessageToolName =
  (typeof SOURCE_CHAT_MESSAGE_TOOL_NAMES)[number];

export const SOURCE_CHAT_MESSAGE_TOOLS: ReadonlySet<string> = new Set(
  SOURCE_CHAT_MESSAGE_TOOL_NAMES,
);

export function isSourceChatMessageTool(
  name: unknown,
): name is SourceChatMessageToolName {
  return typeof name === "string" && SOURCE_CHAT_MESSAGE_TOOLS.has(name);
}
