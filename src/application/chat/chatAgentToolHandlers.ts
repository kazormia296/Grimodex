import {
  createSendVisibilityGuard,
  type SendVisibilityGuard,
} from "@/features/ai-context/sendVisibilityGuard";

/** 回の中の送信と研究の子が、同じ版の控えを共有するために使う。 */
export { createSendVisibilityGuard };
import i18next from "i18next";
import { runAgentLoop } from "@/features/chat/agent/runAgentLoopLazy";
import {
  PROTECTED_TOOLS,
  writeGrantFailure,
} from "@/features/chat/agent/toolWriteAuthorization";
import { AGENT_TOOL_MANIFEST } from "../../features/chat/agent/toolManifest";
import {
  getResearchSubagentTools,
  RESEARCH_SUBAGENT_TOOL,
} from "@/features/chat/agent/toolDefinitions";
import type {
  AgentMessagePayload,
  AgentToolAuthorization,
  ToolResult,
} from "@/features/chat/agent/agentTypes";
import type { MastraResearchUsage } from "@/../electron/shared/mastraAgentTurnWire";
import type { ThinkingParams } from "@/features/chat/agent/modelLimits";
import { countTokens } from "@/features/chat/contextBuilder";
import {
  accumulateInputTokenDrift,
  buildInputTokenDriftMetadata,
  createInputTokenDriftTotals,
  type InputTokenEstimatorFamily,
  type InputTokenRouteSnapshot,
} from "@/features/ai-usage/inputTokenDrift";
import type { ResolvedChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import type { resolveModelForPath } from "@/features/chat/modelRouting";
import type { QuestionCut } from "./agentRunCheckpointSend";
import { AGENT_APPROVAL_ENABLED } from "./agentApprovalAvailability";
import type {
  ApprovalGateOutcome,
  ApprovalGateTurn,
} from "./agentApprovalGate";
import { AGENT_RUN_NOTIFY_ENABLED } from "./agentRunNotifyAvailability";
import { stopTurnForAuthorityChange } from "./chatSessionAuthority";
import { createResearchExposureUnion } from "./researchExposure";
import type { ChatStoreSet } from "./chatStoreActionPorts";
import type { ChatUserQuestionRuntime } from "./chatUserQuestionRuntime";
import {
  invalidAskUserResult,
  normalizeAskUserSpec,
} from "@/features/chat/agent/askUser";
import { finalizeChatTurnPayload } from "./chatTurnPayload";
import type {
  ChatIrCapability,
  ChatIrUsedIds,
  ChatTurnToolScope,
} from "@/features/chat/agent/chatTurnToolScope";
import { CHAT_AGENT_IR_ENABLED } from "@/features/chat/agent/chatAgentIrAvailability";
import {
  MAX_UI_OPERATIONS_PER_TURN,
  UI_OPERATION_TOOL_NAMES,
} from "@/features/chat/agent/uiOperationTools";

const SAFE_MASTRA_ONLY_EFFECTS = new Set(["read", "ui"]);
const TOOL_EFFECT_BY_NAME = new Map(
  AGENT_TOOL_MANIFEST.map(({ name, effect }) => [name, effect]),
);

export function createResearchUsageRecorder(
  record: RecordAiUsage,
  input: {
    model: string;
    provider: string;
    projectId: string;
    messageId: string;
    route: InputTokenRouteSnapshot | null;
    estimatorFamily: InputTokenEstimatorFamily;
    language: string;
  },
): (usage: MastraResearchUsage) => void {
  return (usage) => {
    if (usage.requestCount === 0) return;
    void record({
      surface: "agent",
      model: input.model || undefined,
      provider: input.provider,
      projectId: input.projectId,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      costUsd: usage.cost ?? null,
      traceId: input.messageId,
      refId: input.messageId,
      metadata: input.route
        ? buildInputTokenDriftMetadata({
            scope: "agent-research",
            projectId: input.projectId,
            route: input.route,
            estimatorFamily: input.estimatorFamily,
            language: input.language,
            contextPlanDigest: null,
            totals: {
              estimatedInputTokens: usage.estimatedInputTokens,
              normalizedActualInputTokens: usage.normalizedActualInputTokens,
              safetyMarginTokens: null,
              cacheReadTokens: usage.cacheReadTokens,
              cacheWriteTokens: usage.cacheWriteTokens,
              requestCount: usage.requestCount,
            },
          })
        : null,
    });
  };
}

export function hasUnsafeFallback(
  tools: readonly { readonly name: string }[],
  provider: string | null | undefined,
): boolean {
  return (
    provider === "cli" ||
    !tools.every((tool) =>
      SAFE_MASTRA_ONLY_EFFECTS.has(TOOL_EFFECT_BY_NAME.get(tool.name) ?? ""),
    )
  );
}

type SendAgentMessage =
  typeof import("@/features/chat/chatApi").sendAgentMessage;
type ExecuteTool =
  typeof import("@/features/chat/agent/toolExecutors").executeTool;
type ExecuteReadOnlyTool =
  typeof import("@/features/chat/agent/toolExecutors").executeReadOnlyTool;
type RecordAiUsage =
  typeof import("@/features/ai-usage/recordAiUsage").recordAiUsage;

type ResearchTransportOverride = {
  model?: string | null;
  provider?: string | null;
  endpointId?: string | null;
};

export function resolveResearchTransportOverride(
  turnRoute: ResolvedChatTurnRoute | null,
  xprov: ResearchTransportOverride | null,
  agentRole: ResearchTransportOverride | undefined,
  provider: Parameters<typeof resolveModelForPath>[2],
  resolveModel: typeof resolveModelForPath,
): ResearchTransportOverride {
  return {
    model:
      turnRoute?.model ??
      (xprov
        ? xprov.model
        : (agentRole?.model ??
          resolveModel("agent_research_subagent", undefined, provider))),
    provider: turnRoute
      ? turnRoute.providerOverride
      : (xprov?.provider ?? agentRole?.provider ?? null),
    endpointId: turnRoute
      ? turnRoute.endpointId
      : (xprov?.endpointId ?? agentRole?.endpointId ?? null),
  };
}

type DispatchResearchSubagent = (
  name: string,
  toolCallId: string,
  params: Record<string, unknown>,
) => Promise<ToolResult> | null;

interface ResearchTools {
  sceneOrigin: {
    activeSceneId: string | null;
    effectiveSceneId: string | null;
  };
  executeReadOnlyTool: ExecuteReadOnlyTool;
}

interface ChatResearchSubagentOptions {
  set: ChatStoreSet;
  sendAgentMessage: SendAgentMessage;
  research: ResearchTools;
  recordAiUsage: RecordAiUsage;
  assertTurnAuthority: () => void;
  isCurrentTurn: () => boolean;
  shouldAbortTurn: () => boolean;
  signal: AbortSignal;
  getParentAuditExecutionId: () => string | null;
  resolveTransportOverride: () => ResearchTransportOverride;
  turnRoute: ResolvedChatTurnRoute | null;
  turnProjectId: string;
  operationId: string;
  assistantMessageId: string;
  projectLanguage: string;
  model: string;
  provider: string;
  usageRoute: InputTokenRouteSnapshot | null;
  tokenEstimatorFamily: InputTokenEstimatorFamily;
  apiVariant: string | null | undefined;
  thinkingParams: ThinkingParams;
  tokenBudget: number;
  parentMaxToolCalls: number;
  initialCallCount?: number;
  systemPrompt: string;
  limitMessage: string;
  /** 親の回と共有する見せ方の控え。子の起動時に新しく作らない。 */
  visibilityGuard?: SendVisibilityGuard;
}

/** Create the depth-one, read-only child handler owned by one captured chat turn. */
export function createChatResearchSubagentHandler({
  set,
  sendAgentMessage,
  research: {
    executeReadOnlyTool,
    sceneOrigin: { activeSceneId, effectiveSceneId },
  },
  recordAiUsage,
  assertTurnAuthority,
  isCurrentTurn,
  shouldAbortTurn,
  signal,
  getParentAuditExecutionId,
  resolveTransportOverride,
  turnRoute,
  turnProjectId,
  operationId,
  assistantMessageId,
  projectLanguage,
  model,
  provider,
  usageRoute,
  tokenEstimatorFamily,
  apiVariant,
  thinkingParams,
  tokenBudget,
  parentMaxToolCalls,
  initialCallCount = 0,
  systemPrompt,
  limitMessage,
  visibilityGuard,
}: ChatResearchSubagentOptions) {
  let callCount = initialCallCount;
  const maxCalls = 4;

  /** run_research の読みの失敗の返答。停止の合図が立っている時の停止の例外だけ、記録を出さない。 */
  const researchFailure = async (
    toolCallId: string,
    error: unknown,
  ): Promise<ToolResult> => {
    const failureLog =
      await import("@/features/chat/agent/agentToolFailureLog").catch(
        () => null,
      );
    const reply = failureLog
      ? failureLog.readFailureReply(RESEARCH_SUBAGENT_TOOL, error, {
          stopping: signal.aborted || shouldAbortTurn(),
        })
      : {
          error:
            "read_failed: The read did not complete. Retry at most once; if it fails again, tell the user.",
          summary: `Error: ${i18next.t("common.error")}`,
        };
    return {
      toolCallId,
      name: RESEARCH_SUBAGENT_TOOL,
      content: null,
      tokensUsed: 0,
      ...reply,
    };
  };

  const run = async (
    toolCallId: string,
    params: Record<string, unknown>,
  ): Promise<ToolResult> => {
    let task: string;
    try {
      task = String(params?.["task"] ?? "").trim();
    } catch (error) {
      // 文字列にできない task も、読みの失敗と同じ固定文で返し、親の turn を続ける。
      return researchFailure(toolCallId, error);
    }
    if (!task) {
      const msg = "run_research requires a non-empty 'task'.";
      return {
        toolCallId,
        name: RESEARCH_SUBAGENT_TOOL,
        content: null,
        summary: msg,
        tokensUsed: 0,
        error: msg,
      };
    }
    if (callCount >= maxCalls) {
      const msg = `Research sub-agent limit reached (${maxCalls} per turn). Summarize with the information you already have.`;
      return {
        toolCallId,
        name: RESEARCH_SUBAGENT_TOOL,
        content: null,
        summary: msg,
        tokensUsed: 0,
        error: msg,
      };
    }
    callCount++;
    const childTokenBudget = Math.max(2_000, Math.floor(tokenBudget * 0.5));
    const resultTokenCap = Math.max(
      1,
      Math.floor(childTokenBudget * AGENT_LOOP_TOOL_RESULT_TOKEN_CAP_RATIO),
    );
    const childMaxCalls = Math.max(3, Math.floor(parentMaxToolCalls / 2));
    const childMessages: AgentMessagePayload[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: task },
    ];
    const union = AGENT_RUN_NOTIFY_ENABLED
      ? createResearchExposureUnion(activeSceneId, effectiveSceneId)
      : undefined;
    let researchInputTokenDrift = createInputTokenDriftTotals();
    let researchAuditExecutionId = getParentAuditExecutionId();
    // 研究の子の回の中の送信も、親の回と同じ版の控えで比べる（親の控えが無ければ子で作る）。
    const researchVisibilityGuard =
      visibilityGuard ?? createSendVisibilityGuard();
    let childResult: Awaited<ReturnType<typeof runAgentLoop>>;
    try {
      const tools = getResearchSubagentTools();
      childResult = await runAgentLoop({
        messages: childMessages,
        tools,
        tokenBudget: childTokenBudget,
        maxToolCalls: childMaxCalls,
        shouldAbort: shouldAbortTurn,
        callLimitMessage: limitMessage,
        tokenBudgetMessage: limitMessage,
        sendToLLM: async (msgs, tools) => {
          assertTurnAuthority();
          const finalized = turnRoute
            ? finalizeChatTurnPayload({
                route: turnRoute,
                fallbackSystemPrompt: msgs
                  .filter((message) => message.role === "system")
                  .map((message) => message.content)
                  .join("\n"),
                messages: msgs,
                tools,
              })
            : null;
          const executionId = crypto.randomUUID();
          const overrides = resolveTransportOverride();
          const response = await sendAgentMessage(
            msgs,
            tools,
            {
              projectId: turnProjectId,
              pathId: "agent_research_subagent",
              operationId,
              executionId,
              parentExecutionId: researchAuditExecutionId,
              visibilityGuard: researchVisibilityGuard,
            },
            thinkingParams,
            finalized?.transport.systemCacheSegments,
            apiVariant,
            null,
            finalized?.transport.systemVolatileTail,
            overrides.model,
            overrides.provider,
            overrides.endpointId,
            turnRoute?.outputBudget.requestMaxOutputTokens ?? null,
            turnRoute?.provider ?? null,
            turnRoute?.resolvedEndpointId ?? null,
            turnRoute?.toolProtocol ?? null,
            turnRoute?.resolvedOllamaEndpoint ?? null,
            signal,
          );
          researchAuditExecutionId = executionId;
          researchInputTokenDrift = accumulateInputTokenDrift(
            researchInputTokenDrift,
            provider,
            {
              estimatedInputTokens: finalized?.usage.inputTokens ?? null,
              safetyMarginTokens: finalized?.usage.safetyMarginTokens ?? null,
              inputTokens: response.inputTokens,
              cacheReadTokens: response.cacheReadTokens,
              cacheWriteTokens: response.cacheWriteTokens,
            },
          );
          return response;
        },
        executeTool: async (name, toolCallId, params) => {
          assertTurnAuthority();
          if (!union)
            return executeReadOnlyTool(name, toolCallId, params, {
              resultTokenCap,
            });
          const result = await executeReadOnlyTool(name, toolCallId, params, {
            resultTokenCap,
            // get_scene は版を求めると本文の書込み待ち後に題名も読み直す。
            ...(union.needsExposure(name) && { includeSourceBasis: true }),
          });
          union.add(name, result);
          return result;
        },
        onProgress: (progress) => {
          if (isCurrentTurn()) set({ subAgentProgress: progress });
        },
        onTextChunk: () => {},
      });
      // 宣言外の道具はループが executeTool の手前で拒否するため、露出欄がない。
      if (union) {
        for (const { name } of childResult.toolCallRecords) {
          if (!tools.some((tool) => tool.name === name)) union.add(name, {});
        }
      }
    } catch (error) {
      return researchFailure(toolCallId, error);
    } finally {
      if (isCurrentTurn()) set({ subAgentProgress: null });
    }

    void recordAiUsage({
      surface: "agent",
      model,
      provider,
      projectId: turnProjectId,
      tokensIn: childResult.tokensIn,
      tokensOut: childResult.tokensOut,
      cacheReadTokens: researchInputTokenDrift.cacheReadTokens,
      cacheWriteTokens: researchInputTokenDrift.cacheWriteTokens,
      costUsd: childResult.cost,
      traceId: assistantMessageId,
      refId: assistantMessageId,
      metadata: usageRoute
        ? buildInputTokenDriftMetadata({
            scope: "agent-research",
            projectId: turnProjectId,
            route: usageRoute,
            estimatorFamily: tokenEstimatorFamily,
            language: projectLanguage,
            contextPlanDigest: null,
            totals: researchInputTokenDrift,
          })
        : null,
    });

    const findings = childResult.finalText.trim() || "(no findings)";
    const content = {
      findings,
      toolCalls: childResult.toolCallRecords.length,
    };
    return {
      toolCallId,
      name: RESEARCH_SUBAGENT_TOOL,
      content,
      summary: `Research sub-agent completed (${childResult.toolCallRecords.length} read calls)`,
      tokensUsed: countTokens(JSON.stringify(content)),
      ...union?.finish(),
    };
  };
  const dispatch = (
    name: string,
    toolCallId: string,
    params: Record<string, unknown>,
  ) => (name === RESEARCH_SUBAGENT_TOOL ? run(toolCallId, params) : null);
  return Object.assign(dispatch, {
    callCount: () => callCount,
    researchInstructions: systemPrompt,
    researchLimit: limitMessage,
    recordResearchUsage: createResearchUsageRecorder(recordAiUsage, {
      model,
      provider,
      projectId: turnProjectId,
      messageId: assistantMessageId,
      route: usageRoute,
      estimatorFamily: tokenEstimatorFamily,
      language: projectLanguage,
    }),
  });
}

