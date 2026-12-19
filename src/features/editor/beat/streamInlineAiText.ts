import { useTreeStore } from "@/features/tree/treeStore";
import { loadInlineAiTransport } from "../inlineAi/inlineAiStreamLoader";
import type {
  InlineAiTextResult,
  StreamInlineAiTextOptions,
} from "../inlineAi/inlineAiTransport";

export type { InlineAiTextResult, StreamInlineAiTextOptions };

export async function streamInlineAiText(
  messages: { role: string; content: string }[],
  options: StreamInlineAiTextOptions,
): Promise<InlineAiTextResult> {
  const projectId =
    options.projectId === undefined
      ? useTreeStore.getState().projectId
      : options.projectId;
  try {
    const transport = await loadInlineAiTransport();
    return transport.streamInlineAiText(messages, { ...options, projectId });
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
