import type {
  ChatMessage,
  ChatMessageMetadata,
  ChatSummary,
} from "./chatTypes";
import { parseChatMessageMetadata } from "./chatTypes";
import { countTokens } from "./contextBuilder";
import { stripToolProtocol } from "./toolProtocol";

export const TIER2_SUB_BUDGET_RATIO = 0.4;
export const PREVENTIVE_TURN_THRESHOLD = 4;
export const PREVENTIVE_BUDGET_RATIO = 0.8;
export const EMERGENCY_MIN_TURNS = 3;
export const RECENT_TURN_PAIRS = 3;

function nonSystemMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.filter((m) => m.role !== "system");
}

export function countTurns(messages: ChatMessage[]): number {
  return Math.floor(nonSystemMessages(messages).length / 2);
}

export function isTier2Anchor(
  msg: ChatMessage,
  meta: ChatMessageMetadata,
): boolean {
  if (msg.role === "user") return true;
  if (meta.insertedToEditor === true) return true;
  if (Array.isArray(meta.extractedCodex) && meta.extractedCodex.length > 0) {
    return true;
  }
  if (
    Array.isArray(meta.extractedSnippets) &&
    meta.extractedSnippets.length > 0
  ) {
    return true;
  }
  return false;
}

/** Tier 1: first user message + last 3 turn-pairs (max 6 messages). */
export function getTier1Messages(messages: ChatMessage[]): ChatMessage[] {
  const nonSystem = nonSystemMessages(messages).filter((m) => !m.isSummarized);
  if (nonSystem.length === 0) return [];

  const firstUserIdx = nonSystem.findIndex((m) => m.role === "user");
  const tier1Ids = new Set<string>();

  if (firstUserIdx >= 0) {
    tier1Ids.add(nonSystem[firstUserIdx].id);
  }

  const recentCount = RECENT_TURN_PAIRS * 2;
  for (const m of nonSystem.slice(-recentCount)) {
    tier1Ids.add(m.id);
  }

  return nonSystem.filter((m) => tier1Ids.has(m.id));
}

export function classifyMessagesForL5(
  messages: ChatMessage[],
  l5Budget: number,
): {
  tier1: ChatMessage[];
  tier2: ChatMessage[];
  tier3: ChatMessage[];
} {
  const nonSystem = nonSystemMessages(messages).filter((m) => !m.isSummarized);
  const tier1 = getTier1Messages(messages);
  const tier1Ids = new Set(tier1.map((m) => m.id));

  const tier2Candidates: ChatMessage[] = [];
  for (const m of nonSystem) {
    if (tier1Ids.has(m.id)) continue;
    const meta = parseChatMessageMetadata(m.metadata);
    if (isTier2Anchor(m, meta)) {
      tier2Candidates.push(m);
    }
  }

  // Newest first within Tier 2 sub-budget (L5 × 40%).
  const tier2Budget = Math.floor(l5Budget * TIER2_SUB_BUDGET_RATIO);
  const tier2NewestFirst = [...tier2Candidates].reverse();
  const tier2: ChatMessage[] = [];
  let tier2Tokens = 0;
  for (const m of tier2NewestFirst) {
    const tokens = countTokens(m.content);
    if (tier2.length === 0 || tier2Tokens + tokens <= tier2Budget) {
      tier2.push(m);
      tier2Tokens += tokens;
    } else {
      break;
    }
  }
  const tier2Ids = new Set(tier2.map((m) => m.id));

  const tier3 = nonSystem.filter(
    (m) => !tier1Ids.has(m.id) && !tier2Ids.has(m.id) && m.role === "assistant",
  );

  return { tier1, tier2, tier3 };
}

/** 一覧に足す要約の印（DB に無い行）の ID。 */
export const summaryMarkerId = (summaryId: string): string =>
  `summary-${summaryId}`;

