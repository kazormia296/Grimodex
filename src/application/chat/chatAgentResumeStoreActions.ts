import { toast } from "sonner";
import { AGENT_TOOL_STOP_CODE } from "@/../electron/shared/agentToolFailure";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { createInputTokenDriftTotals } from "@/features/ai-usage/inputTokenDrift";
import {
  getAiFeatureBlockReason,
  isAiFeatureBlockedByPolicy,
} from "@/features/ai-policy/policyGuard";
import {
  runAgentLoop,
  type AgentLoopResult,
} from "@/features/chat/agent/agentLoop";
import { rebuildAgentToolCallRecords } from "@/features/chat/agent/agentLoopResume";
import {
  getAgentToolCallBudgetForContext,
  getToolTokenBudgetForContext,
} from "@/features/chat/agent/modelLimits";
import { snapshotAgentTools } from "@/features/chat/agent/toolDefinitions";
import {
  executeReadOnlyTool,
  executeTool,
} from "@/features/chat/agent/toolExecutors";
import * as chatApi from "@/features/chat/chatApi";
import type { ChatMessage } from "@/features/chat/chatTypes";
import { getTokenEstimatorFamily } from "@/features/chat/contextBuilder";
import { useAiSettingsStore } from "@/features/chat/store";
import { isWriteRestrictedByLicense } from "@/features/license/gate";
import { invokeAgentRunResume } from "@/lib/agentRunResumeApi";
import { debugLog, errorDetail } from "@/lib/debugLog";
import i18next from "@/lib/i18n";
import {
  englishPromptsPending,
  getAgentControlPrompts,
  loadEnglishPrompts,
} from "@/prompts";
import { useSettingsStore } from "@/features/settings/settingsStore";
import type { AgentRunInterruptedStatus } from "@/../electron/shared/agentRunResumeWire";
import type { InterruptedConversation } from "./agentRunInterruptionStore";
import {
  buildAgentPayloadMessages,
  estimateContextInputOverhead,
  resolveContextPreparationBudget,
  snapshotInputTokenRoute,
} from "./chatTurnPayload";
import {
  createAskUserToolHandler,
  createChatResearchSubagentHandler,
  createChatTurnToolContext,
  createGuardedExecuteTool,
  withUiOperationLimit,
} from "./chatAgentToolHandlers";
import type { ChatTurnStorePorts } from "./chatStoreActionPorts";
import {
  captureAgentPreflightAuthority,
  isSameAgentPreflightAuthority,
  resolveCurrentPreflightRoute,
} from "./chatTurnRouting";
import type { ChatTurnRuntime } from "./chatTurnRuntime";
import type { ChatUserQuestionRuntime } from "./chatUserQuestionRuntime";
import { watchMastraTurnAuthority } from "./mastraTurnAuthorityWatcher";
import {
  beginPartialAssistantResume,
  clearAssistantResuming,
  isPartialAssistant,
  prepareBatchResume,
  previousAssistantText,
  withResumeMarkCleanup,
} from "./chatAgentResumeBatch";
import { mergeResumeToolCalls } from "./chatAgentResumeToolCalls";
import { readResumeFixedTexts } from "./chatAgentResumeFixedTexts";

const noop = async () => {};

export interface ChatAgentResumeDependencies {
  support: typeof import("./chatStoreSupport");
  notifyAgentRun: typeof import("@/lib/agentRunNotifyApi").notifyAgentRun;
  createAgentTextBatcher: typeof import("@/features/chat/agent/agentTextBatcher").createAgentTextBatcher;
  sanitizeCitations: typeof import("@/features/chat/citationVerify").sanitizeCitations;
  createTurnControl: typeof import("@/features/chat/turn/resolveTurnRoute").createTurnControl;
  createTurnRequest: typeof import("@/features/chat/turn/resolveTurnRoute").createTurnRequest;
  resolvedChatTurnRouteAuthorityKey: typeof import("@/features/chat/turn/resolveTurnRoute").resolvedChatTurnRouteAuthorityKey;
  adoptTurnAgentRun: typeof import("./agentRunTurnWiring").adoptTurnAgentRun;
  failureWord: typeof import("./agentRunTerminalWord").failureWord;
  isFinalizingWord: typeof import("./agentRunTerminalWord").isFinalizingWord;
  terminalWordForAgentLoop: typeof import("./agentRunTerminalWord").terminalWordForAgentLoop;
  prepareChatContext: typeof import("./chatContextPreparation").prepareChatContext;
  createAgentSendToLLM: typeof import("./chatAgentSendToLLM").createAgentSendToLLM;
}