export function createAskUserToolHandler(input: {
  set: ChatStoreSet;
  runtime: ChatUserQuestionRuntime;
  projectId: string;
  sceneId: string | null;
  getSessionId: () => string | null;
  dismissNote: string;
  checkpoint?: (cut: QuestionCut) => void;
}) {
  return (
    name: string,
    toolCallId: string,
    params: Record<string, unknown>,
  ): ToolResult | Promise<ToolResult> | null => {
    if (name !== "ask_user") return null;
    const spec = normalizeAskUserSpec(params);
    if (!spec) {
      return invalidAskUserResult(
        toolCallId,
        "ask_user requires a non-empty questions[] array.",
      );
    }
    input.checkpoint?.({ kind: "question", toolUseId: toolCallId, spec });
    return new Promise<ToolResult>((resolve) => {
      input.runtime.register(
        {
          projectId: input.projectId,
          sceneId: input.sceneId,
          sessionId: input.getSessionId(),
          toolCallId,
          spec,
          dismissNote: input.dismissNote,
        },
        resolve,
        input.set,
      );
    });
  };
}

export function alreadyInjectedCodexEntryResult(
  name: string,
  toolCallId: string,
  params: Record<string, unknown>,
  fullyInjectedIds: ReadonlySet<string>,
): ToolResult | null {
  if (name !== "get_codex_entry") return null;
  let id: string;
  try {
    id = String(params?.["id"] ?? "");
  } catch {
    // 文字列にできない id は注入済みかどうかを判定できない。道具の本体へ回し、そこで固定文の返答にする。
    return null;
  }
  if (!id || !fullyInjectedIds.has(id)) return null;
  const note =
    "This entry is already fully injected in the system prompt — refer to the 登場キャラクター・設定情報 section above (id, aliases, summary, custom details, full body are all there). Do not call get_codex_entry on this id again.";
  const content = { id, note };
  return {
    toolCallId,
    name,
    content,
    summary: "Already injected (short-circuited)",
    tokensUsed: countTokens(JSON.stringify(content)),
    ...(AGENT_RUN_NOTIFY_ENABLED ? { exposure: [] } : {}),
  };
}

