import type { ModelMessage } from "ai";

type JsonValue =
  | null
  | string
  | boolean
  | number
  | JsonValue[]
  | { [key: string]: JsonValue };
type AssistantPart = Exclude<
  Extract<ModelMessage, { role: "assistant" }>["content"][number],
  string
>;
type ReasoningProviderOptions = Extract<
  AssistantPart,
  { type: "reasoning" }
>["providerOptions"];

function record(value: unknown): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  )
    throw new Error("MASTRA_SDK_MESSAGE_INVALID");
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]) {
  if (
    Reflect.ownKeys(value).some(
      (key) => typeof key !== "string" || !allowed.includes(key),
    )
  )
    throw new Error("MASTRA_SDK_MESSAGE_INVALID");
}

function jsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return value;
  if (Array.isArray(value)) return value.map(jsonValue);
  const source = record(value);
  return Object.fromEntries(
    Object.entries(source).map(([key, item]) => [key, jsonValue(item)]),
  );
}

function sdkAssistantPart(value: unknown): AssistantPart {
  const part = record(value);
  switch (part.type) {
    case "text":
      exactKeys(part, ["type", "text"]);
      if (typeof part.text === "string")
        return { type: "text", text: part.text };
      break;
    case "reasoning": {
      exactKeys(part, ["type", "text", "providerOptions"]);
      if (typeof part.text !== "string") break;
      return {
        type: "reasoning",
        text: part.text,
        ...(part.providerOptions === undefined
          ? {}
          : {
              providerOptions: jsonValue(
                part.providerOptions,
              ) as ReasoningProviderOptions,
            }),
      };
    }
    case "tool-call":
      exactKeys(part, ["type", "toolCallId", "toolName", "input"]);
      if (
        typeof part.toolCallId === "string" &&
        typeof part.toolName === "string"
      )
        return {
          type: "tool-call",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input: jsonValue(part.input),
        };
  }
  throw new Error("MASTRA_SDK_MESSAGE_INVALID");
}

function nativeToolUse(value: unknown): AssistantPart {
  const use = record(value);
  exactKeys(use, ["id", "name", "input"]);
  if (typeof use.id !== "string" || typeof use.name !== "string")
    throw new Error("MASTRA_SDK_MESSAGE_INVALID");
  return {
    type: "tool-call",
    toolCallId: use.id,
    toolName: use.name,
    input: jsonValue(use.input),
  };
}

function nativeThinking(value: unknown): AssistantPart {
  const thinking = record(value);
  exactKeys(thinking, ["thinking", "signature"]);
  if (
    typeof thinking.thinking !== "string" ||
    typeof thinking.signature !== "string"
  )
    throw new Error("MASTRA_SDK_MESSAGE_INVALID");
  return {
    type: "reasoning",
    text: thinking.thinking,
    providerOptions: { grimodex: { signature: thinking.signature } },
  };
}

function nativeToolResult(
  message: Record<string, unknown>,
  toolNames: ReadonlyMap<string, string>,
) {
  exactKeys(message, ["role", "toolUseId", "content", "isError"]);
  if (
    typeof message.toolUseId !== "string" ||
    typeof message.content !== "string" ||
    (message.isError !== undefined && typeof message.isError !== "boolean")
  )
    throw new Error("MASTRA_SDK_MESSAGE_INVALID");
  const toolName = toolNames.get(message.toolUseId);
  if (toolName === undefined) throw new Error("MASTRA_SDK_MESSAGE_INVALID");
  return {
    role: "tool" as const,
    content: [
      {
        type: "tool-result" as const,
        toolCallId: message.toolUseId,
        toolName,
        output: {
          type:
            message.isError === true
              ? ("error-text" as const)
              : ("text" as const),
          value: message.content,
        },
      },
    ],
  };
}

export function toSdkMessages(messages: readonly unknown[]): ModelMessage[] {
  if (!Array.isArray(messages)) throw new Error("MASTRA_SDK_MESSAGE_INVALID");
  const toolNames = new Map<string, string>();
  for (const value of messages) {
    const message = record(value);
    if (message.role !== "assistant" || !Array.isArray(message.toolUses))
      continue;
    for (const item of message.toolUses) {
      const use = record(item);
      if (typeof use.id === "string" && typeof use.name === "string")
        toolNames.set(use.id, use.name);
    }
  }
  return messages.map((value): ModelMessage => {
    const message = record(value);
    const role = message.role;
    if (role === "tool_result") return nativeToolResult(message, toolNames);
    if (role === "system" || role === "user") {
      exactKeys(message, ["role", "content"]);
      if (typeof message.content !== "string")
        throw new Error("MASTRA_SDK_MESSAGE_INVALID");
      return { role, content: message.content };
    }
    if (role === "assistant") {
      exactKeys(message, ["role", "content", "toolUses", "thinkingBlocks"]);
      const content: AssistantPart[] | null =
        typeof message.content === "string"
          ? message.content
            ? [{ type: "text", text: message.content }]
            : []
          : Array.isArray(message.content)
            ? message.content.map(sdkAssistantPart)
            : null;
      if (!content) throw new Error("MASTRA_SDK_MESSAGE_INVALID");
      if (message.toolUses !== undefined) {
        if (!Array.isArray(message.toolUses))
          throw new Error("MASTRA_SDK_MESSAGE_INVALID");
        content.push(...message.toolUses.map(nativeToolUse));
      }
      if (message.thinkingBlocks !== undefined) {
        if (!Array.isArray(message.thinkingBlocks))
          throw new Error("MASTRA_SDK_MESSAGE_INVALID");
        content.push(...message.thinkingBlocks.map(nativeThinking));
      }
      return { role, content };
    }
    throw new Error("MASTRA_SDK_MESSAGE_INVALID");
  });
}
