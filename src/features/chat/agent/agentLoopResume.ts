import {
  chatToolRecordParams,
  hasRecordedFigure,
  hasRecordedPage,
  restoredPageError,
} from "../../../../electron/shared/chatDisplayTurn";
import {
  FIGURE_SHOWN,
  SHOW_FIGURE,
} from "../../../../electron/shared/chatFigureTool";
import {
  PAGE_SHOWN,
  SHOW_PAGE,
} from "../../../../electron/shared/chatPageTool";
import { PAGE_SUMMARY_FIX } from "../../../../electron/shared/chatPage";
import type {
  AgentRunCheckpointCounters,
  AgentRunCheckpointCut,
} from "../../../../electron/shared/agentRunCheckpointWire";
import type {
  AgentLLMResponse,
  AgentMessagePayload,
  Citation,
  ThinkingBlock,
  ToolCallRecord,
  ToolResult,
  ToolUseBlock,
} from "./agentTypes";

export type AgentLoopCounters = Omit<
  AgentRunCheckpointCounters,
  "research" | "uiOperations" | "ir"
>;
type ToolResultCut = Extract<AgentRunCheckpointCut, { kind: "tool_result" }>;
type SavedResult = Pick<ToolResultCut, "content" | "isError">;

export type AgentLoopCut =
  | ToolResultCut
  | { kind: "counters"; counters: AgentLoopCounters };

export interface AgentLoopResume extends AgentLoopCounters {
  toolCallRecords: readonly ToolCallRecord[];
  citations: readonly Citation[];
  batch?: {
    response: AgentLLMResponse;
    done: ReadonlyMap<string, SavedResult>;
  };
}

export interface AgentLoopCheckpointTurn {
  text: string;
  thinkingBlocks: ThinkingBlock[];
  toolUses: ToolUseBlock[];
  results: Omit<ToolResultCut, "kind">[];
}

/** ask_user はデータ取得予算を消費せず、別枠で数える。 */
export const ASK_USER_TOOL = "ask_user";

type LoopLimits = {
  tokenBudget: number;
  maxToolCalls: number;
  maxUserQuestions: number;
};

type LimitMessages = {
  callLimitMessage: string;
  tokenBudgetMessage: string;
  userQuestionLimitMessage?: string;
};

export function getAgentLoopLimitReason(
  counters: Pick<
    AgentLoopCounters,
    "userQuestionCalls" | "totalCalls" | "totalTokens"
  >,
  limits: LoopLimits,
): AgentLoopCounters["limitReason"] {
  if (counters.userQuestionCalls >= limits.maxUserQuestions)
    return "limit_questions";
  if (counters.totalCalls >= limits.maxToolCalls) return "limit_calls";
  if (counters.totalTokens >= limits.tokenBudget) return "limit_tokens";
  return null;
}

export function agentLoopLimitMessage(
  reason: AgentLoopCounters["limitReason"],
  messages: LimitMessages,
): AgentMessagePayload {
  const content =
    reason === "limit_questions"
      ? (messages.userQuestionLimitMessage ?? messages.callLimitMessage)
      : reason === "limit_tokens"
        ? messages.tokenBudgetMessage
        : messages.callLimitMessage;
  return { role: "user", content };
}

export function agentLoopAssistantMessage(
  content: string,
  toolUses: ToolUseBlock[],
  thinkingBlocks: ThinkingBlock[],
): AgentMessagePayload {
  return {
    role: "assistant",
    content,
    toolUses,
    ...(thinkingBlocks.length ? { thinkingBlocks } : {}),
  };
}

export function agentLoopToolResultMessage(
  toolUseId: string,
  { content, isError }: SavedResult,
): AgentMessagePayload {
  return { role: "tool_result", toolUseId, content, isError };
}

/**
 * 1 件の tool_result が会話に積めるトークン上限（tokenBudget に対する割合）。
 * budget 判定は結果追加後にしか走らないため、巨大な get_scene 一発で
 * 文脈窓を溢れさせない事前ガードとして個別結果を切り詰める。
 */
const TOOL_RESULT_TOKEN_CAP_RATIO = 0.25;

export function formatAgentLoopToolResult(
  result: ToolResult,
  tokenBudget: number,
  countTokens: (content: string) => number,
): ToolResultCut {
  const { toolCallId, error, summary, exposure } = result;
  let { tokensUsed } = result;
  // not-found 系は content:null + summary に理由を載せて返ってくる。
  // JSON.stringify(null) の literal "null" を LLM に渡さず summary を会話へ
  // 格上げする（summary も空なら明示の not-found メッセージ）。
  let content = error
    ? `Error: ${error}`
    : result.content == null
      ? summary || "No result (not found)."
      : JSON.stringify(result.content);
  const tokenCap = Math.max(
    1,
    Math.floor(tokenBudget * TOOL_RESULT_TOKEN_CAP_RATIO),
  );
  const contentTokens = countTokens(content);
  if (contentTokens > tokenCap) {
    const keepChars = Math.max(
      1,
      Math.floor((content.length * tokenCap) / contentTokens),
    );
    content = `${content.slice(0, keepChars)}...[truncated: 元 ${contentTokens} tokens]`;
    // 会話に積むのは切った文なので、予算にもその分だけを数える。失敗した道具は数え方を変えない。
    if (!error) tokensUsed = Math.min(tokensUsed, countTokens(content));
  }
  return {
    kind: "tool_result",
    toolUseId: toolCallId,
    content,
    isError: !!error,
    summary,
    tokensUsed,
    ...(!error && result.sourceBasis?.length
      ? { basis: result.sourceBasis as ToolResultCut["basis"] }
      : {}),
    ...(!error && exposure !== undefined ? { exposure } : {}),
  };
}