/**
 * 1 回の agent の応答で UI 操作ツール（run_app_command／apply_layout_preset）を呼べる回数の上限。
 * 一般の tool 呼び出し上限は 1 バッチの中の呼び出しを数えず全ツール合計なので、操作の連打を別に絞る。
 * 呼び出しの試行を数える（失敗した呼び出しも 1 回）。上限を超えた呼び出しは実行せず error を返す。
 * ターンごとに作る（closure のカウンタ）。「続行」で始まる新しいターンは新しい枠になる。
 */
export function createUiOperationLimitHandler(
  maxOperations: number = MAX_UI_OPERATIONS_PER_TURN,
  initialAttempts = 0,
) {
  let attempts = initialAttempts;
  const limit = (name: string, toolCallId: string): ToolResult | null => {
    if (!UI_OPERATION_TOOL_NAMES.includes(name)) return null;
    attempts += 1;
    if (attempts <= maxOperations) return null;
    const msg = `UI operation limit reached (${maxOperations} per response). Do not operate the UI further; tell the user what you did and that they can undo it from the tool result.`;
    return {
      toolCallId,
      name,
      content: { error: msg },
      summary: msg,
      tokensUsed: countTokens(JSON.stringify({ error: msg })),
      error: msg,
    };
  };
  return Object.assign(limit, { attempts: () => attempts });
}

