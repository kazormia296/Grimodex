import {
  renderAgentConversationPayloads,
  renderAgentToolPayloads,
} from "../../shared/agentPayloadRenderer.js";
import { RESEARCH_SUBAGENT_TOOL_NAMES } from "../../shared/researchToolDefinitions.js";
import { AgentToolGuidanceError } from "../../shared/agentToolFailure.js";
import {
  cacheTokenCounts,
  shortenLargestReadResult,
} from "../../shared/agentWindowOverflow.js";
import { AI_REQUEST_STOPPED_BY_USER } from "../../shared/aiRequestStop.js";
import type { MastraResearchUsage } from "../../shared/mastraAgentTurnWire.js";
import type {
  MainAgentAuditHandle,
  MainAgentAuditSink,
} from "./agentAuditSink.js";
import type { AgentSendGuard } from "./agentLanguageModel.js";
import {
  type AgentLimitReason,
  createAgentLoopRuleState,
  DEFAULT_MAX_USER_QUESTIONS,
  deriveResearchSubagentMaxToolCalls,
  deriveResearchSubagentTokenBudget,
  getAgentLimitReason,
  insertLimitMessage,
  recordToolResultTokens,
  recordToolUsesForResponse,
  RESEARCH_SUBAGENT_MAX_CALLS,
  selectAgentControlMessage,
} from "./agentLoopRules.js";
import {
  assertSupportedAgentProvider,
  isAgentModelError,
  wireToAgentUsage,
} from "./agentModelPolicy.js";
import type {
  MastraAgentRuntime,
  MastraAgentToolBinding,
} from "./agentRuntime.js";
import type {
  AgentAuditSink,
  AgentRoute,
  AgentSend,
  AgentWireToolDefinition,
} from "./agentWire.js";

export { RESEARCH_SUBAGENT_TOOL_NAMES };
const declared: ReadonlySet<string> = new Set(RESEARCH_SUBAGENT_TOOL_NAMES);

interface ResearchSubagentInput {
  readonly runtime: MastraAgentRuntime;
  readonly route: AgentRoute;
  readonly countTokens: (text: string) => number;
  /** 親の上限。調べ役の分は呼出しごとに導出する。 */
  readonly tokenBudget: number;
  readonly maxToolCalls: number;
  readonly maxUserQuestions?: number;
  /** 窓のうち、出力の予約と余白を除いた入力の分。 */
  readonly inputWindowTokens: number;
  readonly toolDefinitions: readonly AgentWireToolDefinition[];
  readonly bindings: readonly MastraAgentToolBinding[];
  readonly instructions: string;
  readonly limitMessage: string;
  readonly researchInstruction: string;
  readonly callBox: { value: number };
  readonly parentExecutionId: string | null;
  readonly send: AgentSend;
  readonly assertSendAllowed: AgentSendGuard;
  readonly sink: MainAgentAuditSink;
  readonly userStop: AbortSignal;
  readonly signal: AbortSignal;
  readonly isTurnStopped: () => boolean;
  readonly abortInFlight: (executionId: string) => Promise<void>;
  readonly registerExecution: (
    begin: Promise<MainAgentAuditHandle>,
    sink: MainAgentAuditSink,
  ) => () => void;
  readonly onToolResponse?: (names: readonly string[]) => void;
  readonly onProgress: (event: {
    phase: "started" | "tool" | "finished";
    totalCalls: number;
    maxCalls: number;
    toolName?: string;
  }) => void;
}

function failureBody(error: unknown): unknown {
  const cause =
    isAgentModelError(error) && error.origin !== undefined
      ? error.origin
      : error;
  return cause instanceof Error ? cause.message : cause;
}

function add(total: number | null, value: number | null | undefined) {
  return value == null ? total : (total ?? 0) + value;
}

