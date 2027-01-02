import type { ChatMessage } from "@/features/chat/chatTypes";
import type { SummarizationPromptOptions } from "../ja/summarization";

/** 長い返答の間を、要約を頼む側が省いた所に置く印。 */
export const SUMMARIZATION_OMITTED_EN =
  "(The reply is long, so the part that was here is left out of this summarization request. The text before and after is not continuous.)";

export function buildSummarizationPromptEn(
  messages: ChatMessage[],
  opts?: SummarizationPromptOptions,
): string {
  const lines = messages.map((m) => {
    const roleLabel = m.role === "user" ? "User" : "Assistant";
    return `${roleLabel}: ${m.content}`;
  });

  const previousBlock = opts?.previousSummary
    ? `\nFrom the "Previous generation summary" below, carry over only what is still valid into the new summary: ` +
      `keep settled story facts, names and titles, and events of finished scenes, and replace agreements that the input messages changed ` +
      `with the new ones.\n` +
      `\n=== Previous generation summary ===\n${opts.previousSummary}\n`
    : "";

  return (
    `CONVERSATION CHECKPOINT — HANDOFF SUMMARY\n\n` +
    `You are creating a handoff summary for a fiction-writing session.\n` +
    `Structure the following so the next assistant can continue without losing context:\n\n` +
    `## Writing goals for this session\n` +
    `## Agreed decisions\n` +
    `## Mentioned Codex entries\n` +
    `## User style / tone preferences\n` +
    `## Drafts / proposals under review\n` +
    `## Open questions / pending actions\n\n` +
    `Output the summary only. Include an HTML comment on the first line:\n` +
    `<!-- gen=${opts?.generation ?? 1} source_msg_count=${messages.length} last_msg_id=... generated_at=... -->\n` +
    previousBlock +
    `\n=== Input messages ===\n` +
    lines.join("\n\n")
  );
}
