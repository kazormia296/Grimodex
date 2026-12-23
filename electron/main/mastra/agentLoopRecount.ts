import {
  type AgentLoopRuleLimits,
  type AgentLoopRuleState,
  createAgentLoopRuleState,
  insertLimitMessage,
  recordToolUsesForResponse,
} from "./agentLoopRules.js";
import type { SavedMastraStep } from "./durableMemoryHistory.js";

function invalidHistory(): Error {
  return new Error("MASTRA_MEMORY_REENTRY_HISTORY_INVALID");
}

/** 保存済みの段だけを数える。知らせ付きの送信には保存された応答がない場合もある。 */
export function recountAgentLoopState(input: {
  readonly steps: readonly SavedMastraStep[];
  readonly limits: AgentLoopRuleLimits;
  readonly tokensUsed: number;
  readonly limitNoticeSend: number | null;
}): AgentLoopRuleState {
  const { steps, limits, tokensUsed, limitNoticeSend } = input;
  // 保存値にキーがない場合だけ、従来どおり undefined を引き継ぐ。
  if (
    "tokensUsed" in input &&
    (!Number.isInteger(tokensUsed) || tokensUsed < 0)
  )
    throw invalidHistory();
  if (
    limitNoticeSend !== null &&
    (!Number.isInteger(limitNoticeSend) ||
      limitNoticeSend < 1 ||
      limitNoticeSend > steps.length + 1)
  )
    throw invalidHistory();

  let state = createAgentLoopRuleState(limits);
  for (const [index, { stepNumber, calls }] of steps.entries()) {
    if (stepNumber !== index + 1 || !calls.length) throw invalidHistory();
    const ids = new Set(calls.map((call) => call.toolCallId));
    if (ids.size !== calls.length) throw invalidHistory();

    if (limitNoticeSend !== null && stepNumber >= limitNoticeSend) continue;
    if (
      state.totalCalls >= state.maxToolCalls ||
      state.userQuestionCalls >= state.maxUserQuestions
    )
      throw invalidHistory();
    state = recordToolUsesForResponse(
      state,
      "tool_use",
      calls.map((call) => call.toolName),
    );
  }

  // 段ごとの消費量は不明。集計値は知らせの直前（なければ保存末尾）にだけ反映する。
  state = { ...state, tokensUsed };
  if (limitNoticeSend === null) return state;
  state = insertLimitMessage(state);
  if (!state.limitMessageInserted) throw invalidHistory();
  return state;
}