/**
 * 元の行が後から削除された要約と、その後の世代の要約を `stale` に分ける。要約は元の行数と同じ数の
 * 行に紐づけて保存するので、紐づく行が減っていれば削除されている。後の世代は前の要約を入力に
 * 受け取っている。元の行数が 0 の要約は、削除の有無を調べられないため `kept` に入れる。
 */
export function splitStaleSummaries<
  T extends Pick<
    ChatSummary,
    "generation" | "sourceMsgCount" | "sourceMessageIds"
  >,
>(summaries: readonly T[]): { kept: T[]; stale: T[] } {
  const from = Math.min(
    ...summaries
      .filter((row) => row.sourceMessageIds.length < row.sourceMsgCount)
      .map(({ generation }) => generation),
  );
  return {
    kept: summaries.filter(({ generation }) => generation < from),
    stale: summaries.filter(({ generation }) => generation >= from),
  };
}

/** 一緒に並べる、途中で切れた要約の数。毎回切れるモデルで、送る量が増え続けないようにする。 */
const MAX_CUT_SUMMARIES = 2;

const isCutSummary = (summary: string): boolean =>
  /^<!-- gen=[^>]* cut=1 -->/.test(summary);

/** 要約の本文。道具の記法と、先頭に並んだ注釈は全部外す。 */
export const summaryBody = (summary: string): string =>
  stripToolProtocol(summary)
    .replace(/^(?:\s*<!-- gen=[^>]*-->)+/, "")
    .trim();

/** 前の世代の内容を引き継ぐ要約か。途中で切れた要約と、本文の無い要約は引き継がない。 */
export const inheritsEarlierSummaries = (summary: string): boolean =>
  !isCutSummary(summary) && !!summaryBody(summary);

/**
 * 送信に並べる要約（世代の順の列から選ぶ）。次の世代の要約は、並べていた要約を入力に含むので、
 * 続きのある要約は外す。途中で切れた要約は前の内容を引き継いだとは言えないので、続きに数えず、
 * 新しい物から `MAX_CUT_SUMMARIES` 件まで並べる。
 * 本文の無い要約は何も引き継がないので、その前の要約も並べる。同じ世代の要約は互いを含まない。
 * 後の世代がある時は、その並びの最後の 1 つだけを引き継がれたと数える。
 */
export function summariesToSend<
  T extends Pick<ChatSummary, "generation" | "summary">,
>(summaries: readonly T[]): T[] {
  const listed = summaries.filter(({ generation }, index) => {
    const next = summaries
      .slice(index + 1)
      .find(({ summary }) => !isCutSummary(summary));
    return !next || next.generation <= generation || !summaryBody(next.summary);
  });
  const olderCuts = new Set(
    listed
      .filter(({ summary }) => isCutSummary(summary))
      .slice(0, -MAX_CUT_SUMMARIES),
  );
  return listed.filter((row) => !olderCuts.has(row));
}

/**
 * 要約で置き換えた返答のうち、送る要約（`sent`）のどれにも内容が入っていない物の ID。`summaries` は世代の順の列。
 * 要約には元の返答の内容が入る。途中で切れていなければ、その時に並べていた要約の内容も引き継ぐ。
 * 本文の無い要約には何も入っていない。元の行が分からない要約の分は数えない。
 */
export function repliesMissingFromSummaries<
  T extends Pick<ChatSummary, "generation" | "summary" | "sourceMessageIds">,
>(summaries: readonly T[], sent: readonly T[]): Set<string> {
  const contents = new Map<T, ReadonlySet<string>>();
  const contentsOf = (rows: readonly T[]) =>
    rows.flatMap((row) => [...(contents.get(row) ?? [])]);
  for (const row of summaries) {
    const inherited = inheritsEarlierSummaries(row.summary)
      ? summariesToSend(
          summaries.filter(({ generation }) => generation < row.generation),
        )
      : [];
    contents.set(
      row,
      new Set([
        ...(summaryBody(row.summary) ? row.sourceMessageIds : []),
        ...contentsOf(inherited),
      ]),
    );
  }
  const included = new Set(contentsOf(sent));
  return new Set(
    summaries
      .flatMap(({ sourceMessageIds }) => sourceMessageIds)
      .filter((id) => !included.has(id)),
  );
}

