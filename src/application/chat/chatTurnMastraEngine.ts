import i18next from "i18next";
import { isAgentReadFailureMessage } from "@/../electron/shared/agentToolFailure";
import type { AgentLoopResult } from "@/features/chat/agent/agentLoop";
import {
  isTruncatedStopReason,
  type AgentMessagePayload,
  type AgentToolDefinition,
  type SettingProposal,
  type ToolCallRecord,
} from "@/features/chat/agent/agentTypes";
import {
  M4_READ_TOOL_NAMES,
  type M4ReadToolName,
} from "@/../electron/shared/agentReadToolDefinitions";
import {
  MASTRA_UI_TOOL_NAMES,
  isUiOperationTool,
  type MastraUiToolName,
} from "@/../electron/shared/mastraUiToolDefinitions";
import { chatToolAllowed } from "@/../electron/shared/chatFigureTool";
import { classifyStreamEnd } from "@/../electron/shared/chatStreamEnd";
import { mastraStartSystemWire } from "./mastraStartSystemWire";
import {
  isMastraAgentTurnProvider,
  MASTRA_AGENT_WRITE_TOOL_NAMES,
  type MastraAgentTurnProgressUsage,
  type MastraAgentTurnStartRequest,
  type MastraAgentTurnLoopResult,
  type MastraAgentWriteToolName,
} from "@/../electron/shared/mastraAgentTurnWire";
import { RESEARCH_SUBAGENT_TOOL } from "@/../electron/shared/researchToolDefinitions";
import {
  replaceChatSystem,
  type ChatSendSources,
  type ChatSystem,
} from "@/features/chat/chatSendContext";
import type { ChatMessage } from "@/features/chat/chatTypes";
import type { ResolvedChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import type { ChatStoreSet, SubscribeChatState } from "./chatStoreActionPorts";
import type { ChatTurnRuntime } from "./chatTurnRuntime";
import type { ChatUserQuestionRuntime } from "./chatUserQuestionRuntime";
import { parseMetadataRecord } from "./chatMessageMetadata";
import { MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN } from "./mastraAgentTurnProductGate";
import type { AssistantRowReservation } from "./chatAssistantRowReservation";

const MASTRA_MAIN_TOOL_NAMES = [
  ...M4_READ_TOOL_NAMES,
  ...MASTRA_UI_TOOL_NAMES,
  RESEARCH_SUBAGENT_TOOL,
  // 書換え一覧には、エディタで採用・却下する本文提案も含む。
  ...(MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN ? MASTRA_AGENT_WRITE_TOOL_NAMES : []),
] as const satisfies readonly (
  | M4ReadToolName
  | MastraUiToolName
  | MastraAgentWriteToolName
  | typeof RESEARCH_SUBAGENT_TOOL
)[];

export async function loadMastraTurnEngineDependencies() {
  const [
    mastraAgentTurn,
    mastraTurnResponder,
    aiAuditExecutionRegistry,
    pendingSceneWrites,
    mastraTurnAuthorityWatcher,
    mastraAgentAiPolicyDamaged,
    { checkSendExclusions },
    { AiVisibilityUnconfirmedError },
  ] = await Promise.all([
    import("@/lib/mastraAgentTurn"),
    import("./mastraAgentTurnResponder"),
    import("@/features/ai-audit/executionRegistry"),
    import("@/features/tree/pendingSceneWrites"),
    import("./mastraTurnAuthorityWatcher"),
    import("./mastraAgentAiPolicyDamaged"),
    import("@/features/ai-context/sendExclusion"),
    import("@/features/codex/context/codexExclusionCheck"),
  ]);
  return {
    ...mastraAgentTurn,
    ...mastraTurnResponder,
    ...aiAuditExecutionRegistry,
    ...pendingSceneWrites,
    ...mastraTurnAuthorityWatcher,
    ...mastraAgentAiPolicyDamaged,
    checkSendExclusions,
    AiVisibilityUnconfirmedError,
  };
}

export type MastraTurnEngineDependencies = Awaited<
  ReturnType<typeof loadMastraTurnEngineDependencies>
>;

export interface MastraTurnEngineRuntimeValues {
  debugLog: Pick<typeof import("@/lib/debugLog").debugLog, "warn">;
  errorDetail: typeof import("@/lib/debugLog").errorDetail;
  defaultMaxUserQuestions: number;
}

interface EligibilityInput {
  provider: string | null | undefined;
  apiVariant?: string | null;
  resolvedEndpointId?: string | null;
  endpointId?: string | null;
  agentOff?: boolean;
  chatSessionId: string | null;
  projectId: string | null;
  projectLoaded: boolean;
  tools: readonly string[];
  mainToolNames: readonly string[];
  gateClosedObserved: boolean;
  pendingStart: boolean;
  hasAttachments: boolean;
  toolProtocol: string | null | undefined;
  publicWebSearch: boolean;
}

export interface MastraTurnAdmissionInput {
  turnId: string;
  route?: ResolvedChatTurnRoute | null;
  provider: string | null | undefined;
  chatSessionId: string | null;
  projectId: string | null;
  projectLoaded: boolean;
  activeSceneId: string;
  tools: readonly Pick<AgentToolDefinition, "name">[];
  userMessage: ChatMessage;
  toolProtocol: string | null | undefined;
  publicWebSearch: boolean;
  cancelBeforeTransport: () => boolean;
}

export interface MastraTurnExecutionContext {
  automatic?: boolean;
  turnId: string;
  chatSessionId: string;
  projectId: string;
  projectLoaded: boolean;
  currentSceneId: string | null;
  questionSceneId: string | null;
  chatMessageId: string;
  userMessageId: string;
  assistantMessage: ChatMessage;
  updateAssistant: (patch: Partial<ChatMessage>) => void;
  messages: readonly AgentMessagePayload[];
  /** 送る文に入れた資料の出所。受付の直前に、除外を保存値で照合する。 */
  sendSources?: ChatSendSources;
  route: ResolvedChatTurnRoute | null;
  systemCacheSegments:
    | MastraAgentTurnStartRequest["systemCacheSegments"]
    | null;
  systemVolatileTail: MastraAgentTurnStartRequest["systemVolatileTail"] | null;
  fullyInjectedIds: Iterable<string>;
  tokenBudget: number;
  maxToolCalls: number;
  contextWindow: number;
  language: "ja" | "en";
  callLimitMessage: string;
  tokenBudgetMessage: string;
  userQuestionLimitMessage: string;
  fallbackSystem: string;
  tools: readonly Pick<AgentToolDefinition, "name">[];
  set: ChatStoreSet;
  userQuestionRuntime: ChatUserQuestionRuntime;
  dismissNote: string;
  assertAuthority: () => void;
  /** 出典に使う返答の行（従来の経路の道具の前の段と同じ物）。道具の無い送信では渡さない。 */
  assistantRow?: Pick<AssistantRowReservation, "before">;
  signal: AbortSignal;
  checkRunningAuthority: () => void;
  subscribeChat: SubscribeChatState;
  isSessionVisible: () => boolean;
  bindingIsCurrent: () => boolean;
  routeAuthorityKey: string | null;
  isCurrentTurn: () => boolean;
  isAborted: () => boolean;
  isAuthorStopRequested?: () => boolean;
  /** 照合で文を組み直して送った時は、送った文を渡す。 */
  onSendAccepted: (rebuilt?: ChatSystem) => void;
  onResponseText: (text: string) => void;
  stream?: import("@/features/chat/chatApi").StreamCallbacks;
  updateContextUsage: (usage: MastraAgentTurnProgressUsage) => void;
  researchInstructions?: string;
  researchLimit?: string;
  recordResearchUsage?: (
    usage: import("@/../electron/shared/mastraAgentTurnWire").MastraResearchUsage,
  ) => void;
  cancelBeforeTransport: () => boolean;
  onLegacyFallback: () => void;
  transitionAgentRunning: () => void;
}

export interface MastraTurnAttempt {
  preflight: Promise<boolean>;
  /** この回の要約を送らないときだけ true。 */
  skip: () => boolean;
  run: (context: MastraTurnExecutionContext) => Promise<MastraTurnResult>;
  release: () => void;
}

export type MastraTurnResult =
  | {
      kind: "completed";
      result: AgentLoopResult;
      memorySaved?: boolean;
      response: Readonly<Record<string, unknown>>;
      outputTruncatedForContinuation: boolean;
    }
  | { kind: "fallback"; reason?: "gate-closed" }
  | { kind: "cancelled" };

function shouldUse(input: EligibilityInput): boolean {
  if (
    !isMastraAgentTurnProvider(
      input.provider,
      input.toolProtocol,
      input.apiVariant,
      input.agentOff === true,
    ) ||
    (input.provider === "openai-compatible" &&
      !input.resolvedEndpointId &&
      !input.endpointId) ||
    !input.chatSessionId?.trim() ||
    !input.projectId ||
    (input.projectId === "default-project" && !input.projectLoaded) ||
    input.gateClosedObserved ||
    input.pendingStart ||
    input.hasAttachments ||
    (input.toolProtocol === "hermes" &&
      (!MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN || input.agentOff)) ||
    (input.publicWebSearch && input.tools.length > 0)
  ) {
    return false;
  }
  const mainTools = new Set(input.mainToolNames);
  return input.tools.every((name) => mainTools.has(name));
}

function hasAttachments(message: ChatMessage): boolean {
  const attachments = parseMetadataRecord(message.metadata).attachments;
  return Array.isArray(attachments) && attachments.length > 0;
}

function toSettingProposal(
  value: Readonly<Record<string, unknown>> | undefined,
): SettingProposal | undefined {
  if (
    !value ||
    typeof value.id !== "string" ||
    typeof value.key !== "string" ||
    typeof value.value !== "string"
  ) {
    return undefined;
  }
  return {
    id: value.id,
    key: value.key,
    value: value.value,
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
  };
}

function toAgentLoopResult(
  response: Readonly<Record<string, unknown>>,
  loopResult: MastraAgentTurnLoopResult | null,
): AgentLoopResult {
  const responseBlocks = Array.isArray(response.blocks) ? response.blocks : [];
  const text = responseBlocks
    .filter(
      (block): block is { type: "text"; content: string } =>
        typeof block === "object" &&
        block !== null &&
        "type" in block &&
        block.type === "text" &&
        "content" in block &&
        typeof block.content === "string",
    )
    .map((block) => block.content)
    .join("");
  const thinking = responseBlocks
    .filter(
      (
        block,
      ): block is { type: "thinking"; content: string; signature?: string } =>
        typeof block === "object" &&
        block !== null &&
        "type" in block &&
        block.type === "thinking" &&
        "content" in block &&
        typeof block.content === "string",
    )
    .map((block) => ({
      thinking: block.content,
      signature: block.signature ?? "",
    }));
  const loopUsage = loopResult?.usage;
  const toolCallRecords: ToolCallRecord[] = (
    loopResult?.toolCallRecords ?? []
  ).map((record) => {
    const { settingProposal, ...fields } = record;
    const proposal = toSettingProposal(settingProposal);
    const { resultSummary } = fields;
    // 読取結果の冒頭は作品内の名前にもなる。読取の失敗は既知の定型文だけで判定する。
    const failed = M4_READ_TOOL_NAMES.some((name) => name === record.name)
      ? isAgentReadFailureMessage(resultSummary)
      : /^(?:Error: )?[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+(?::|$)/.test(resultSummary);
    return {
      ...fields,
      resultSummary: failed
        ? `Error: ${i18next.t("common.error")}`
        : resultSummary,
      params: { ...record.params },
      ...(proposal ? { settingProposal: proposal } : {}),
    };
  });
  return {
    finalText: loopResult?.finalText ?? text,
    toolCallRecords,
    finalThinkingBlocks: loopResult
      ? loopResult.finalThinkingBlocks.map((block) => ({ ...block }))
      : thinking,
    citations: (loopResult?.citations ??
      (Array.isArray(response.citations)
        ? response.citations
        : [])) as AgentLoopResult["citations"],
    cost:
      loopUsage?.cost ??
      (typeof response.cost === "number" ? response.cost : null),
    tokensIn:
      loopUsage?.tokensIn ??
      (typeof response.inputTokens === "number" ? response.inputTokens : null),
    tokensOut:
      loopUsage?.tokensOut ??
      (typeof response.outputTokens === "number"
        ? response.outputTokens
        : null),
    outputTruncated:
      typeof response.stopReason === "string" &&
      isTruncatedStopReason(response.stopReason),
    ...(typeof response.stopReason === "string" &&
    classifyStreamEnd(response.stopReason) !== "normal"
      ? { endedEarly: true }
      : {}),
    stoppedReason: loopResult?.stoppedReason ?? "completed",
  };
}

function waitForAdmissionRetry(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, 1000);
    signal.addEventListener("abort", finish);
  });
}