type ResumePorts = ChatTurnStorePorts & {
  turnRuntime: ChatTurnRuntime;
  userQuestionRuntime: ChatUserQuestionRuntime;
  dependencies: ChatAgentResumeDependencies;
};

export async function resumeAgentRun(
  {
    get,
    set,
    subscribe,
    turnRuntime,
    userQuestionRuntime,
    dependencies,
  }: ResumePorts,
  selection: InterruptedConversation,
  run: AgentRunInterruptedStatus,
  sameConversation: () => boolean,
  accepted: () => void,
): Promise<"resume_unknown" | "route_unsupported" | undefined> {
  const {
    aiFailureToastText,
    chatFailure,
    fetchRequiredProjectContext,
    ChatTurnPersistenceError,
    createAuthorStopToolRecords,
    createTurnRecovery,
    createAssistantRowReservation,
    parseMetadataRecord,
    sendableHistory,
  } = dependencies.support;
  const {
    notifyAgentRun,
    createAgentTextBatcher,
    sanitizeCitations,
    createTurnControl,
    createTurnRequest,
    resolvedChatTurnRouteAuthorityKey,
    adoptTurnAgentRun,
    failureWord,
    isFinalizingWord,
    terminalWordForAgentLoop,
    prepareChatContext,
    createAgentSendToLLM,
  } = dependencies;
  const candidate = resolveCurrentPreflightRoute("agent");
  if (
    !candidate ||
    candidate.transport !== "http" ||
    candidate.capabilities.supportsTools === false ||
    candidate.model === "openrouter/fusion"
  )
    return "route_unsupported";
  const route = {
    ...candidate,
    providerOverride: candidate.provider,
    endpointId: candidate.resolvedEndpointId,
  };
  const capturedAuthority = captureAgentPreflightAuthority();
  const state = get();
  const { projectId, chatSessionId, expectedWorkspacePath } = selection.request;
  const operationId = crypto.randomUUID();
  const scope = { operationId, projectId, expectedWorkspacePath };
  const coordinator = turnRuntime.coordinator;
  const request = createTurnRequest({
    requestId: operationId,
    workspace: selection.workspace,
    projectId,
    sceneId: state.activeSceneId,
    sessionId: chatSessionId,
    scope: state.chatScope,
    scopeAnchorId: state.scopeAnchorId,
    routeAuthorityKey: resolvedChatTurnRouteAuthorityKey(route),
  });
  const createControl = (userMessageId: string, assistantMessageId: string) =>
    createTurnControl({
      request,
      surface: "agent",
      transport: "http",
      userMessageId,
      assistantMessageId,
    });
  // claim の応答が来るまで起点の ID は未確定。Stop が既存行を消さないよう空 ID を使う。
  let control = createControl("", "");
  control.preTransportAdmissionPending = true;
  const sameProjection = () => {
    const current = get();
    return (
      sameConversation() &&
      current.chatScope === state.chatScope &&
      current.scopeAnchorId === state.scopeAnchorId &&
      current.activeSceneId === state.activeSceneId &&
      current.threadFocusOverride?.threadId ===
        state.threadFocusOverride?.threadId
    );
  };
  const canContinue = (preexistingDraft = false) =>
    sameProjection() &&
    canScheduleQuiescenceMutation({ preexistingDraft }) &&
    !isWriteRestrictedByLicense() &&
    getAiFeatureBlockReason("chat", { refreshMissingProject: false }) ===
      null &&
    isSameAgentPreflightAuthority(
      capturedAuthority,
      captureAgentPreflightAuthority(),
    );
  const shouldAbortTurn = () =>
    control.aborted || !coordinator.isCurrent(control) || !canContinue();
  const assertTurnAuthority = () => {
    if (shouldAbortTurn()) {
      // 停止の例外として記録から外せるよう code を付ける（message と画面の文は変えない）。
      throw Object.assign(new Error("再開した回の権限が変わりました"), {
        code: AGENT_TOOL_STOP_CODE,
      });
    }
  };
  const interruptWord = () =>
    control.stopCause && control.stopCause !== "author_stop"
      ? control.stopCause
      : "abandoned";
  const closeBeforeAck = async (): Promise<"resume_unknown" | undefined> => {
    const request = {
      ...scope,
      event: "closed",
      word: interruptWord(),
    } as const;
    let receipt = await notifyAgentRun(request);
    if (receipt === "error" || receipt === "unrecorded")
      receipt = await notifyAgentRun(request);
    return receipt === "recorded" || receipt === "interrupted"
      ? undefined
      : "resume_unknown";
  };
  // 英語の作品の指示文が読めていなければ、run を取る（claim）より前に止める。
  // 言語は設定の側で見る（DB の言語は claim の後でしか読めない）。
  if (englishPromptsPending(useSettingsStore.getState().projectLanguage)) {
    void loadEnglishPrompts().catch(() => undefined);
    toast.error(i18next.t("chat.englishPromptsUnavailable"));
    return;
  }
  if (!canContinue() || !coordinator.claim(control)) return;

  const check = () => {
    if (!canContinue() && coordinator.abort(control))
      get()._cancelPendingUserQuestion();
  };
  const unsubscribeAuthority = watchMastraTurnAuthority(check, subscribe);
  const unsubscribeChat = subscribe((current, previous) => {
    if (
      current.activeSessionId !== previous.activeSessionId ||
      current.activeSceneId !== previous.activeSceneId ||
      current.isLoadingMessages !== previous.isLoadingMessages ||
      current.scopeAnchorId !== previous.scopeAnchorId ||
      current.chatScope !== previous.chatScope ||
      current.threadFocusOverride !== previous.threadFocusOverride
    )
      check();
  });
  const unsubscribeAi = useAiSettingsStore.subscribe(check);
  let adopted: ReturnType<typeof adoptTurnAgentRun> | undefined;
  let restoreRows: (() => void) | undefined;
  let saving = false;
  try {
    set({ isStreaming: true, agentProgress: null, agentContinuation: null });
    if (shouldAbortTurn()) return;
    // 中断の前の道具の応答を組み直す回だけが、固定の結果の文を使う。
    const fixedTexts =
      run.resumeKind === "batch_resume" ? readResumeFixedTexts() : undefined;
    const claim = await invokeAgentRunResume({
      ...selection.request,
      operationId,
      requestId: operationId,
      runId: run.runId,
      expectedVersion: run.version,
      provider: route.provider,
      model: route.model,
      endpointId: route.endpointId,
      ...(fixedTexts && { fixedTexts }),
    });
    if (claim === "error") return await closeBeforeAck();
    if (claim === "unavailable") return "resume_unknown";
    if (typeof claim !== "object" || claim.status !== "claimed") return;
    if (
      shouldAbortTurn() ||
      claim.runId !== run.runId ||
      claim.version !== run.version + 1
    ) {
      return await closeBeforeAck();
    }

    const signal = control.abortController.signal;
    const ack = await new Promise<
      Awaited<ReturnType<typeof notifyAgentRun>> | undefined
    >((resolve) => {
      const onAbort = () => resolve(undefined);
      signal.addEventListener("abort", onAbort, { once: true });
      void notifyAgentRun({ ...scope, event: "resume_ack" }).then((receipt) => {
        signal.removeEventListener("abort", onAbort);
        resolve(receipt);
      });
    });
    if (ack !== "recorded" || shouldAbortTurn()) {
      return await closeBeforeAck();
    }

    const {
      userMessage: origin,
      assistantMessage: reply,
      turn,
      batch,
    } = claim.bundle;
    const batchResume = run.resumeKind === "batch_resume";
    const liveControl = createControl(origin.id, reply.id);
    // ACK 済みの回は、準備中の Stop でも通常の agent と同じ保存の出口を使う。
    liveControl.transportStarted = true;
    coordinator.release(control);
    coordinator.claim(liveControl);
    control = liveControl;
    const runHooks = adoptTurnAgentRun({
      ...scope,
      chatSessionId,
      assistantMessageId: reply.id,
    });
    adopted = runHooks;

    if (batchResume !== (batch !== undefined)) {
      await runHooks.closed("abandoned");
      return;
    }

    const stored = await chatApi.listMessages(chatSessionId);
    const storedUser = stored.find(({ id }) => id === origin.id);
    const storedAssistant = stored.find(({ id }) => id === reply.id);
    const validUser = (message: ChatMessage | undefined) =>
      !message ||
      (message.sessionId === chatSessionId &&
        message.role === "user" &&
        message.createdAt === origin.createdAt &&
        message.content === origin.content);
    const validAssistant = (message: ChatMessage | undefined) =>
      !message ||
      (message.sessionId === chatSessionId &&
        message.role === "assistant" &&
        message.createdAt === reply.createdAt &&
        ((!message.content && message.metadata == null) ||
          (batchResume && isPartialAssistant(message.metadata))));
    const liveOrigin = get().messages.find(({ id }) => id === origin.id);
    const liveReply = get().messages.find(({ id }) => id === reply.id);
    if (
      origin.id === reply.id ||
      reply.createdAt < origin.createdAt ||
      !validUser(storedUser) ||
      !validUser(liveOrigin) ||
      !validAssistant(storedAssistant) ||
      !validAssistant(liveReply)
    ) {
      await runHooks.closed("abandoned");
      return;
    }
    const partial =
      batchResume &&
      storedAssistant &&
      isPartialAssistant(storedAssistant.metadata)
        ? storedAssistant
        : undefined;
    const resumeScope = {
      expectedWorkspacePath,
      projectId,
      sessionId: chatSessionId,
    };
    let savedPartialReply = partial;
    const agentRun = partial
      ? {
          ...runHooks,
          closed: withResumeMarkCleanup(
            (word) => runHooks.closed(word),
            async () => {
              if (
                savedPartialReply &&
                (await clearAssistantResuming(resumeScope, reply.id))
              ) {
                const metadata = parseMetadataRecord(
                  savedPartialReply.metadata,
                );
                delete metadata.resuming;
                savedPartialReply = {
                  ...savedPartialReply,
                  metadata: JSON.stringify(metadata),
                };
              }
            },
          ),
        }
      : runHooks;
    adopted = agentRun;
    const canSaveAuthorStop = () =>
      control.stopCause === "author_stop" &&
      coordinator.isCurrent(control) &&
      canContinue();
    const approvalTimedOut = () => control.stopReason === "approval_timeout";
    if (shouldAbortTurn() && !canSaveAuthorStop()) {
      await agentRun.closed(interruptWord());
      return;
    }

    const history = sendableHistory(
      stored.filter(
        (message) =>
          message.createdAt < origin.createdAt &&
          !("summary_id" in parseMetadataRecord(message.metadata)),
      ),
    );
    const userMetadata =
      storedUser?.metadata ??
      (origin.mentionedSceneIds.length
        ? JSON.stringify({ mentioned_scene_ids: origin.mentionedSceneIds })
        : undefined);
    const userMessage: ChatMessage = {
      id: origin.id,
      createdAt: origin.createdAt,
      sessionId: chatSessionId,
      role: "user",
      content: origin.content,
      metadata: userMetadata,
    };
    const authorStop = createAuthorStopToolRecords(control, {
      savesStoppedTools: () => !batch && canSaveAuthorStop(),
      keepsAfterStopAllowed: () => canSaveAuthorStop(),
    });
    const resumedToolCalls = batch
      ? mergeResumeToolCalls(
          rebuildAgentToolCallRecords(batch.turns),
          partial?.metadata,
        )
      : undefined;
    const assistantMessage: ChatMessage = {
      ...reply,
      sessionId: chatSessionId,
      role: "assistant",
      content: batch
        ? previousAssistantText(storedAssistant?.content, batch)
        : "",
      ...(resumedToolCalls && {
        metadata: JSON.stringify({ tool_calls: resumedToolCalls }),
      }),
    };
    const originOrder = (left: ChatMessage, right: ChatMessage) =>
      left.createdAt < right.createdAt
        ? -1
        : left.createdAt > right.createdAt
          ? 1
          : 0;
    const withoutOrigin = (messages: ChatMessage[]) =>
      messages.filter(({ id }) => id !== origin.id && id !== reply.id);
    const putRows = (rows: ChatMessage[]) =>
      set((current) => ({
        messages: [...withoutOrigin(current.messages), ...rows].sort(
          originOrder,
        ),
      }));
    restoreRows = () => {
      if (!sameProjection()) return;
      putRows(
        [
          batchResume ? storedUser : liveOrigin,
          savedPartialReply ?? (batchResume ? storedAssistant : liveReply),
        ].filter((row) => row !== undefined),
      );
    };
    if (partial) {
      try {
        const metadata = await beginPartialAssistantResume(
          resumeScope,
          reply.id,
          partial.metadata,
        );
        savedPartialReply = { ...partial, metadata };
      } catch (error) {
        debugLog.warn(
          "ChatStore",
          "begin assistant resume",
          errorDetail(error),
        );
        await agentRun.closed("abandoned");
        return;
      }
      if (shouldAbortTurn() && !canSaveAuthorStop()) {
        await agentRun.closed(interruptWord());
        return;
      }
    }
    putRows([userMessage, assistantMessage]);

    const tools = state.sessionAgentToolsSnapshot ?? snapshotAgentTools();
    let prepared: Awaited<ReturnType<typeof prepareChatContext>> | undefined;
    let result: AgentLoopResult | undefined;
    let observedText = assistantMessage.content;
    let promptSnapshot = "";
    let totalTokens: number | null = null;
    let parentAuditExecutionId: string | null = null;
    let drift = createInputTokenDriftTotals();
    let language = "ja";
    const assistantRow = createAssistantRowReservation({
      chatApi,
      message: assistantMessage,
      resume: {
        alreadyReserved: storedAssistant !== undefined,
        replacePartial: partial !== undefined,
        persistUnreservedFailure: () => Boolean(resumedToolCalls?.length),
      },
      getSessionId: () => chatSessionId,
      getMessages: () => get().messages,
      assertCurrent: assertTurnAuthority,
      writeGuards: [canContinue],
      debugLog,
      errorDetail,
    });
    if (batch) assistantRow.observeText(observedText);
    const batcher = createAgentTextBatcher((text) => {
      if (
        authorStop.dropsPendingText() ||
        !coordinator.isCurrent(control) ||
        !canContinue()
      )
        return;
      set((current) => ({
        messages: current.messages.map((message) =>
          message.id === reply.id
            ? { ...message, content: message.content + text }
            : message,
        ),
      }));
    });
    turnRuntime.setPendingDeltaFlusher(batcher.flush);
    try {
      if (!shouldAbortTurn()) {
        language =
          (await fetchRequiredProjectContext(projectId)).language ?? "ja";
        assertTurnAuthority();
        const input = [...history, userMessage];
        prepared = await prepareChatContext({
          requestId: operationId,
          purpose: "send",
          privacy: "private",
          projectId,
          sessionId: chatSessionId,
          activeSceneId: turn.activeSceneId ?? "",
          activeProjectId: projectId,
          effectiveSceneId: turn.effectiveSceneId,
          chatScope: state.chatScope,
          scopeAnchorId: state.scopeAnchorId,
          threadFocus: state.threadFocusOverride,
          mode: "agent",
          agentToolsAvailable: true,
          route,
          budget: resolveContextPreparationBudget({
            mode: "agent",
            route,
            inputOverheadTokens: estimateContextInputOverhead({
              route,
              messages: input,
              tools,
            }),
          }),
          messages: input,
          omitUnboundedConversationContext: true,
          outgoingUserMessage: origin.content,
          commandInstruction: turn.commandInstruction ?? undefined,
          mentionedSceneIds: turn.mentionedSceneIds,
          mentionedCodexIds: turn.mentionedCodexIds,
          inputPinnedEntryIds: state.inputPinnedEntryIds,
          excludedAutoEntryIds: state.excludedAutoEntryIds,
          sessionStableCodexIds: state.sessionStableCodexIds,
          sessionStableContextInitialized:
            state.sessionStableContextInitialized,
          includeBodies: state.includeBodies,
          includeMapBoard: state.includeMapBoard,
          mapBoardId: state.mapBoardId,
          trackRecallPromote: false,
          allowSceneRecallSeedFallback: false,
        });
        assertTurnAuthority();
        const { injectionExposure } = prepared;
        if (injectionExposure) {
          agentRun.checkpoint({
            kind: "injection",
            ...injectionExposure,
            generation: claim.version,
          });
        }
        promptSnapshot = prepared.prompt;
        totalTokens = prepared.totalTokens;
        const agentControl = getAgentControlPrompts(language);
        const currentLimits = {
          tokenBudget: getToolTokenBudgetForContext(route.contextWindow),
          maxToolCalls: getAgentToolCallBudgetForContext(route.contextWindow),
        };
        const continuation =
          batch &&
          prepareBatchResume(
            batch,
            currentLimits,
            agentControl,
            resumedToolCalls,
          );
        const { tokenBudget, maxToolCalls } = continuation ?? currentLimits;
        parentAuditExecutionId = continuation?.parentAuditExecutionId ?? null;
        const { activeSceneId, effectiveSceneId } = turn;
        const toolContext = createChatTurnToolContext({
          executeTool,
          executeReadOnlyTool,
          enabled: true,
          projectId,
          workspacePath: expectedWorkspacePath,
          sceneOrigin: { activeSceneId, effectiveSceneId },
          tokenBudget,
          initialIrCounts: continuation?.ir,
          shouldAbortTurn,
          assertTurnAuthority,
        });
        const handleAskUserTool = createAskUserToolHandler({
          set,
          runtime: userQuestionRuntime,
          getSessionId: () => chatSessionId,
          dismissNote: agentControl.userDismissMessage,
        });
        const runResearchSubagent = createChatResearchSubagentHandler({
          set,
          sendAgentMessage: chatApi.sendAgentMessage,
          research: toolContext.research,
          recordAiUsage,
          assertTurnAuthority,
          isCurrentTurn: () => coordinator.isCurrent(control),
          shouldAbortTurn,
          signal: control.abortController.signal,
          getParentAuditExecutionId: () => parentAuditExecutionId,
          resolveTransportOverride: () => ({
            model: route.model,
            provider: route.provider,
            endpointId: route.endpointId,
          }),
          turnRoute: route,
          turnProjectId: projectId,
          operationId,
          assistantMessageId: reply.id,
          projectLanguage: language,
          model: route.model,
          provider: route.provider,
          usageRoute: snapshotInputTokenRoute(route),
          tokenEstimatorFamily: getTokenEstimatorFamily(),
          apiVariant: route.apiVariant,
          thinkingParams: route.thinking,
          tokenBudget,
          parentMaxToolCalls: maxToolCalls,
          initialCallCount: continuation?.research.callCount,
          systemPrompt: agentControl.researchSubagentSystem,
          limitMessage: agentControl.researchLimitMessage,
        });
        const guardedExecuteTool = createGuardedExecuteTool({
          executeTool: toolContext.executeTool,
          assertTurnAuthority,
          handleAskUserTool,
          runResearchSubagent,
          beforeExecute: assistantRow.before,
          fullyInjectedIds: new Set(prepared.fullyInjectedIds),
          chatMessageId: reply.id,
          approval: {
            projectId,
            getConversationId: () => chatSessionId,
            getExecutionId: () => parentAuditExecutionId,
            getSignal: () => control.abortController.signal,
            abortTurn: (why) => void coordinator.abort(control, why),
          },
        });
        const executeWithUiLimit = withUiOperationLimit(
          guardedExecuteTool,
          continuation?.uiOperations.attempts,
        );
        const prompt = prepared.prompt;
        const messages = buildAgentPayloadMessages({
          systemPrompt: prompt,
          history,
          content: origin.content,
        });
        result = await runAgentLoop({
          messages: continuation
            ? messages.concat(continuation.messages)
            : messages,
          ...(continuation && {
            resume: continuation.resume,
            maxUserQuestions: continuation.maxUserQuestions,
          }),
          tools,
          tokenBudget,
          maxToolCalls,
          shouldAbort: shouldAbortTurn,
          keepsAfterStop: authorStop.keepsAfterStop,
          callLimitMessage: agentControl.callLimitMessage,
          tokenBudgetMessage: agentControl.tokenBudgetMessage,
          userQuestionLimitMessage: agentControl.userQuestionLimitMessage,
          sendToLLM: createAgentSendToLLM({
            turnRoute: route,
            xprov: null,
            agentRole: undefined,
            chatModelOverride: null,
            turnProjectId: projectId,
            sendTurnId: operationId,
            assistantMessageId: reply.id,
            agentThinkingParams: route.thinking,
            systemCacheSegmentsForAgent: prepared.cacheSegments,
            agentApiVariant: route.apiVariant,
            webSearchConfig: null,
            systemVolatileTailForAgent: prepared.volatileTail,
            currentProvider: route.provider,
            chatApi,
            getSystemPrompt: () => prompt,
            assertTurnAuthority,
            // この操作は保存済みの起点を再送するため、composer の下書きを退役させない。
            retirePriorCapture: noop,
            cancelBeforeTransport: shouldAbortTurn,
            setSentSystemPrompt: (value) => {
              promptSnapshot = value;
            },
            setSentContextTokenCount: (value) => {
              totalTokens = value;
            },
            set,
            notifyAccepted: accepted,
            transitionToAgentRunning: () =>
              coordinator.transition(control, "agent-running"),
            markTransportStarted: () => {
              control.transportStarted = true;
            },
            canScheduleQuiescenceMutation,
            shouldAbortTurn,
            getParentAuditExecutionId: () => parentAuditExecutionId,
            getSignal: () => control.abortController.signal,
            setParentAuditExecutionId: (id) => {
              parentAuditExecutionId = id;
            },
            getParentInputTokenDrift: () => drift,
            setParentInputTokenDrift: (value) => {
              drift = value;
            },
          }),
          executeTool: executeWithUiLimit,
          onCheckpoint: (cut) =>
            agentRun.checkpoint(
              cut,
              cut.kind === "counters"
                ? [
                    runResearchSubagent.callCount(),
                    executeWithUiLimit.attempts(),
                    toolContext.irCounts(),
                  ]
                : undefined,
            ),
          onProgress: (agentProgress) => {
            if (!shouldAbortTurn()) set({ agentProgress });
          },
          onToolComplete: (record, succeededAfterStop) => {
            toolContext.attachUsedIds(record);
            authorStop.noteCompletion(record, succeededAfterStop);
            if (
              !resumedToolCalls ||
              (shouldAbortTurn() &&
                !(succeededAfterStop === true && canSaveAuthorStop()))
            )
              return;
            resumedToolCalls.push(record);
            const metadata = JSON.stringify({ tool_calls: resumedToolCalls });
            set((current) => ({
              messages: current.messages.map((message) =>
                message.id === reply.id && message.role === "assistant"
                  ? { ...message, metadata }
                  : message,
              ),
            }));
          },
          onTextChunk: (text) => {
            if (shouldAbortTurn()) return;
            const delta = observedText ? `\n\n${text}` : text;
            observedText += delta;
            if (batch) assistantRow.observeText(delta);
            batcher.push(batch ? delta : text);
          },
        });
      }
    } catch (error) {
      if (!canSaveAuthorStop() && !approvalTimedOut()) {
        if (
          !shouldAbortTurn() &&
          (observedText || resumedToolCalls?.length) &&
          (!batchResume || failureWord(error) !== "abandoned")
        ) {
          batcher.flush();
          savedPartialReply =
            (await assistantRow.finalizeAfterFailure(
              error,
              dependencies.support.turnFailure(error).msg,
              route.model,
            )) ?? savedPartialReply;
        }
        throw error;
      }
    } finally {
      batcher.flush();
      batcher.dispose();
      turnRuntime.clearPendingDeltaFlusherIf(batcher.flush);
    }

    const createRecovery = () =>
      createTurnRecovery({
        authorStop,
        runtime: turnRuntime,
        turnId: operationId,
        workspaceIdentity: selection.workspace,
        projectId,
        userMessage,
        userMessageAlreadySaved: storedUser !== undefined,
        content: origin.content,
        chatApi,
        get,
        set,
        isCapturedWorkspaceCurrent: sameConversation,
        isCapturedProjectCurrent: sameConversation,
        isCurrentTurn: () => coordinator.isCurrent(control),
        isAborted: () => control.aborted,
        transportStarted: () => control.transportStarted,
        isAgentPath: true,
        transport: "http",
        getSessionId: () => chatSessionId,
        chatScope: state.chatScope,
        scopeAnchorId: state.scopeAnchorId,
        assistantMessage: resumedToolCalls
          ? {
              ...assistantMessage,
              metadata: JSON.stringify({ tool_calls: resumedToolCalls }),
            }
          : assistantMessage,
        getObservedResponseText: () => observedText,
        model: route.model,
        routeModel: route.model,
        isAiFeatureBlockedByPolicy,
        isWriteRestrictedByLicense,
        chatFailure,
        aiFailureToastText,
        toast,
        i18next,
        debugLog,
        errorDetail,
        agentRun,
      });

    if (approvalTimedOut() && coordinator.isCurrent(control) && canContinue()) {
      const recovery = createRecovery();
      saving = true;
      await recovery.persistApprovalTimedOutReply({
        assistantRow,
        // 登録済みの保存は lifecycle 中も元の会話の権限で再試行できる。
        canPersist: () => canContinue(true),
        showReply: (message) => {
          savedPartialReply = message;
          restoreRows?.();
        },
      });
      return;
    }
    const word = canSaveAuthorStop()
      ? "author_stop"
      : shouldAbortTurn() || !result
        ? interruptWord()
        : terminalWordForAgentLoop(result, control);
    if (!isFinalizingWord(word)) {
      await agentRun.closed(word);
      return;
    }
    const citations = sanitizeCitations(result?.citations ?? []);
    const writeOnly = !observedText && authorStop.hasAuthorStoppedWrite();
    // 予約も本文も無い新しい行は、成功した提案と画面の操作を外した列にする（保存と画面で同じ列）。
    const writeOnlyCalls = assistantRow.reserved
      ? authorStop.getAuthorStoppedTools()
      : authorStop.getNewRowAuthorStoppedTools();
    const metadata = JSON.stringify({
      tool_calls: writeOnly
        ? writeOnlyCalls
        : (resumedToolCalls ?? result?.toolCallRecords ?? []),
      ...(word === "author_stop" ? { stopped: true } : {}),
      ...(result?.outputTruncated ? { output_truncated: true } : {}),
      ...(result?.finalThinkingBlocks.length
        ? { thinking_blocks: result.finalThinkingBlocks }
        : {}),
      ...(citations.length ? { citations } : {}),
      ...(result?.cost != null ? { cost: result.cost } : {}),
    });
    const lastMessage = {
      ...assistantMessage,
      content: observedText,
      metadata,
      model: route.model,
      tokensIn: result?.tokensIn,
      tokensOut: result?.tokensOut,
    };
    const hasResumedToolCalls = Boolean(resumedToolCalls?.length);
    putRows(
      observedText ||
        assistantRow.reserved ||
        result?.outputTruncated ||
        hasResumedToolCalls ||
        writeOnly
        ? [userMessage, lastMessage]
        : [userMessage],
    );
    coordinator.transition(control, "persisting");
    const recovery = createRecovery();
    saving = true;
    await recovery.persistAgentTurn({
      sessionId: chatSessionId,
      userMetadata,
      promptSnapshot,
      layers: prepared?.layers ?? [],
      totalTokens,
      model: route.model,
      route,
      assistantRow,
      lastMessage,
      agentModel: route.model,
      agentTokensIn: result?.tokensIn ?? null,
      agentTokensOut: result?.tokensOut ?? null,
      metadata,
      hasToolCalls: hasResumedToolCalls,
      outputTruncated: result?.outputTruncated ?? false,
      terminalWord: word,
      commitAssistantReplacement: noop,
      finalize: async () =>
        recovery.finalizeAgentTurn({
          generateTitle: false,
          sessionId: chatSessionId,
          lastMessage,
          previousMessages: history,
          content: origin.content,
          model: route.model,
          provider: route.provider,
          tokensIn: result?.tokensIn ?? null,
          tokensOut: result?.tokensOut ?? null,
          cacheTotals: drift,
          cost: result?.cost ?? null,
          messageId: reply.id,
          usageRoute: snapshotInputTokenRoute(route),
          estimatorFamily: getTokenEstimatorFamily(),
          language,
          contextPlanDigest: prepared?.contextPlan.digest ?? null,
          titleLanguage: language,
        }),
    });
  } catch (error) {
    if (error instanceof ChatTurnPersistenceError) throw error;
    if (!saving)
      await adopted?.closed(
        shouldAbortTurn() ? interruptWord() : failureWord(error),
      );
  } finally {
    unsubscribeAuthority();
    unsubscribeChat();
    unsubscribeAi();
    if (coordinator.release(control)) {
      if (!saving) restoreRows?.();
      set({
        isStreaming: false,
        ...(sameProjection()
          ? { agentProgress: null, streamingDraft: null }
          : {}),
      });
    }
  }
}
