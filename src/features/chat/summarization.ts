import type { ChatMessage } from "./chatTypes";
import type { ChatMessageResult } from "./chatApi";
import type { ChatSummary } from "./chatTypes";
import type { ThinkingParams } from "./agent/modelLimits";
import { ensurePromptsForLanguage, getPromptCatalog } from "@/prompts/index";
import { countTokens } from "./contextBuilder";
import {
  buildHandoffMetaComment,
  summariesToSend,
  summaryBody,
} from "./conversationHistory";
import { stripToolProtocol } from "./toolProtocol";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { classifyStreamEnd } from "@/../electron/shared/chatStreamEnd";

export {
  shouldSummarize,
  selectSummarizationCandidates,
  computeL5UsedTokens,
  summariesToSend,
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
  // 注釈は下で付け直す。モデルが書いた注釈は、前の要約の写しの事がある。
  const body = summaryBody(result.text);
  if (!body) throw new Error("summarization returned no text");
  const meta = buildHandoffMetaComment({
    generation: opts.generation,
    sourceMsgCount: opts.sourceMsgCount,
    lastMsgId: opts.lastMsgId,
    generatedAt: new Date().toISOString(),
    cut:
      result.stopReason !== undefined &&
      classifyStreamEnd(result.stopReason) === "abnormal",
  });
  return `${meta}\n\n${body}`;
}

export function estimateSummaryTokenCount(summaryText: string): number {
  return countTokens(summaryText);
}

/**
 * 次の要約の入力に入れる、今までの要約。送信に並べている要約を全部渡す。道具の記法は、
 * 閉じていない物が後ろの要約まで消さないように、1 つずつ除き、除けない書きかけは全角にする。
 */
export function getPreviousSummaryText(
  summaries: ChatSummary[],
): string | undefined {
  return (
    summariesToSend(summaries)
      .map(({ summary }) =>
        stripToolProtocol(summary).replace(
          /<(?=\/?tool_(?:call|response))/gi,
          "＜",
        ),
      )
      .join("\n\n") || undefined
  );
}

export function getMaxSummaryGeneration(summaries: ChatSummary[]): number {
  if (summaries.length === 0) return 0;
  return Math.max(...summaries.map((s) => s.generation));
}
