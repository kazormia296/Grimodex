import {
  RESEARCH_SUBAGENT_TOOL,
  RESEARCH_SUBAGENT_TOOL_NAMES,
} from "./researchToolDefinitions.js";
import {
  ContextWindowExceededError,
  OllamaContextWindowTooSmallError,
} from "./turnPayloadFinalizer.js";

const MARKER = "...[truncated: 窓に入る分だけ]";
/** これより短い結果は切らない。切る時は、印と上限の知らせの分として余計に空ける。 */
const MARGIN_TOKENS = 64;
/** 短くしてよいのは読みの結果だけ。書込みの受領と利用者の答えは、そのまま残す。 */
const READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...RESEARCH_SUBAGENT_TOOL_NAMES,
  RESEARCH_SUBAGENT_TOOL,
]);

interface LoopMessage {
  readonly role: string;
  readonly content: string;
  readonly toolUses?: readonly { readonly id: string; readonly name: string }[];
  readonly toolUseId?: string;
}

/** 送信が窓を超えた量。ほかの失敗は 0。 */
export function getWindowOverflowTokens(error: unknown): number {
  return error instanceof ContextWindowExceededError ||
    error instanceof OllamaContextWindowTooSmallError
    ? error.overflowTokens
    : 0;
}

/** 数え直しの間、同じ文字列を数えるのは 1 回にする。 */
export function cacheTokenCounts(
  countTokens: (text: string) => number,
): (text: string) => number {
  const counts = new Map<string, number>();
  return (text) => {
    let count = counts.get(text);
    if (count === undefined) counts.set(text, (count = countTokens(text)));
    return count;
  };
}

/**
 * 窓を超えた送信から、一番大きい読みの結果を超えた分だけ短くする。切る結果が無ければ null。
 * 1 件で足りない時や、送る形での数え方がずれる時は、呼び手が数え直して繰り返す。
 */
export function shortenLargestReadResult<T extends LoopMessage>(
  messages: readonly T[],
  excessTokens: number,
  countTokens: (text: string) => number,
): T[] | null {
  const toolNames = new Map<string, string>();
  let largest = -1;
  let largestTokens = MARGIN_TOKENS;
  messages.forEach(({ role, content, toolUses, toolUseId }, index) => {
    for (const { id, name } of toolUses ?? []) toolNames.set(id, name);
    if (role !== "tool_result" || content === MARKER) return;
    if (!READ_TOOL_NAMES.has(toolNames.get(toolUseId ?? "") ?? "")) return;
    const tokens = countTokens(content);
    if (tokens <= largestTokens) return;
    largest = index;
    largestTokens = tokens;
  });
  if (largest < 0) return null;
  return messages.map((message, index) => {
    if (index !== largest) return message;
    // 前に付けた印は外して切り直す。本文が必ず短くなるので、繰り返しは終わる。
    const content = message.content.endsWith(MARKER)
      ? message.content.slice(0, -MARKER.length)
      : message.content;
    const keepTokens = Math.max(
      0,
      largestTokens - excessTokens - MARGIN_TOKENS,
    );
    const kept = content
      .slice(0, Math.floor((content.length * keepTokens) / largestTokens))
      .replace(/[\uD800-\uDBFF]$/, "");
    return { ...message, content: kept + MARKER };
  });
}