/**
 * 送信ターンの executeTool を包み、UI 操作ツールの上限を実行の前にかける。呼ぶたびに新しい
 * カウンタを作るので、ターンの中（runAgentLoop に渡す所）で呼ぶ。
 */
export function withUiOperationLimit<
  Execute extends (
    name: string,
    toolCallId: string,
    ...rest: never[]
  ) => Promise<ToolResult>,
>(execute: Execute, initialAttempts?: number) {
  const limit = createUiOperationLimitHandler(undefined, initialAttempts);
  const guarded = (name: string, toolCallId: string, ...rest: never[]) => {
    const limited = limit(name, toolCallId);
    return limited
      ? Promise.resolve(limited)
      : execute(name, toolCallId, ...rest);
  };
  return Object.assign(guarded as Execute, { attempts: limit.attempts });
}

/**
 * `runAgentLoop` が 1 件の tool_result に許す割合（`agentLoop.ts` の
 * `TOOL_RESULT_TOKEN_CAP_RATIO`）の写し。export されないので写し、実際の
 * `runAgentLoop` を小さい budget で回す試験（B-T7）で一致を固定する。
 */
const AGENT_LOOP_TOOL_RESULT_TOKEN_CAP_RATIO = 0.25;

/**
 * 承認の関門は、旗が開いていて承認の対象の書き換えが来た時にだけ読み込む。読み込めなければ
 * 許可なしで通し、今の「許可が無い」案内で断る（書き換えは行わない）。
 */
