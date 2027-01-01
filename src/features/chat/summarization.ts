import type { ChatMessage } from "./chatTypes";
import type { ChatMessageResult } from "./chatApi";
import type { ChatSummary } from "./chatTypes";
import type { ThinkingParams } from "./agent/modelLimits";
import { ensurePromptsForLanguage, getPromptCatalog } from "@/prompts/index";
import { countTokens } from "./contextBuilder";
import { buildHandoffMetaComment } from "./conversationHistory";
import { stripToolProtocol } from "./toolProtocol";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";

export {
  shouldSummarize,
  selectSummarizationCandidates,
  computeL5UsedTokens,
  classifyMessagesForL5,
  isTier2Anchor,
  countTurns,
} from "./conversationHistory";

/**
 * 要約用プロンプトを構築する (handoff 形式)。
 */
export async function createSummarizationPrompt(
  candidates: ChatMessage[],
  opts: {
    lang?: string;
    previousSummary?: string;
    generation: number;
  },
): Promise<string> {
  const lang = opts.lang ?? "ja";
  await ensurePromptsForLanguage(lang);
  // モデルへ渡る要約プロンプトに擬似ツール記法 (<tool_call> / <tool_response>) を
  // 持ち込まない（security review F-4）。assistant 候補だけでなく、過去要約
  // (previousSummary) も再混入経路になるため両方を strip する。
  const cleaned = candidates.map((m) =>
    m.role === "assistant"
      ? { ...m, content: stripToolProtocol(m.content) }
      : m,
  );
  return getPromptCatalog(lang).summarization.buildPrompt(cleaned, {
    previousSummary: opts.previousSummary
      ? stripToolProtocol(opts.previousSummary)
      : opts.previousSummary,
    generation: opts.generation,
  });
}

/**
 * LLMを呼び出して要約を生成する。
 */
export async function runSummarization(
  candidates: ChatMessage[],
  sendMessage: (
    messages: { role: string; content: string }[],
    thinkingParams?: ThinkingParams,
  ) => Promise<ChatMessageResult>,
  opts: {
    projectId: string;
    lang?: string;
    previousSummary?: string;
    generation: number;
    sourceMsgCount: number;
    lastMsgId: string;
  },
): Promise<string> {
  const prompt = await createSummarizationPrompt(candidates, opts);
  const result = await sendMessage([{ role: "user", content: prompt }], {
    effort: "low",
  });
  // N4: 要約生成 (L5) の usage を台帳に記録する (従来は API usage を捨てていた)。
  void recordAiUsage({
    projectId: opts.projectId,
    surface: "summarization",
    tokensIn: result.inputTokens,
    tokensOut: result.outputTokens,
  });
  const trimmed = result.text.trim();
  const meta = buildHandoffMetaComment({
    generation: opts.generation,
    sourceMsgCount: opts.sourceMsgCount,
    lastMsgId: opts.lastMsgId,
    generatedAt: new Date().toISOString(),
  });
  return trimmed.startsWith("<!-- gen=") ? trimmed : `${meta}\n\n${trimmed}`;
}

export function estimateSummaryTokenCount(summaryText: string): number {
  return countTokens(summaryText);
}

export function getPreviousSummaryText(
  summaries: ChatSummary[],
): string | undefined {
  if (summaries.length === 0) return undefined;
  return summaries[summaries.length - 1].summary;
}

export function getMaxSummaryGeneration(summaries: ChatSummary[]): number {
  if (summaries.length === 0) return 0;
  return Math.max(...summaries.map((s) => s.generation));
}