let gateClosedObserved = false;

type RuntimeAdmission = Pick<
  ChatTurnRuntime,
  "claimMastraTurn" | "hasActiveMastraTurn" | "releaseMastraTurn"
>;

export function createMastraTurnAttempt(
  input: MastraTurnAdmissionInput,
  runtime: RuntimeAdmission,
  dependencies: MastraTurnEngineDependencies,
  runtimeValues: MastraTurnEngineRuntimeValues,
): MastraTurnAttempt | null {
  if (
    !input.chatSessionId ||
    !shouldUse({
      provider: input.provider,
      apiVariant: input.route?.apiVariant,
      resolvedEndpointId: input.route?.resolvedEndpointId,
      endpointId: input.route?.endpointId,
      agentOff: input.route?.surface === "chat",
      chatSessionId: input.chatSessionId,
      projectId: input.projectId,
      projectLoaded: input.projectLoaded,
      tools: input.tools.map((tool) => tool.name),
      mainToolNames: MASTRA_MAIN_TOOL_NAMES,
      gateClosedObserved,
      pendingStart: runtime.hasActiveMastraTurn(input.chatSessionId),
      hasAttachments: hasAttachments(input.userMessage),
      toolProtocol: input.toolProtocol,
      publicWebSearch: input.publicWebSearch,
    }) ||
    !runtime.claimMastraTurn(input.turnId, input.chatSessionId)
  ) {
    return null;
  }

  let unregisterQuestion: (() => void) | null = null;
  let unregisterProgress: (() => void) | null = null;
  let stopWatching: (() => void) | null = null;
  let auditReservation = false;
  // 調べ役は 1 回ごとに started と finished が 1 組で届く。組の数だけ使用量を記録する。
  let researchStarts = 0;
  let researchRecords = 0;
  let startInvoked = false;
  let released = false;
  let admitted = true;

  const release = (): void => {
    if (released) return;
    released = true;
    stopWatching?.();
    unregisterQuestion?.();
    unregisterQuestion = null;
    unregisterProgress?.();
    unregisterProgress = null;
    if (auditReservation) {
      if (startInvoked) {
        dependencies.completePendingAiAuditExecution(input.turnId);
      } else {
        dependencies.abandonPendingAiAuditExecution(input.turnId);
      }
    }
    auditReservation = false;
    runtime.releaseMastraTurn(input.turnId);
  };

  const preflight = (async () => {
    try {
      await dependencies.awaitPendingSceneContentWrite(input.activeSceneId);
      if (!input.cancelBeforeTransport()) return false;
      release();
      return true;
    } catch (error) {
      admitted = false;
      runtimeValues.debugLog.warn(
        "ChatStore",
        "Mastra turn preflight failed",
        runtimeValues.errorDetail(error),
      );
      release();
      return false;
    }
  })();
  void preflight.catch(() => undefined);

  return {
    preflight,
    skip: () => !admitted || dependencies.summaryDeferred(input.projectId),

    async run(context) {
      if (!admitted) {
        if (context.stream) throw new Error("MASTRA_AGENT_TURN_FAILED");
        context.onLegacyFallback();
        return context.cancelBeforeTransport()
          ? { kind: "cancelled" }
          : { kind: "fallback" };
      }
      const { route, assistantRow } = context;
      if (!route)
        throw new Error("Mastra agent turn prerequisites unavailable");
      let shownText = "";
      let accepted = false;
      let rowReservation: Promise<unknown> | undefined;
      const sources = context.sendSources;
      const omitted = {
        codex: new Set<string>(),
        manualOnly: new Set<string>(),
        notes: new Set<string>(),
      };
      const omittedCount = () =>
        omitted.codex.size + omitted.manualOnly.size + omitted.notes.size;
      let rebuilt: ChatSystem | undefined;
      const setAssistantContent = (content: string) =>
        context.updateAssistant({ content });
      try {
        const updateContextUsage = (usage: MastraAgentTurnProgressUsage) => {
          if (!context.isCurrentTurn() || !context.bindingIsCurrent()) return;
          context.updateContextUsage(usage);
          context.set({
            contextTokenCount: usage.inputTokens,
            contextWindowUsage: { ...usage, estimated: false },
            contextWindowSize: usage.contextWindow,
            contextModel: route.model ?? null,
            contextProvider: route.provider ?? null,
            contextRouteAuthorityKey: context.routeAuthorityKey,
          });
        };
        const askUserContext = {
          set: context.set,
          runtime: context.userQuestionRuntime,
          projectId: context.projectId,
          sceneId: context.questionSceneId,
          getSessionId: () => context.chatSessionId,
          dismissNote: context.dismissNote,
        };
        if (!context.stream)
          unregisterQuestion =
            await dependencies.registerMastraAgentTurnResponder(
              input.turnId,
              context.assertAuthority,
              askUserContext,
              {
                projectId: context.projectId,
                currentSceneId: context.currentSceneId,
              },
              context.isSessionVisible,
              assistantRow &&
                ((tool, toolCallId) => {
                  const reservation = assistantRow.before(
                    tool,
                    toolCallId,
                    true,
                  );
                  rowReservation = reservation.catch(() => undefined);
                  return reservation;
                }),
            );
        let unwatchVisibility: (() => void) | undefined;
        let sessionVisible: boolean;
        let visibilityRevision = 0;
        const syncVisibility = () => {
          if (context.signal.aborted) return;
          const visible = context.isSessionVisible();
          if (visible === sessionVisible) return;
          const previous = sessionVisible;
          const revision = ++visibilityRevision;
          sessionVisible = visible;
          void dependencies
            .updateMastraTurnVisibility(input.turnId, visible)
            .then((outcome) => {
              if (outcome.kind !== "ok")
                throw new Error(`Mastra visibility returned ${outcome.kind}`);
            })
            .catch((error) => {
              // 後続の切替を上書きせず、再通知は次の変更に任せる。
              if (revision === visibilityRevision) sessionVisible = previous;
              runtimeValues.debugLog.warn(
                "ChatStore",
                "update Mastra turn visibility",
                runtimeValues.errorDetail(error),
              );
            });
        };
        unregisterProgress = await dependencies.listenMastraAgentTurnProgress(
          input.turnId,
          (progress) => {
            const event = progress.event;
            if (event.kind === "research" && event.phase === "started") {
              researchStarts += 1;
            } else if (
              event.kind === "research" &&
              event.phase === "finished" &&
              researchRecords < researchStarts
            ) {
              // 記録は表示の判定より前。停止の後や別の会話を表示中でも、組の分だけ残す。
              researchRecords += 1;
              context.recordResearchUsage?.(event.usage);
            }
            if (!context.isCurrentTurn() || context.isAborted()) return;
            if (event.kind === "research") {
              context.set({
                subAgentProgress:
                  event.phase === "finished"
                    ? null
                    : {
                        totalCalls: event.totalCalls,
                        maxCalls: event.maxCalls,
                        tokensUsed: 0,
                        tokenBudget: context.tokenBudget,
                        ...(event.phase === "tool"
                          ? { currentToolName: event.toolName }
                          : {}),
                      },
              });
              return;
            }
            if (event.kind === "stopped") {
              // ask_user の期限切れも Main は停止として通知する。start の決着を待たない。
              unregisterQuestion?.();
              unregisterQuestion = null;
            } else if (event.kind === "send-accepted") {
              context.onSendAccepted(rebuilt);
              accepted = true;
              if (event.sendIndex === 1 && rebuilt) sources?.announce(omitted);
              // Main の回が存在する初回受理時に、開始待ち中の切替も反映する。
              if (
                event.sendIndex === 1 &&
                context.tools.some(({ name }) => isUiOperationTool(name))
              ) {
                unwatchVisibility = context.subscribeChat(syncVisibility);
                syncVisibility();
              }
              updateContextUsage(event.usage);
              if (event.cacheDowngradeReason === "budget") {
                context.set({ cacheInvalidatedReason: "budget" });
              }
            } else if (event.kind === "response-text") {
              shownText += event.text;
              if (context.bindingIsCurrent()) {
                if (context.stream) context.stream.onTextDelta(event.text);
                else setAssistantContent(shownText);
              }
            } else if (event.kind === "tool") {
              context.set({
                agentProgress: {
                  totalCalls: event.totalCalls,
                  maxCalls: event.maxCalls,
                  tokensUsed: event.tokensUsed,
                  tokenBudget: event.tokenBudget,
                  currentToolName:
                    event.phase === "started" ? event.toolName : undefined,
                },
              });
            } else if (event.kind === "context-overflow") {
              updateContextUsage(event.usage);
            }
          },
        );

        const requestMaxOutputTokens =
          route.outputBudget.requestMaxOutputTokens ?? route.wireOutputTokens;
        const thinking = route.thinking.thinking;
        const base: Omit<MastraAgentTurnStartRequest, "writerSessionId"> = {
          ...(context.stream ? { agentOff: true } : {}),
          turnId: input.turnId,
          chatSessionId: context.chatSessionId,
          projectId: context.projectId,
          projectLoaded: context.projectLoaded,
          currentSceneId: context.currentSceneId,
          chatMessageId: context.chatMessageId,
          userMessageId: context.userMessageId,
          messages: context.messages.map((message) => {
            if (message.role === "tool_result") {
              throw new Error("Unexpected legacy tool result in history");
            }
            return message;
          }),
          route: {
            provider:
              route.provider as MastraAgentTurnStartRequest["route"]["provider"],
            model: route.model || null,
            endpointId: route.resolvedEndpointId ?? route.endpointId,
            apiVariant: route.apiVariant,
            expectedOllamaEndpoint: route.resolvedOllamaEndpoint,
            thinking: thinking
              ? {
                  type: thinking.type,
                  ...(thinking.effort ? { effort: thinking.effort } : {}),
                  ...(thinking.display ? { display: thinking.display } : {}),
                  ...(thinking.budget_tokens !== undefined
                    ? { budget_tokens: thinking.budget_tokens }
                    : {}),
                }
              : null,
            effort: route.thinking.effort ?? null,
            reasoningEnabled: route.thinking.reasoningEnabled ?? null,
            reasoningEffort: route.thinking.reasoningEffort ?? null,
            webSearch:
              input.publicWebSearch && route.webSearch
                ? { ...route.webSearch }
                : null,
            requestMaxOutputTokens,
            resolvedToolProtocol: route.toolProtocol,
          },
          systemCacheSegments: context.systemCacheSegments,
          systemVolatileTail: context.systemVolatileTail,
          fullyInjectedIds: [...context.fullyInjectedIds],
          loop: {
            tokenBudget: context.tokenBudget,
            maxToolCalls: context.maxToolCalls,
            maxUserQuestions: runtimeValues.defaultMaxUserQuestions,
            contextWindow: context.contextWindow,
            requestMaxOutputTokens,
            language: context.language,
            controlMessages: {
              callLimitMessage: context.callLimitMessage,
              tokenBudgetMessage: context.tokenBudgetMessage,
              userQuestionLimitMessage: context.userQuestionLimitMessage,
            },
            fallbackSystem: context.fallbackSystem,
            ...(context.tools.some(
              ({ name }) => name === RESEARCH_SUBAGENT_TOOL,
            )
              ? {
                  research: {
                    instructions: context.researchInstructions ?? "",
                    limitMessage: context.researchLimit ?? "",
                  },
                }
              : {}),
          },
          tools: context.tools
            .filter(({ name }) =>
              chatToolAllowed(name, route.provider, route.toolProtocol),
            )
            .map(
              (tool) =>
                tool.name as MastraAgentTurnStartRequest["tools"][number],
            ),
        };

        context.assertAuthority();
        dependencies.reservePendingAiAuditExecution(input.turnId);
        auditReservation = true;
        context.transitionAgentRunning();
        let dispatched = false;
        const cancelDispatchedTurn = () => {
          if (!dispatched) return;
          void dependencies
            .cancelMastraAgentTurn({ turnId: input.turnId })
            .then((outcome) => {
              if (outcome.kind !== "ok") {
                throw new Error(`Mastra cancel returned ${outcome.kind}`);
              }
            })
            .catch((error) => {
              runtimeValues.debugLog.warn(
                "ChatStore",
                "cancel Mastra agent turn",
                runtimeValues.errorDetail(error),
              );
            });
        };
        // Stop aborts this turn's controller even after send-accepted. Store
        // changes use the same signal and are latched until Main settles.
        context.signal.addEventListener("abort", cancelDispatchedTurn);
        const unwatch = dependencies.watchMastraTurnAuthority(
          context.checkRunningAuthority,
          context.subscribeChat,
        );
        stopWatching = () => {
          unwatchVisibility?.();
          context.signal.removeEventListener("abort", cancelDispatchedTurn);
          unwatch();
        };
        startInvoked = true;

        let checked = base;
        let allowSources = () => true;
        // 監査は Main が持つので、送らずに組み直しても、画面で閉じる要求は無い。
        const confirmSources = async (sources: ChatSendSources) => {
          const before = omittedCount();
          const hidden = omitted.codex.size;
          const allow = await dependencies
            .checkSendExclusions(sources, omitted)
            .catch(() => {
              throw new dependencies.AiVisibilityUnconfirmedError();
            });
          if (omittedCount() === before && omitted.codex.size === hidden) {
            // 除外以外で公開条件が狭まった時は、組み直さずに止める。
            if (!allowSources())
              throw new dependencies.AiVisibilityUnconfirmedError();
          } else {
            const system = sources.without(omitted);
            rebuilt = system;
            checked = {
              ...(replaceChatSystem(
                base,
                base.messages,
                system,
              ) as typeof base),
              fullyInjectedIds: base.fullyInjectedIds.filter(
                (id) => !omitted.codex.has(id) && !omitted.manualOnly.has(id),
              ),
              // Main は、予算に数える文と先頭の system が同じ時だけ受け付ける。
              loop: { ...base.loop, fallbackSystem: system.prompt },
            };
          }
          allowSources = allow;
        };
        let outcome: Awaited<
          ReturnType<typeof dependencies.startMastraAgentTurn>
        >;
        try {
          // 保存や Native の終了は表示側から分からない。未受理の同じ要求だけを再確認する。
          let sourcesChanged = false;
          for (;;) {
            if (sources) await confirmSources(sources);
            const retried = sourcesChanged;
            sourcesChanged = false;
            // 受付待ちの間にも会話は切り替わる。受理後はこの値との差だけを通知する。
            sessionVisible = context.isSessionVisible();
            // 後ろの system（前の会話の行）を、提供元ごとの送り方に合わせて組み直す。
            const wire = mastraStartSystemWire({
              route: checked.route,
              messages: checked.messages,
              systemCacheSegments: checked.systemCacheSegments,
              systemVolatileTail: checked.systemVolatileTail,
              fallbackSystem: checked.loop.fallbackSystem,
            });
            const request = {
              ...checked,
              messages: wire.messages,
              systemVolatileTail: wire.systemVolatileTail,
              loop: { ...checked.loop, fallbackSystem: wire.fallbackSystem },
              sessionVisible,
            };
            outcome = await dependencies.startMastraAgentTurn(request, () => {
              context.checkRunningAuthority();
              if (context.signal.aborted) return false;
              sourcesChanged = !allowSources();
              dispatched = !sourcesChanged;
              return dispatched;
            });
            if (sourcesChanged && !context.signal.aborted) {
              if (retried)
                throw new dependencies.AiVisibilityUnconfirmedError();
              continue;
            }
            if (
              outcome.kind !== "refused" ||
              shownText ||
              (!context.automatic && !outcome.waitedForSlot) ||
              (outcome.reason !== "capacity" && outcome.reason !== "busy")
            )
              break;
            dispatched = false;
            await waitForAdmissionRetry(context.signal);
            if (context.signal.aborted) {
              outcome = { kind: "cancelled-before-dispatch" };
              break;
            }
            context.assertAuthority();
          }
        } catch (error) {
          if (!dispatched && context.signal.aborted) {
            startInvoked = false;
            context.cancelBeforeTransport();
            return { kind: "cancelled" };
          }
          dependencies.completePendingAiAuditExecution(input.turnId);
          auditReservation = false;
          throw error;
        }
        if (outcome.kind === "cancelled-before-dispatch") {
          startInvoked = false;
          context.cancelBeforeTransport();
          return { kind: "cancelled" };
        }
        if (outcome.kind === "refused") {
          dependencies.abandonPendingAiAuditExecution(input.turnId);
          auditReservation = false;
          if (context.stream || outcome.reason === "capacity")
            throw new Error("MASTRA_AGENT_TURN_FAILED");
          if (outcome.reason === "gate-closed") gateClosedObserved = true;
          // Reply text is already shown: the turn fails here, and `admitted` stays
          // true, as for the other throws after dispatch. The legacy path would run
          // the same request again.
          if (shownText) {
            throw new Error(
              "Mastra agent turn refused after reply text was shown",
            );
          }
          admitted = false;
          context.onLegacyFallback();
          release();
          if (context.cancelBeforeTransport()) return { kind: "cancelled" };
          return outcome.reason === "gate-closed" && !accepted
            ? { kind: "fallback", reason: outcome.reason }
            : { kind: "fallback" };
        }
        if (outcome.kind === "context-window-exceeded") {
          dependencies.completePendingAiAuditExecution(input.turnId);
          auditReservation = false;
          updateContextUsage(outcome.usage);
          throw new Error("AI_CONTEXT_WINDOW_EXCEEDED");
        }
        if (outcome.kind === "invalid-response") {
          dependencies.completePendingAiAuditExecution(input.turnId);
          auditReservation = false;
          throw new Error(
            context.stream
              ? "MASTRA_AGENT_TURN_FAILED"
              : "Invalid Mastra agent turn response",
          );
        }

        dependencies.completePendingAiAuditExecution(input.turnId);
        auditReservation = false;
        const result = toAgentLoopResult(outcome.response, outcome.loopResult);
        if (context.isCurrentTurn() && context.bindingIsCurrent()) {
          if (context.stream) {
            if (
              result.finalText.startsWith(shownText) &&
              result.finalText.length > shownText.length
            )
              context.stream.onTextDelta(
                result.finalText.slice(shownText.length),
              );
          } else {
            context.onResponseText(result.finalText);
            setAssistantContent(result.finalText);
          }
        }
        return {
          kind: "completed",
          result,
          memorySaved: outcome.memorySaved,
          response: outcome.response,
          outputTruncatedForContinuation: result.outputTruncated,
        };
      } catch (error) {
        if (!startInvoked) {
          if (context.stream)
            throw new Error("MASTRA_AGENT_TURN_FAILED", { cause: error });
          admitted = false;
          context.onLegacyFallback();
          return context.cancelBeforeTransport()
            ? { kind: "cancelled" }
            : { kind: "fallback" };
        }
        // 受理後の失敗と作者による停止は、表示した本文を回の確定に渡す。
        if (
          !context.stream &&
          shownText &&
          !(
            context.isCurrentTurn() &&
            context.bindingIsCurrent() &&
            ((accepted && !context.isAborted()) ||
              context.isAuthorStopRequested?.() === true)
          )
        ) {
          setAssistantContent(context.assistantMessage.content);
        }
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("MASTRA_AI_POLICY_DAMAGED")) {
          throw new Error("MASTRA_AI_POLICY_DAMAGED", { cause: error });
        }
        throw error;
      } finally {
        release();
        // 停止した回でも、始めた行の用意の結果を見てから保存や後始末へ進む。
        await rowReservation;
      }
    },

    release,
  };
}

export const chatTurnMastraEngine = {
  shouldUse,
  hasAttachments,
  mainToolNames: MASTRA_MAIN_TOOL_NAMES,
  toAgentLoopResult,
  toSettingProposal,
};