export function rebuildAgentToolCallRecords(
  turns: readonly AgentLoopCheckpointTurn[],
): ToolCallRecord[] {
  return turns.flatMap(({ toolUses, results }) => {
    const savedResults = new Map(results.map((item) => [item.toolUseId, item]));
    return toolUses.flatMap(({ id, name, input }) => {
      const saved = savedResults.get(id);
      return saved
        ? [
            {
              name,
              params: chatToolRecordParams(name, input),
              resultSummary: saved.summary,
              tokensUsed: saved.tokensUsed,
            },
          ]
        : [];
    });
  });
}

export function rebuildAgentLoopResume({
  turns,
  counters,
  phase,
  savedLimits,
  currentLimits,
  toolCallRecords = rebuildAgentToolCallRecords(turns),
  ...limitMessages
}: LimitMessages & {
  turns: readonly AgentLoopCheckpointTurn[];
  counters: AgentLoopCounters;
  phase: "awaiting_response" | "batch" | "question";
  savedLimits: LoopLimits;
  currentLimits: LoopLimits;
  toolCallRecords?: readonly ToolCallRecord[];
}): LoopLimits & { messages: AgentMessagePayload[]; resume: AgentLoopResume } {
  const limits = {
    tokenBudget: Math.min(savedLimits.tokenBudget, currentLimits.tokenBudget),
    maxToolCalls: Math.min(
      savedLimits.maxToolCalls,
      currentLimits.maxToolCalls,
    ),
    maxUserQuestions: Math.min(
      savedLimits.maxUserQuestions,
      currentLimits.maxUserQuestions,
    ),
  };
  const messages: AgentMessagePayload[] = [];
  let { totalCalls, userQuestionCalls, totalTokens } = counters;
  let batch: AgentLoopResume["batch"];
  const figureShown = hasRecordedFigure(toolCallRecords);
  const pageShown = hasRecordedPage(toolCallRecords);
  const pageAttempts = toolCallRecords.filter(
    (r) => r.name === SHOW_PAGE,
  ).length;
  for (const [
    index,
    { text, thinkingBlocks, toolUses, results },
  ] of turns.entries()) {
    const savedResults = new Map(results.map((item) => [item.toolUseId, item]));
    const pending = phase !== "awaiting_response" && index === turns.length - 1;
    const done = pending ? new Map<string, SavedResult>() : undefined;
    if (done) {
      batch = {
        response: {
          stopReason: "tool_use",
          blocks: [
            { type: "text", content: text },
            ...thinkingBlocks.map(({ thinking, signature }) => ({
              type: "thinking" as const,
              content: thinking,
              signature,
            })),
            ...toolUses.map((toolUse) => ({
              type: "tool_use" as const,
              ...toolUse,
            })),
          ],
        },
        done,
      };
    } else {
      messages.push(agentLoopAssistantMessage(text, toolUses, thinkingBlocks));
    }
    for (const { id, name } of toolUses) {
      const saved = savedResults.get(id);
      if (!saved) continue;
      let result = { content: saved.content, isError: saved.isError };
      if (
        name === SHOW_FIGURE &&
        !figureShown &&
        saved.summary === FIGURE_SHOWN
      ) {
        result = {
          content: "Error: No diagram shown. Retry once.",
          isError: true,
        };
      }
      if (name === SHOW_PAGE) {
        if (pageShown && !saved.isError && saved.summary === PAGE_SHOWN) {
          const fixed = JSON.stringify({
            shown: true,
            fixes: [PAGE_SUMMARY_FIX],
          });
          result.content =
            saved.content === fixed
              ? fixed
              : JSON.stringify({ shown: true, fixes: [] });
        } else {
          const reason = restoredPageError(
            saved.summary,
            pageShown,
            pageAttempts,
          );
          result = { content: `Error: ${reason}`, isError: true };
        }
      }
      if (done) {
        // 保存された計数は前のバッチまで。今回完了した分だけを加える。
        if (name === ASK_USER_TOOL) userQuestionCalls++;
        else totalCalls++;
        totalTokens += saved.tokensUsed;
        done.set(id, result);
      } else {
        messages.push(agentLoopToolResultMessage(id, result));
      }
    }
  }

  const tightenedLimit =
    phase === "awaiting_response" && !counters.limitMessageInserted
      ? getAgentLoopLimitReason(counters, limits)
      : null;
  const limitReason = tightenedLimit ?? counters.limitReason;
  const limitMessageInserted =
    counters.limitMessageInserted || tightenedLimit !== null;
  if (limitMessageInserted) {
    messages.push(agentLoopLimitMessage(limitReason, limitMessages));
  }
  return {
    messages,
    ...limits,
    resume: {
      totalCalls,
      userQuestionCalls,
      totalTokens,
      limitMessageInserted,
      limitReason,
      cost: counters.cost,
      tokensIn: counters.tokensIn,
      tokensOut: counters.tokensOut,
      toolCallRecords,
      citations: [],
      ...(batch ? { batch } : {}),
    },
  };
}