async function runApprovalGateLazily(
  input: Parameters<typeof import("./agentApprovalGate").runApprovalGate>[0],
): Promise<ApprovalGateOutcome> {
  let gate: typeof import("./agentApprovalGate");
  try {
    gate = await import("./agentApprovalGate");
  } catch {
    return { kind: "pass" };
  }
  return gate.runApprovalGate(input);
}

/**
 * ターンの `executeTool`。authority を最初に確かめ、ask_user・run_research・既に
 * system prompt へ全文を入れた Codex entry の 3 つをここで横取りし、残りを注入された
 * `executeTool` へ渡す。書き込みの権限がこの turn の assistant message に結び付いているか、行の予約前に確かめる。
 */
export function createGuardedExecuteTool(input: {
  executeTool: ExecuteTool;
  isSessionVisible?: () => boolean;
  assertTurnAuthority: () => void;
  handleAskUserTool: ReturnType<typeof createAskUserToolHandler>;
  runResearchSubagent: DispatchResearchSubagent;
  /**
   * 実行の直前の段（出典に使う書き込み tool の assistant 行を確保する。#940）。
   * 結果を返したら、その結果で tool を終える（実行しない）。
   */
  beforeExecute: (
    name: string,
    toolCallId: string,
    authorized: boolean,
  ) => Promise<ToolResult | null>;
  fullyInjectedIds: ReadonlySet<string>;
  chatMessageId: string;
  /** 承認の関門が使う turn の値。渡さなければ関門は動かない。 */
  approval?: Omit<ApprovalGateTurn, "assertTurnAuthority">;
}): ExecuteTool {
  const {
    executeTool,
    assertTurnAuthority,
    handleAskUserTool,
    runResearchSubagent,
    beforeExecute,
    fullyInjectedIds,
    chatMessageId,
    approval,
  } = input;
  return async (name, toolCallId, params, authorization) => {
    assertTurnAuthority();
    const askUserResult = handleAskUserTool(name, toolCallId, params);
    if (askUserResult) return askUserResult;
    const research = runResearchSubagent(name, toolCallId, params);
    if (research) return research;
    const injectedEntryResult = alreadyInjectedCodexEntryResult(
      name,
      toolCallId,
      params,
      fullyInjectedIds,
    );
    if (injectedEntryResult) return injectedEntryResult;
    // AI の書き換えは、作者が承認カードで承認した後にだけ許可を得て実行する（A2）。
    // 旗が閉じている間と、応答に許可が付いている呼び出しは、何もせず今の経路を通る。
    let grant: AgentToolAuthorization | undefined = authorization;
    if (
      AGENT_APPROVAL_ENABLED &&
      approval &&
      !authorization &&
      PROTECTED_TOOLS.has(name)
    ) {
      const outcome = await runApprovalGateLazily({
        name,
        toolCallId,
        turn: { ...approval, assertTurnAuthority },
      });
      if (outcome.kind === "result") return outcome.result;
      if (outcome.kind === "granted") grant = outcome.authorization;
    }
    const denied = writeGrantFailure(
      name,
      toolCallId,
      params,
      grant,
      chatMessageId,
    );
    if (denied) return denied;
    const boundAuthorization = grant ? { ...grant, chatMessageId } : undefined;
    const failed = await beforeExecute(name, toolCallId, !!boundAuthorization);
    if (failed) return failed;
    if (UI_OPERATION_TOOL_NAMES.includes(name) && !input.isSessionVisible?.()) {
      const error = `Tool not available this turn: ${name}`;
      return {
        name,
        toolCallId,
        content: null,
        summary: error,
        tokensUsed: 0,
        error,
      };
    }
    return boundAuthorization
      ? executeTool(name, toolCallId, params, boundAuthorization)
      : executeTool(name, toolCallId, params);
  };
}