export async function runResearchSubagent(input: ResearchSubagentInput) {
  if (input.route.webSearch !== null)
    throw new Error("Research requires webSearch: null");
  if (input.callBox.value >= RESEARCH_SUBAGENT_MAX_CALLS) {
    throw new AgentToolGuidanceError(
      `Research sub-agent limit reached (${RESEARCH_SUBAGENT_MAX_CALLS} per turn). Summarize with the information you already have.`,
    );
  }
  input.callBox.value++;
  const { signal, userStop, sink, countTokens, limitMessage } = input;
  const route = { ...input.route, webSearch: null };
  const stopped = () =>
    signal.aborted || userStop.aborted || input.isTurnStopped();
  const beforeSend = new Error("Research stopped before send");
  const limitReached = new Error("Research limit response received");
  const tokenBudget = deriveResearchSubagentTokenBudget(input.tokenBudget);
  const maxToolCalls = deriveResearchSubagentMaxToolCalls(input.maxToolCalls);
  const maxUserQuestions = input.maxUserQuestions || DEFAULT_MAX_USER_QUESTIONS;
  let state = createAgentLoopRuleState({
    tokenBudget,
    maxToolCalls,
    maxUserQuestions,
  });
  let lastText = "";
  const executionIds: string[] = [];
  let parentExecutionId = input.parentExecutionId;
  let estimate = 0;
  let countResponse = false;
  let usage: Omit<MastraResearchUsage, "totalTokens"> = {
    tokensIn: null,
    tokensOut: null,
    cost: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    estimatedInputTokens: 0,
    normalizedActualInputTokens: 0,
    deltaInputTokens: 0,
    requestCount: 0,
  };

  // 送信は直列。dispatched が取消しを書いて投げると、同じ実行に fail も届く。
  let terminalWritten = false;
  let unregister: () => void;
  async function terminal(write: () => Promise<void>) {
    if (signal.aborted || terminalWritten) return;
    await write();
    terminalWritten = true;
    if (!signal.aborted) unregister();
  }
  async function cancelBeforeSend(
    handle: MainAgentAuditHandle,
  ): Promise<never> {
    await terminal(() => sink.cancel(handle, { reason: "stopped" }));
    throw beforeSend;
  }
  const audit: AgentAuditSink<MainAgentAuditHandle> = {
    async begin(request) {
      if (stopped()) throw beforeSend;
      const begin = sink.begin(request, { parentExecutionId });
      unregister = input.registerExecution(begin, sink);
      try {
        const handle = await begin;
        terminalWritten = false;
        parentExecutionId = handle.executionId;
        executionIds.push(handle.executionId);
        return handle;
      } catch (error) {
        if (!signal.aborted) unregister();
        throw error;
      }
    },
    async dispatched(handle) {
      if (stopped()) return cancelBeforeSend(handle);
      await sink.dispatched(handle);
      if (stopped()) return cancelBeforeSend(handle);
    },
    complete(handle, completion) {
      if (countResponse) {
        countResponse = false;
        const sample = completion.usage;
        const actual = wireToAgentUsage(
          assertSupportedAgentProvider(route.provider, route),
          sample,
        ).inputTokens.total;
        const normalized =
          actual === undefined || usage.normalizedActualInputTokens === null
            ? null
            : usage.normalizedActualInputTokens + actual;
        const estimated = usage.estimatedInputTokens + estimate;
        usage = {
          tokensIn: add(usage.tokensIn, sample.inputTokens),
          tokensOut: add(usage.tokensOut, sample.outputTokens),
          cost: add(usage.cost, sample.cost),
          cacheReadTokens: add(usage.cacheReadTokens, sample.cacheReadTokens),
          cacheWriteTokens: add(
            usage.cacheWriteTokens,
            sample.cacheWriteTokens,
          ),
          estimatedInputTokens: estimated,
          normalizedActualInputTokens: normalized,
          deltaInputTokens: normalized === null ? null : normalized - estimated,
          requestCount: usage.requestCount + 1,
        };
      }
      return terminal(() => sink.complete(handle, completion));
    },
    fail(handle, error) {
      return terminal(() =>
        stopped() &&
        (error === beforeSend ||
          failureBody(error) === AI_REQUEST_STOPPED_BY_USER)
          ? sink.cancel(handle, { reason: "stopped" })
          : sink.fail(handle, error),
      );
    },
  };

  const send: AgentSend = async (args, context) => {
    if (stopped()) throw beforeSend;
    const abort = () => {
      // 停止要求ではなく、実際の送信の帰結で終端を決める。
      if (!signal.aborted)
        void input.abortInFlight(args.auditContext.executionId).catch(() => {
          console.warn(
            "research sub-agent: stopping the in-flight send failed",
          );
        });
    };
    userStop.addEventListener("abort", abort, { once: true });
    try {
      const response = await input.send(args, context);
      // 届いた応答は、停止の後に届いても数える（親の回と同じ数え方）。
      countResponse = true;
      return response;
    } finally {
      userStop.removeEventListener("abort", abort);
    }
  };

  const progress = (
    phase: "started" | "tool" | "finished",
    toolName?: string,
  ) =>
    input.onProgress({
      phase,
      totalCalls: state.totalCalls,
      maxCalls: maxToolCalls,
      ...(toolName && { toolName }),
    });
  let failure: string | undefined;
  try {
    progress("started");
    await input.runtime.runTurn({
      instructions: input.instructions,
      messages: [{ role: "user", content: input.researchInstruction }],
      route,
      systemCacheSegments: null,
      systemVolatileTail: null,
      signal,
      send,
      audit,
      countTokens,
      tokenBudget,
      maxToolCalls,
      maxUserQuestions,
      toolNames: RESEARCH_SUBAGENT_TOOL_NAMES,
      toolDefinitions: input.toolDefinitions,
      bindings: input.bindings,
      isTurnStopped: stopped,
      isToolDeclared: (name) =>
        !state.limitMessageInserted && declared.has(name),
      async assertSendAllowed(context) {
        if (stopped()) throw beforeSend;
        await input.assertSendAllowed(context);
        if (stopped()) throw beforeSend;
      },
      prepareSend(request) {
        let messages = request.messages;
        const payloadRoute = {
          provider: assertSupportedAgentProvider(request.provider, request),
          apiVariant: request.apiVariant,
          toolProtocol: request.resolvedToolProtocol ?? "native",
        };
        const countOnce = cacheTokenCounts(countTokens);
        const tools = () => (state.limitMessageInserted ? [] : request.tools);
        /** 窓を超えた量。 */
        const count = () => {
          estimate = [
            input.instructions,
            ...renderAgentConversationPayloads(payloadRoute, messages),
            ...renderAgentToolPayloads(payloadRoute, tools()),
          ].reduce((sum, payload) => sum + countOnce(payload), 0);
          return estimate - input.inputWindowTokens;
        };
        const closeTools = (reason: AgentLimitReason) => {
          state = insertLimitMessage(state, reason);
          const content = selectAgentControlMessage(reason, {
            uiLanguage: "",
            callLimitMessage: limitMessage,
            tokenBudgetMessage: limitMessage,
          });
          messages = [...messages, { role: "user", content }];
        };
        const reason = getAgentLimitReason(state);
        if (reason && !state.limitMessageInserted) closeTools(reason);
        let overflow = count();
        if (
          overflow > 0 &&
          !state.limitMessageInserted &&
          messages.some(({ role }) => role === "tool_result")
        ) {
          closeTools("limit_tokens");
          overflow = count();
        }
        // 道具の定義を外しても窓を超える時は、集めた結果を入る分まで短くする。
        while (overflow > 0) {
          const shortened = shortenLargestReadResult(
            messages,
            overflow,
            countOnce,
          );
          if (!shortened) break;
          messages = shortened;
          overflow = count();
        }
        return { ...request, tools: tools(), messages };
      },
      observeResponse(response) {
        lastText = response.blocks
          .filter((block) => block.type === "text")
          .map((block) => block.content)
          .join("\n");
        // 監査は完了済み。SDK に道具の実行を渡す前に最終応答で閉じる。
        if (response.stopReason === "tool_use") {
          if (state.limitMessageInserted) throw limitReached;
          input.onToolResponse?.(
            response.blocks.flatMap((block) =>
              block.type === "tool_use" ? [block.name] : [],
            ),
          );
        }
      },
      onToolStart({ toolName }) {
        state = recordToolUsesForResponse(state, "tool_use", [toolName]);
        progress("tool", toolName);
        if (stopped()) throw beforeSend;
      },
      onToolResult({ tokens }) {
        if (!Number.isSafeInteger(tokens) || tokens < 0)
          throw new Error("MASTRA_AGENT_TOOL_RESULT_TOKENS_INVALID");
        state = recordToolResultTokens(state, tokens);
      },
    });
  } catch (error) {
    if (error !== limitReached) failure = String(failureBody(error));
  } finally {
    progress("finished");
  }
  const toolCalls = state.totalCalls;
  const result = {
    toolCalls,
    executionIds,
    usage: { ...usage, totalTokens: state.tokensUsed },
  };
  if (stopped()) return { ...result, status: "stopped" as const };
  if (failure !== undefined)
    return { ...result, status: "failed" as const, error: failure };
  return {
    ...result,
    status: "completed" as const,
    findings: lastText.trim() || "(no findings)",
    summary: `Research sub-agent completed (${toolCalls} read calls)`,
  };
}
