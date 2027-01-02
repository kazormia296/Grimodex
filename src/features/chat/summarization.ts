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
  const cleaned = candidates
    .map((m) =>
      m.role === "assistant"
        ? { ...m, content: stripToolProtocol(m.content) }
        : m,
    )
    .filter(({ content }) => content.trim());
  return getPromptCatalog(lang).summarization.buildPrompt(cleaned, {
    previousSummary: opts.previousSummary
      ? stripToolProtocol(opts.previousSummary)
      : opts.previousSummary,
    generation: opts.generation,
  });
}

/** 道具の記法を外し、似た語が残っても記法に見えない文にする。 */
const withoutToolTags = (text: string): string =>
  stripToolProtocol(text).replace(/<(?=\/?tool_(?:call|response))/gi, "＜");

/** 1 行ごとの話者の名前と区切りの分。 */
const ROW_LABEL_TOKENS = 16;

/** 間を省く返答で、最低限残す本文の量。これより短い返答は半分を残す。 */
const MIN_KEPT_TOKENS = 500;

/** まとめて数える字数。同じ字が続く文は、一度に数えると時間が字数の 2 乗で増える。 */
const COUNT_CHARS = 1_000;

/**
 * `COUNT_CHARS` 字ごとに数えた token の累計。まとめて数えた量より多めになる事が多いが、区切りごとに
 * 1 少なくなる事もある。差は、依頼の側で使わずに空けておく 1 割に収まる。
 */
function countByPart(chars: readonly string[]): number[] {
  const totals = [0];
  for (let from = 0; from < chars.length; from += COUNT_CHARS) {
    const part = chars.slice(from, from + COUNT_CHARS).join("");
    totals.push(totals.at(-1)! + countTokens(part));
  }
  return totals;
}

/**
 * 文を `tokens` に収める。前と後ろを同じ長さだけ使い、省いた間に `omitted` を置く。場所で token の
 * 濃さが違っても十分に使えるように、長さは範囲を半分ずつ狭めて決める。数え直すのは両端だけ。
 */
function shortenMiddle(
  chars: readonly string[],
  totals: readonly number[],
  tokens: number,
  omitted: string,
): string {
  const gap = `\n\n${omitted}\n\n`;
  const ends = (length: number) =>
    [Math.ceil(length / 2), chars.length - Math.floor(length / 2)] as const;
  const text = (from: number, to: number) => chars.slice(from, to).join("");
  const size = (length: number) => {
    const [front, back] = ends(length);
    const before = Math.floor(front / COUNT_CHARS);
    const after = Math.ceil(back / COUNT_CHARS);
    return (
      totals[before]! +
      countTokens(text(before * COUNT_CHARS, front)) +
      countTokens(gap) +
      countTokens(text(back, after * COUNT_CHARS)) +
      totals.at(-1)! -
      totals[after]!
    );
  };
  let fits = 0;
  let over = chars.length;
  while (over - fits > 1) {
    const length = Math.floor((fits + over) / 2);
    if (size(length) > tokens) over = length;
    else fits = length;
  }
  const [front, back] = ends(fits);
  return text(0, front) + gap + text(back, chars.length);
}

/**
 * 1 回の依頼に入れる返答を、古い側から `inputTokens` に収まる分だけ選ぶ。続きは次の送信で要約する。
 * 行の順と世代の順をそろえるため、途中の返答は飛ばさない。最初の返答だけで収まらない時は、間を
 * 省いて頼む。残せる本文が少なすぎる時は、どれも頼まない。道具の記法を除くと空の返答は依頼に
 * 出ないので、数えずに前後の返答と一緒に選び、それだけの時は頼まない。
 */
export async function fitSummarizationCandidates(
  candidates: ChatMessage[],
  inputTokens: number,
  opts: Parameters<typeof createSummarizationPrompt>[1],
): Promise<ChatMessage[]> {
  const available =
    inputTokens -
    countTokens(await createSummarizationPrompt([], opts)) -
    ROW_LABEL_TOKENS;
  const { omitted } = getPromptCatalog(opts.lang ?? "ja").summarization;
  const fitted: ChatMessage[] = [];
  let used = 0;
  for (const row of candidates) {
    const content = stripToolProtocol(row.content);
    if (!content.trim()) {
      fitted.push(row);
      continue;
    }
    const tokens = countByPart([...content]).at(-1)!;
    if (used + tokens > available) {
      if (used) return fitted;
      const kept = available - countTokens(omitted);
      if (kept < Math.min(tokens / 2, MIN_KEPT_TOKENS)) return [];
      // 切れ目で、似た語（`<tool_calls>` など）が道具の記法に見えないようにする。
      const chars = [...withoutToolTags(row.content)];
      const shortened = shortenMiddle(
        chars,
        countByPart(chars),
        available,
        omitted,
      );
      return [...fitted, { ...row, content: shortened }];
    }
    fitted.push(row);
    used += tokens + ROW_LABEL_TOKENS;
  }
  return used ? fitted : [];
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
      .map(({ summary }) => withoutToolTags(summary))
      .join("\n\n") || undefined
  );
}

export function getMaxSummaryGeneration(summaries: ChatSummary[]): number {
  if (summaries.length === 0) return 0;
  return Math.max(...summaries.map((s) => s.generation));
}