/** A tool call's record, as far as `attachUsedIds` writes it. */
interface UsedIdsRecord {
  readonly params: Record<string, unknown>;
  usedIds?: ChatIrUsedIds;
}

/**
 * ターンの開始時に 1 回作る、tool に渡す文脈（S1-B PR-B2）。
 *
 * `currentSceneId` は IR の gate と独立して turn の開始時に固定する。
 * IR が無効、または private Agent でない送信では scene と結果上限を束ねる。
 *
 * IR が有効なときはさらに scope と ir を渡す（IR は sub-agent に構造で渡さない）。
 * sub-agent は子ループの結果上限を渡す。
 * `scope.currentSceneId` は turn 開始時の値で、tool の中では store を読み直さない。
 * `usedIds` は tool call の `params` object を鍵にして持ち、`onToolComplete` の先頭で
 * `attachUsedIds(record)` が record へ写す。
 */
export function createChatTurnToolContext(input: {
  executeTool: ExecuteTool;
  executeReadOnlyTool: ExecuteReadOnlyTool;
  enabled: boolean;
  projectId: string;
  workspacePath: string | null;
  sceneOrigin: ResearchTools["sceneOrigin"];
  tokenBudget: number;
  initialIrCounts?: ChatIrCapability["counter"];
  shouldAbortTurn?: () => boolean;
  /**
   * 道具へ渡す確かめの形。`"stop-only"` のときは、道具の書込みを送る直前の確かめが
   * 停止の例外だけを投げ、停止の記録や toast には触れない（送信側だけが選ぶ）。
   */
  toolAssertCurrent?: "stop-only";
  assertTurnAuthority: () => void;
}): {
  executeTool: ExecuteTool;
  research: ResearchTools;
  attachUsedIds: (record: UsedIdsRecord) => void;
  irCounts: () => ChatIrCapability["counter"];
} {
  const currentSceneId = input.sceneOrigin.activeSceneId || null;
  const resultTokenCap = Math.max(
    1,
    Math.floor(input.tokenBudget * AGENT_LOOP_TOOL_RESULT_TOKEN_CAP_RATIO),
  );
  const counter = { chars: 0, calls: 0, ...input.initialIrCounts };
  const shouldAbortTurn = input.shouldAbortTurn;
  const turn = shouldAbortTurn
    ? {
        shouldAbort: shouldAbortTurn,
        assertCurrent:
          input.toolAssertCurrent === "stop-only"
            ? () => {
                if (shouldAbortTurn())
                  throw stopTurnForAuthorityChange({ aborted: true });
              }
            : input.assertTurnAuthority,
      }
    : {};
  if (!CHAT_AGENT_IR_ENABLED || !input.enabled) {
    return {
      executeTool: (name, toolCallId, params, authorization) =>
        input.executeTool(name, toolCallId, params, authorization, {
          ...turn,
          currentSceneId,
          resultTokenCap,
          ...(AGENT_RUN_NOTIFY_ENABLED ? { includeSourceBasis: true } : {}),
        }),
      research: {
        sceneOrigin: input.sceneOrigin,
        executeReadOnlyTool: (name, toolCallId, params, capContext) =>
          input.executeReadOnlyTool(name, toolCallId, params, {
            ...(capContext && { resultTokenCap: capContext.resultTokenCap }),
            ...(capContext?.includeSourceBasis && { includeSourceBasis: true }),
            currentSceneId,
          }),
      },
      attachUsedIds: () => {},
      irCounts: () => ({ ...counter }),
    };
  }
  const scope: ChatTurnToolScope = {
    projectId: input.projectId,
    currentSceneId,
  };
  const used = new WeakMap<object, ChatIrUsedIds>();
  const ir: ChatIrCapability = {
    workspacePath: input.workspacePath,
    tokenCap: resultTokenCap,
    counter,
    assertCurrent: input.assertTurnAuthority,
    noteUsedIds: (key, revisionIds, eventIds) => {
      used.set(key, {
        revisionIds: [...revisionIds],
        eventIds: [...eventIds],
        generation: null,
      });
    },
  };
  const { executeTool, executeReadOnlyTool } = input;
  return {
    irCounts: () => ({ ...ir.counter }),
    executeTool: (name, toolCallId, params, authorization) =>
      executeTool(name, toolCallId, params, authorization, {
        ...turn,
        currentSceneId,
        resultTokenCap,
        scope,
        ir,
        ...(AGENT_RUN_NOTIFY_ENABLED ? { includeSourceBasis: true } : {}),
      }),
    research: {
      sceneOrigin: input.sceneOrigin,
      executeReadOnlyTool: (name, toolCallId, params, capContext) =>
        executeReadOnlyTool(name, toolCallId, params, {
          ...(capContext && { resultTokenCap: capContext.resultTokenCap }),
          ...(capContext?.includeSourceBasis && { includeSourceBasis: true }),
          currentSceneId,
          scope,
        }),
    },
    attachUsedIds: (record) => {
      const note = used.get(record.params);
      if (note) record.usedIds = note;
    },
  };
}
