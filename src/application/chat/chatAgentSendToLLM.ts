import {
  createSendVisibilityGuard,
  type SendVisibilityGuard,
} from "@/features/ai-context/sendVisibilityGuard";
import { toolsForChatRoute } from "@/../electron/shared/chatFigureTool";
import { isUiOperationTool } from "@/../electron/shared/mastraUiToolDefinitions";
import {
  accumulateInputTokenDrift,
  type InputTokenDriftTotals,
} from "@/features/ai-usage/inputTokenDrift";
import type { AgentLoopOptions } from "@/features/chat/agent/agentLoop";
import type { WebSearchConfig } from "@/features/chat/agent/agentTypes";
import type { ThinkingParams } from "@/features/chat/agent/modelLimits";
import type * as chatApi from "@/features/chat/chatApi";
import type {
  ChatSendSources,
  ChatSystem,
} from "@/features/chat/chatSendContext";
import type { RolePathModel } from "@/features/chat/modelRouting";
import type { ResolvedChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import { AgentRunCancelledBeforeTransport } from "./agentRunTerminalWord";
import { untilStoppedBeforeSend } from "./chatNormalTurnStream";
import type { StartAgentRun } from "./agentRunTurnWiring";
import type { ChatStoreSet } from "./chatStoreActionPorts";
import {
  finalizeChatTurnPayload,
  finalizedChatTurnContextFields,
  materializeSystemDeliverySnapshot,
} from "./chatTurnPayload";

type RouteOverride = Pick<RolePathModel, "model" | "provider" | "endpointId">;

interface AgentSendToLLMDeps {
  /** 回の中で共有する見せ方の控え。未指定なら送り手ごとに作る。 */
  visibilityGuard?: SendVisibilityGuard;
  turnRoute: ResolvedChatTurnRoute | null;
  xprov: RouteOverride | null;
  agentRole: RouteOverride | undefined;
  chatModelOverride: string | null;
  turnProjectId: string;
  sendTurnId: string;
  assistantMessageId: string;
  agentThinkingParams: ThinkingParams;
  sendSources?: ChatSendSources;
  systemCacheSegmentsForAgent: string[] | undefined;
  agentApiVariant: string | null | undefined;
  webSearchConfig: WebSearchConfig | null;
  systemVolatileTailForAgent: string | undefined;
  currentProvider: string;
  chatApi: Pick<typeof chatApi, "sendAgentMessage">;
  getSystemPrompt: () => string;
  assertTurnAuthority: () => void;
  isSessionVisible: () => boolean;
  retirePriorCapture: () => Promise<void>;
  cancelBeforeTransport: () => boolean;
  setSentSystemPrompt: (prompt: string) => void;
  setSentContextTokenCount: (count: number) => void;
  set: ChatStoreSet;
  notifySendCheck?: () => void;
  notifyAccepted: () => void;
  transitionToAgentRunning: () => void;
  markTransportStarted: () => void;
  startAgentRun?: StartAgentRun;
  canScheduleQuiescenceMutation: () => boolean;
  shouldAbortTurn: () => boolean;
  getParentAuditExecutionId: () => string | null;
  getSignal: () => AbortSignal;
  setParentAuditExecutionId: (id: string) => void;
  getParentInputTokenDrift: () => InputTokenDriftTotals;
  setParentInputTokenDrift: (totals: InputTokenDriftTotals) => void;
}

export function createAgentSendToLLM(
  deps: AgentSendToLLMDeps,
): AgentLoopOptions["sendToLLM"] {
  const {
    turnRoute,
    xprov,
    agentRole,
    chatModelOverride,
    turnProjectId,
    sendTurnId,
    assistantMessageId,
    agentThinkingParams,
    agentApiVariant,
    webSearchConfig,
    currentProvider,
    chatApi,
    startAgentRun,
  } = deps;
  let { sendSources, systemCacheSegmentsForAgent, systemVolatileTailForAgent } =
    deps;
  let rebuilt: ChatSystem | undefined;
  // 回の中の送信は同じ版の控えで比べる（道具の結果の後に作品の見せ方が変わったら送らない）。
  const visibilityGuard = deps.visibilityGuard ?? createSendVisibilityGuard();
  return async (msgs, tools) => {
    if (rebuilt && msgs[0]?.role === "system")
      msgs = [{ role: "system", content: rebuilt.prompt }, ...msgs.slice(1)];
    deps.assertTurnAuthority();
    await deps.retirePriorCapture();
    if (deps.cancelBeforeTransport()) {
      throw new Error("CHAT_TURN_CANCELLED_BEFORE_TRANSPORT");
    }
    tools = toolsForChatRoute(tools, turnRoute);
    const finalized = turnRoute
      ? finalizeChatTurnPayload({
          route: turnRoute,
          fallbackSystemPrompt: rebuilt?.prompt ?? deps.getSystemPrompt(),
          cacheSegments: systemCacheSegmentsForAgent,
          volatileTail: systemVolatileTailForAgent,
          messages: msgs,
          tools,
          webSearch: webSearchConfig,
        })
      : null;
    // startAgentRun は送信前に回の記録を保存するので、従来どおりその前に受け付ける。
    const deferAcceptance = !!sendSources && !startAgentRun;
    if (finalized) {
      if (!deferAcceptance)
        deps.setSentSystemPrompt(materializeSystemDeliverySnapshot(finalized));
      deps.setSentContextTokenCount(finalized.usage.inputTokens);
      deps.set(finalizedChatTurnContextFields(finalized, turnRoute));
    }
    let accepted = false;
    const accept = () => {
      deps.notifyAccepted();
      deps.assertTurnAuthority();
      deps.transitionToAgentRunning();
      deps.markTransportStarted();
      accepted = true;
    };
    if (deferAcceptance) deps.notifySendCheck?.();
    else accept();
    let executionId: string = crypto.randomUUID();
    const overrides = {
      model:
        turnRoute?.model ??
        (xprov ? xprov.model : (agentRole?.model ?? chatModelOverride ?? null)),
      provider: turnRoute
        ? turnRoute.providerOverride
        : (xprov?.provider ?? agentRole?.provider ?? null),
      endpointId: turnRoute
        ? turnRoute.endpointId
        : (xprov?.endpointId ?? agentRole?.endpointId ?? null),
    };
    if (startAgentRun) {
      await startAgentRun(overrides, turnRoute);
      if (!deps.canScheduleQuiescenceMutation() || deps.shouldAbortTurn()) {
        throw new AgentRunCancelledBeforeTransport();
      }
    }
    if (!deps.isSessionVisible())
      tools = tools.filter(({ name }) => !isUiOperationTool(name));
    const parentExecutionId = deps.getParentAuditExecutionId();
    const signal = deps.getSignal();
    const request = chatApi.sendAgentMessage(
      msgs,
      tools,
      {
        projectId: turnProjectId,
        pathId: "chat_agent_main",
        operationId: sendTurnId,
        executionId,
        parentExecutionId,
        chatMessageId: assistantMessageId,
        visibilityGuard,
        ...(sendSources && {
          sendSources,
          onSendAccepted: (system, id) => {
            deps.assertTurnAuthority();
            executionId = id;
            if (system) {
              rebuilt = system;
              systemCacheSegmentsForAgent = system.cacheSegments;
              systemVolatileTailForAgent = system.volatileTail;
              deps.setSentSystemPrompt(system.prompt);
            } else if (deferAcceptance && finalized) {
              deps.setSentSystemPrompt(
                materializeSystemDeliverySnapshot(finalized),
              );
            }
            if (deferAcceptance) accept();
          },
        }),
      },
      agentThinkingParams,
      finalized
        ? finalized.transport.systemCacheSegments
        : systemCacheSegmentsForAgent,
      agentApiVariant,
      webSearchConfig,
      finalized
        ? finalized.transport.systemVolatileTail
        : systemVolatileTailForAgent,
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
    const response = await (deferAcceptance && signal
      ? untilStoppedBeforeSend(request, signal, () => accepted)
      : request);
    sendSources = undefined;
    deps.setParentAuditExecutionId(executionId);
    deps.setParentInputTokenDrift(
      accumulateInputTokenDrift(
        deps.getParentInputTokenDrift(),
        currentProvider,
        {
          estimatedInputTokens: finalized?.usage.inputTokens ?? null,
          safetyMarginTokens: finalized?.usage.safetyMarginTokens ?? null,
          inputTokens: response.inputTokens,
          cacheReadTokens: response.cacheReadTokens,
          cacheWriteTokens: response.cacheWriteTokens,
        },
      ),
    );
    return response;
  };
}