/**
 * 履歴の `rows` と一緒に送る要約。元の返答が全部、原文のまま `rows` に並ぶ要約は、重なるので外す。要約を
 * 保存した後、返答を畳む前に止まった時と、別の窓で要約した時に残る。外すと、前の世代から引き継いだ
 * 返答の内容がどこにも入らなくなる時は、どの要約も外さない。
 */
export function summariesToSendBesideRows<
  T extends Pick<ChatSummary, "generation" | "summary" | "sourceMessageIds">,
>(
  summaries: readonly T[],
  rows: readonly Pick<ChatMessage, "id" | "isSummarized">[],
): T[] {
  const unfolded = new Set(
    rows.filter((row) => !row.isSummarized).map(({ id }) => id),
  );
  const all = summariesToSend(summaries);
  const others = summariesToSend(
    summaries.filter(
      ({ sourceMessageIds }) =>
        sourceMessageIds.length === 0 ||
        !sourceMessageIds.every((id) => unfolded.has(id)),
    ),
  );
  const missing = repliesMissingFromSummaries(summaries, all);
  const losesReplies = [...repliesMissingFromSummaries(summaries, others)].some(
    (id) => !missing.has(id) && !unfolded.has(id),
  );
  return losesReplies ? all : others;
}

export function computeL5UsedTokens(
  messages: ChatMessage[],
  summaries: string[],
  l5Budget: number,
): number {
  const summaryTokens = summaries.reduce((sum, s) => sum + countTokens(s), 0);
  const { tier1, tier2, tier3 } = classifyMessagesForL5(messages, l5Budget);
  const messageTokens = [...tier1, ...tier2, ...tier3].reduce(
    (sum, m) => sum + countTokens(m.content),
    0,
  );
  return summaryTokens + messageTokens;
}

export function shouldSummarize(
  messages: ChatMessage[],
  l5Budget: number,
  l5UsedTokens: number,
): boolean {
  const turns = countTurns(messages);
  if (turns < EMERGENCY_MIN_TURNS) return false;

  const usageRatio = l5Budget > 0 ? l5UsedTokens / l5Budget : 1;

  if (usageRatio > 1) return true;
  if (
    turns > PREVENTIVE_TURN_THRESHOLD &&
    usageRatio > PREVENTIVE_BUDGET_RATIO
  ) {
    return true;
  }
  return false;
}

/** Tier 3 assistant messages only — summarization candidates. */
export function selectSummarizationCandidates(
  messages: ChatMessage[],
  l5Budget: number,
): ChatMessage[] {
  const { tier3 } = classifyMessagesForL5(messages, l5Budget);
  return tier3.filter((m) => !m.isSummarized);
}

export function buildHandoffMetaComment(opts: {
  generation: number;
  sourceMsgCount: number;
  lastMsgId: string;
  generatedAt: string;
  /** 出力が途中で切れた要約か。 */
  cut?: boolean;
}): string {
  return `<!-- gen=${opts.generation} source_msg_count=${opts.sourceMsgCount} last_msg_id=${opts.lastMsgId} generated_at=${opts.generatedAt}${opts.cut ? " cut=1" : ""} -->`;
}

export function parseHandoffMetaComment(summary: string): {
  generation?: number;
  sourceMsgCount?: number;
  lastMsgId?: string;
} {
  const match = summary.match(
    /<!-- gen=(\d+) source_msg_count=(\d+) last_msg_id=([^\s]+)/,
  );
  if (!match) return {};
  return {
    generation: Number(match[1]),
    sourceMsgCount: Number(match[2]),
    lastMsgId: match[3],
  };
}
