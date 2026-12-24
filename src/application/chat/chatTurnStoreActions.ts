import type { toast } from "sonner";
import type i18next from "@/lib/i18n";
import type {
  blockIfPolicyOff,
  isAiFeatureBlockedByPolicy,
} from "@/features/ai-policy/policyGuard";
import type {
  blockIfUnlicensed,
  isWriteRestrictedByLicense,
} from "@/features/license/gate";
import type * as chatApi from "@/features/chat/chatApi";
import type {
  resolveModelForPath,
  resolveRolePathConfig,
} from "@/features/chat/modelRouting";
import type { debugLog, errorDetail } from "@/lib/debugLog";
import {
  type getChatApiVariant,
  isTurnConversationCurrent,
  type isTurnSendConditionUnchanged,
} from "./chatTurnRouting";
import {
  buildAgentPayloadMessages,
  contextWindowUsageFromError,
  finalizeConversationTurnPayload,
  finalizedChatTurnContextFields,
  flattenMessagesForCli,
  materializeSystemDeliverySnapshot,
  resolveConversationTurnModelAndBudget,
  snapshotInputTokenRoute,
  stripToolProtocol,
} from "./chatTurnPayload";
import { maybeRunSummarization } from "./chatSummarization";
import { createAgentSendToLLM } from "./chatAgentSendToLLM";
import {
  createAskUserToolHandler,
  createChatTurnToolContext,
  createGuardedExecuteTool,
  withUiOperationLimit,
  createChatResearchSubagentHandler,
  resolveResearchTransportOverride,
} from "./chatAgentToolHandlers";
import {
  stopTurnForAuthorityChange,
  isCapturedProjectCurrent,
  type isCapturedWorkspaceCurrent,
} from "./chatSessionAuthority";
import {
  ChatTurnPersistenceError,
  MAX_RATE_LIMIT_RETRIES,
  aiFailureToastText,
  chatFailure,
  createAssistantReplacement,
  createAssistantRowReservation,
  createAuthorStopToolRecords,
  createRetryableCompletedTurnPersistence,
  createTurnRecovery,
  type createSessionForCurrentRuntime,
  type fetchRequiredProjectContext,
  isTruncatedStopReason,
  agentContinuationReason,
  streamAssistantMetadata,
  sendableHistory,
  turnErrorText,
} from "./chatStoreSupport";
import { createTurnAgentRun } from "./agentRunTurnWiring";
import {
  allocateLayerBudgets,
  ensureTokenizer,
  getTokenEstimatorFamily,
} from "@/features/chat/contextBuilder";
import type { LayerBreakdown } from "@/features/chat/contextBuilder";
import { runAgentLoop } from "@/features/chat/agent/runAgentLoopLazy";
import type {
  executeTool,
  executeReadOnlyTool,
} from "@/features/chat/agent/toolExecutors";
import {
  getToolTokenBudgetForContext,
  getAgentToolCallBudgetForContext,
  buildThinkingParams,
  getEffortForTask,
  resolveModelCapabilities,
} from "@/features/chat/agent/modelLimits";
import type { useAiSettingsStore } from "@/features/chat/store";
import {
  resolvedChatTurnRouteAuthorityKey,
  createTurnControl,
  createTurnRequest,
} from "@/features/chat/turn/resolveTurnRoute";
import type { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import {
  accumulateInputTokenDrift,
  buildInputTokenDriftMetadata,
  createInputTokenDriftTotals,
} from "@/features/ai-usage/inputTokenDrift";
import {
  sanitizeCitations,
  findUnbackedUrls,
} from "@/features/chat/citationVerify";
import {
  buildCodexBootstrapHistory,
  computeChatHistoryRevision,
} from "@/features/chat/historyRevision";
import { createAgentTextBatcher } from "@/features/chat/agent/agentTextBatcher";
import type { ToolCallRecord } from "@/features/chat/agent/agentTypes";
import type {
  getCurrentProjectId,
  getLoadedProjectId,
} from "@/application/project/currentProjectAuthority";
import type { getTreeProjectId } from "@/features/tree/treeProjection";
import type { ChatMessage } from "@/features/chat/chatTypes";
import type { StreamCallbacks } from "@/features/chat/chatApi";
import type {
  CodexAppItem,
  CodexAppStreamCallbacks,
} from "@/features/chat/codexAppApi";
import { resolveScopeSessionKey } from "@/features/chat/chatScope";
import {
  beginRelationPathSend,
  capturePendingRelationPathBinding,
} from "./chatContextPreparation";
import type { ChatEnglishPromptPort } from "./chatEnglishPrompts";
import type { ChatTurnStorePorts } from "./chatStoreActionPorts";
import type { ChatState } from "./chatStoreTypes";
import type {
  ChatTurnPreflightDecision,
  ChatTurnPreflightInput,
} from "./chatTurnPreflight";
import type { ChatTurnRuntime } from "./chatTurnRuntime";
import type { createChatRateLimitRetry } from "./chatRateLimitRetry";
import type { ChatUserQuestionRuntime } from "./chatUserQuestionRuntime";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import type { cliApi, codexAppApi } from "@/features/chat/lazyRuntimeApi";
import { createChatTurnLifecycle } from "./chatTurnLifecycle";
import type { CaptureCurrentChatInputSubmission } from "@/lib/tauri";

export interface ChatTurnStoreActionCompositionPorts extends ChatTurnStorePorts {
  prepareChatTurn: (input: ChatTurnPreflightInput) => ChatTurnPreflightDecision;
  turnRuntime: ChatTurnRuntime;
  userQuestionRuntime: ChatUserQuestionRuntime;
}

interface ChatTurnStoreActionDependencies {
  retry: ReturnType<typeof createChatRateLimitRetry>;
  chatApi: typeof chatApi;
  cliApi: typeof cliApi;
  codexAppApi: typeof codexAppApi;
  useAiSettingsStore: typeof useAiSettingsStore;
  executeTool: typeof executeTool;
  executeReadOnlyTool: typeof executeReadOnlyTool;
  recordAiUsage: typeof recordAiUsage;
  getTreeProjectId: typeof getTreeProjectId;
  getLoadedProjectId: typeof getLoadedProjectId;
  getCurrentProjectId: typeof getCurrentProjectId;
  isCapturedWorkspaceCurrent: typeof isCapturedWorkspaceCurrent;
  isTurnSendConditionUnchanged: typeof isTurnSendConditionUnchanged;
  blockIfPolicyOff: typeof blockIfPolicyOff;
  isAiFeatureBlockedByPolicy: typeof isAiFeatureBlockedByPolicy;
  blockIfUnlicensed: typeof blockIfUnlicensed;
  isWriteRestrictedByLicense: typeof isWriteRestrictedByLicense;
  createSessionForCurrentRuntime: typeof createSessionForCurrentRuntime;
  fetchRequiredProjectContext: typeof fetchRequiredProjectContext;
  resolveModelForPath: typeof resolveModelForPath;
  resolveRolePathConfig: typeof resolveRolePathConfig;
  getChatApiVariant: typeof getChatApiVariant;
  englishPrompts: ChatEnglishPromptPort;
  debugLog: typeof debugLog;
  errorDetail: typeof errorDetail;
  toast: typeof toast;
  i18next: typeof i18next;
}

type Send = ChatState["sendMessage"];

function withRelationPathPreparation(
  send: (
    ...args: [
      ...Parameters<Send>,
      begin?: () => ReturnType<typeof beginRelationPathSend>,
    ]
  ) => Promise<void>,
): Send {
  return (content, instruction, options) => {
    const path = options?.relationPath;
    if (!path) return send(content, instruction, options);
    // seed と再送の札で共有する記録は試行ごとに作り、前の準備の印は引き継がない。
    const retry = (options._rateLimitRetry ?? 0) >= 1;
    const attempt = retry ? { ...options._pathSend, token: undefined } : {};
    let preparation: ReturnType<typeof beginRelationPathSend>;
    const finish = () => {
      preparation?.finish();
      preparation = undefined;
    };
    return send(
      content,
      instruction,
      {
        ...options,
        _pathSend: attempt,
        _onAccepted: () => {
          preparation?.accept();
          finish();
          options._onAccepted?.();
        },
      },
      () => {
        if (retry && options._pathSend?.preparedId !== path.id) return;
        return (preparation = beginRelationPathSend(path.id, attempt));
      },
    ).finally(finish);
  };
}

export function createChatTurnStoreActions(
  ports: ChatTurnStoreActionCompositionPorts & ChatTurnStoreActionDependencies,
): Pick<ChatState, "sendMessage" | "stopGeneration"> {
  const {
    set,
    get,
    prepareChatTurn,
    turnRuntime,
    userQuestionRuntime,
    chatApi,
    cliApi,
    codexAppApi,
    useAiSettingsStore,
    executeTool,
    executeReadOnlyTool,
    recordAiUsage,
    getCurrentProjectId,
    isCapturedWorkspaceCurrent,
    isTurnSendConditionUnchanged,
    blockIfPolicyOff,
    isAiFeatureBlockedByPolicy,
    blockIfUnlicensed,
    isWriteRestrictedByLicense,
    createSessionForCurrentRuntime,
    fetchRequiredProjectContext,
    resolveModelForPath,
    resolveRolePathConfig,
    getChatApiVariant,
    englishPrompts,
    debugLog,
    errorDetail,
    toast,
    i18next,
  } = ports;
  const turnLifecycle = createChatTurnLifecycle({
    set,
    get,
    turnRuntime,
    isCapturedWorkspaceCurrent,
    getCurrentProjectId,
    codexAppApi,
    debugLog,
    errorDetail,
  });
  return {
    sendMessage: withRelationPathPreparation(async (...args) => {
      const [content, commandInstruction, options, begin] = args;
      if (!content.trim() || englishPrompts.guard()) return;
      if (options?._retryTurn && !options._retryTurn.current()) return;
      const sendStopGeneration = turnLifecycle.stopGenerationVersion();
      const turnCoordinator = turnRuntime.coordinator;
      const pendingCaptureWork = turnLifecycle.beforeSend(sendStopGeneration);
      if (
        pendingCaptureWork instanceof Promise
          ? !(await pendingCaptureWork)
          : !pendingCaptureWork
      ) {
        return;
      }
      const preflightDecision = prepareChatTurn({
        content,
        commandInstruction,
        options,
      });
      const preflight =
        preflightDecision instanceof Promise
          ? await preflightDecision
          : preflightDecision;
      if (
        !turnLifecycle.isStopGenerationCurrent(sendStopGeneration) ||
        !preflight
      )
        return;
      const {
        turnWorkspaceIdentity,
        activeSceneId,
        activeSessionId,
        chatScope,
        scopeAnchorId,
        threadFocusOverride,
        capturedRagEnabled,
        capturedMessages: visiblePrevMessages,
        initialMessages: prevMessages,
        replacementAssistantMessageId,
        agentModeForThisSend,
        turnAgentToolsSnapshot,
        effectiveSceneId,
        turnRoute,
        ragActive,
        useAgentPath,
        publicWebSearchPath,
        turnRouteAuthorityKey,
        // Web検索設定（ai.webSearch.* のドメイン制御と content cap）は public RAG
        // にだけ渡す。private Agent では常に null。
        webSearchConfigAtTurnStart: webSearchConfig,
        contextInputOverheadTokens,
        turnProjectId,
        preparationSeed,
        preparationSnapshot,
        sessionId,
        userMsg,
        assistantMsg,
        aiSettingsEarly,
        chatModelEarly,
        xprov,
      } = preflight;
      const finalizeStreamingDraft =
        turnLifecycle.createStreamingDraftFinalizer(assistantMsg.id);
      const turnRequest = createTurnRequest({
        requestId: crypto.randomUUID(),
        workspace: turnWorkspaceIdentity,
        projectId: turnProjectId,
        sceneId: effectiveSceneId,
        sessionId: activeSessionId,
        scope: chatScope,
        scopeAnchorId,
        routeAuthorityKey: turnRouteAuthorityKey,
      });
      const sendTurnId = turnRequest.requestId;
      const sendControl = createTurnControl({
        request: turnRequest,
        surface: useAgentPath ? "agent" : "chat",
        userMessageId: userMsg.id,
        assistantMessageId: assistantMsg.id,
        transport:
          turnRoute?.transport ??
          (turnRoute?.provider === "cli" ? "cli-exec" : "http"),
      });
      if (!turnCoordinator.claim(sendControl)) return;
      const pathSend = begin?.();
      // A turn that starts without a persisted session is allowed to adopt the
      // session it creates below. Any other session transition invalidates it.
      let turnSessionId = activeSessionId;
      let transportStarted = false;
      let observedResponseText = "";
      const captureTurn = turnLifecycle.createTurn(sendControl, turnRoute);
      turnRuntime.setStoppedStreamFinalizer(null);
      const isCurrentTurn = (): boolean =>
        turnCoordinator.isCurrent(sendControl);
      // A stale async result can retain one project ID after another source
      // has switched; compare all injected project projections each time.
      const capturedProjectIsCurrent = (): boolean =>
        isCapturedProjectCurrent(turnProjectId, ports);
      const capturedWorkspaceIsCurrent = (): boolean =>
        isCapturedWorkspaceCurrent(turnWorkspaceIdentity);
      const capturedBindingIsCurrent = (): boolean =>
        capturedWorkspaceIsCurrent() && capturedProjectIsCurrent();
      const capturedConversationIsCurrent = (): boolean =>
        isTurnConversationCurrent(get(), getCurrentProjectId, {
          ...preflight,
          turnSessionId,
        });
      const sendConditionIsCurrent = (): boolean =>
        isTurnSendConditionUnchanged(preflight, transportStarted);
      const capturedChatAuthorityIsCurrent = (): boolean =>
        capturedConversationIsCurrent() && sendConditionIsCurrent();
      let mastraTurnAdmitted = false;
      const capturedTurnAuthorityIsCurrent = (): boolean =>
        mastraTurnAdmitted && transportStarted
          ? !shouldAbortTurn()
          : capturedBindingIsCurrent() && capturedChatAuthorityIsCurrent();
      const commitAssistantReplacement = createAssistantReplacement({
        replacementMessageId: replacementAssistantMessageId,
        defaultMayReplace: capturedTurnAuthorityIsCurrent,
        deleteMessage: (messageId) => chatApi.deleteMessage(messageId),
        removeFromView: (messageId) =>
          set((state) => ({
            messages: state.messages.filter(
              (message) => message.id !== messageId,
            ),
          })),
        logFailure: (error) =>
          debugLog.error(
            "ChatStore",
            "regenerate replacement cleanup",
            errorDetail(error),
          ),
        notifyFailure: () => toast.error(i18next.t("chat.deleteMessageFailed")),
      });
      const mastraAuthorityLost = (): boolean =>
        turnRuntime.shouldAbortMastraTurn({
          explicitlyAborted: sendControl.aborted,
          isCurrentTurn: isCurrentTurn(),
          workspaceIsCurrent: capturedWorkspaceIsCurrent(),
          projectIsCurrent: capturedProjectIsCurrent(),
          chatPolicyAllows: !isAiFeatureBlockedByPolicy("chat"),
          licenseAllows: !isWriteRestrictedByLicense(),
          quiescenceAllowsMutation: canScheduleQuiescenceMutation(),
        });
      const shouldAbortTurn = (): boolean =>
        mastraTurnAdmitted && transportStarted
          ? mastraAuthorityLost()
          : sendControl.aborted ||
            !isCurrentTurn() ||
            (!transportStarted && !canScheduleQuiescenceMutation()) ||
            !capturedBindingIsCurrent() ||
            !capturedChatAuthorityIsCurrent() ||
            isAiFeatureBlockedByPolicy("chat") ||
            isWriteRestrictedByLicense();
      const assertTurnAuthority = (): void => {
        if (!transportStarted && options?._retryTurn?.current() === false)
          sendControl.aborted = true;
        if (shouldAbortTurn()) {
          blockIfPolicyOff("chat");
          blockIfUnlicensed();
          throw stopTurnForAuthorityChange(sendControl);
        }
      };
      const removeOwnedTurnMessages = (): void => {
        const currentState = get();
        const keepCapturedHuman =
          captureTurn.committed &&
          capturedBindingIsCurrent() &&
          currentState.activeSessionId ===
            captureTurn.submission?.chatSessionId &&
          currentState.chatScope === chatScope &&
          currentState.scopeAnchorId === scopeAnchorId &&
          currentState.activeSceneId === activeSceneId;
        set((state) => {
          const messages = state.messages.filter(
            (message) =>
              message.id !== assistantMsg.id &&
              (keepCapturedHuman || message.id !== userMsg.id),
          );
          if (
            keepCapturedHuman &&
            !messages.some((message) => message.id === userMsg.id)
          ) {
            messages.push(userMsg);
          }
          return {
            messages,
            streamingDraft:
              state.streamingDraft?.messageId === assistantMsg.id
                ? null
                : state.streamingDraft,
          };
        });
      };
      const cancelBeforeTransport = (): boolean => {
        if (!shouldAbortTurn()) return false;
        const ownedInvalidTurn = isCurrentTurn();
        if (ownedInvalidTurn) {
          turnCoordinator.abort(sendControl);
          if (!sendControl.preTransportAdmissionPending) {
            turnCoordinator.release(sendControl);
          }
        }
        removeOwnedTurnMessages();
        if (ownedInvalidTurn) set({ isStreaming: false });
        turnRuntime.clearActiveRouteIf(turnRoute);
        return true;
      };
      const failBeforeTransport = (error: unknown): void => {
        if (shouldAbortTurn()) {
          cancelBeforeTransport();
          return;
        }
        sendControl.aborted = true;
        removeOwnedTurnMessages();
        set({ isStreaming: false, error: turnErrorText(error) });
        turnRuntime.clearActiveRouteIf(turnRoute);
        turnCoordinator.release(sendControl, "failed");
      };
      const preserveFailedCaptureCancellation = (error: unknown): void =>
        captureTurn.preserveFailedCancellation(error, removeOwnedTurnMessages);
      // Guard concurrent sends before tokenizer initialization yields control.
      set({
        messages: [...visiblePrevMessages, userMsg, assistantMsg],
        streamingDraft: useAgentPath
          ? null
          : { messageId: assistantMsg.id, content: "" },
        isStreaming: true,
        error: null,
      });
      // Route + every mutable context input are fixed before this first await.
      try {
        await ensureTokenizer();
      } catch (error) {
        if (isCurrentTurn()) {
          set({
            messages: visiblePrevMessages,
            streamingDraft: null,
            isStreaming: false,
            error: turnErrorText(error),
          });
          turnCoordinator.release(sendControl, "failed");
        } else {
          cancelBeforeTransport();
        }
        return;
      }
      if (cancelBeforeTransport()) return;
      turnRuntime.setActiveRoute(turnRoute);

      // Capture an owned scene Human before any protected-session read.
      const captureRouteEligible = turnLifecycle.captureRouteIsEligible({
        turnRoute,
        aiSettingsEarly,
        chatScope,
        effectiveSceneId,
        activeSceneId,
        scopeAnchorId,
        threadFocusOverride,
        useAgentPath,
        capturedRagEnabled,
        ragActive,
        publicWebSearchPath,
        commandInstruction,
        options,
      });
      const captureEligible = captureRouteEligible && Boolean(activeSessionId);
      if (captureEligible) {
        const submission: CaptureCurrentChatInputSubmission = {
          submissionId: sendTurnId,
          messageId: userMsg.id,
          chatSessionId: activeSessionId!,
          sceneId: effectiveSceneId!,
          content: userMsg.content,
          createdAt: userMsg.createdAt,
        };
        const mayContinue = await captureTurn.capture(
          submission,
          turnProjectId,
          {
            cancelBeforeTransport,
            failBeforeTransport,
            preserveFailedCaptureCancellation,
            onAccepted: options?._onAccepted,
            onSaved: options?._retryTurn?.saved,
          },
        );
        if (!mayContinue) return;
      }

      // Validate persisted ownership before reading session-scoped pins or summaries.
      if (turnSessionId) {
        try {
          const persistedSession = await chatApi.getSessionForProject(
            turnSessionId,
            turnProjectId,
          );
          if (!persistedSession) {
            throw new Error("chat session project mismatch");
          }
        } catch (error) {
          failBeforeTransport(error);
          return;
        }
        if (cancelBeforeTransport()) return;
      }

      // -----------------------------------------------------------------------
      // セッションが未作成の場合は自動作成 (P0-2)
      // -----------------------------------------------------------------------
      let sessionIdForPersist = activeSessionId;
      if (!sessionIdForPersist) {
        const { nodeId, codexAnchorId, snippetAnchorId } =
          resolveScopeSessionKey(chatScope, effectiveSceneId, scopeAnchorId);
        try {
          const bindCreatedSession = options?.relationPath
            ? pathSend?.bindCreatedSession
            : capturePendingRelationPathBinding();
          const session = await createSessionForCurrentRuntime(
            turnProjectId,
            "New session",
            nodeId === null ? undefined : nodeId,
            codexAnchorId,
            snippetAnchorId,
          );
          if (cancelBeforeTransport()) return;
          if (session.projectId !== turnProjectId) {
            throw new Error("chat session project mismatch");
          }
          sessionIdForPersist = session.id;
          turnSessionId = session.id;
          sendControl.sessionId = session.id;
          if (turnWorkspaceIdentity)
            bindCreatedSession?.(session.id, {
              workspacePath: turnWorkspaceIdentity.path,
              workspaceOpenRevision: turnWorkspaceIdentity.openRevision,
              projectId: turnProjectId,
              chatScope,
              activeSceneId,
              scopeAnchorId,
              sessionId: null,
            });
          set((state) => ({
            sessions: [session, ...state.sessions],
            activeSessionId: session.id,
            messages: state.messages.map((m) => ({
              ...m,
              sessionId: session.id,
            })),
          }));
        } catch (e) {
          debugLog.error("ChatStore", "auto-create session", errorDetail(e));
          failBeforeTransport(e);
          return;
        }
      }
      if (cancelBeforeTransport()) return;
      const mastraTurnAttempt = useAgentPath
        ? await turnRuntime.tryMastraTurn({
            turnId: sendTurnId,
            provider: turnRoute?.provider,
            chatSessionId: sessionIdForPersist,
            projectId: turnProjectId,
            activeSceneId,
            tools: turnAgentToolsSnapshot,
            userMessage: userMsg,
            toolProtocol: turnRoute?.toolProtocol,
            publicWebSearch: publicWebSearchPath,
            cancelBeforeTransport,
          })
        : null;
      mastraTurnAdmitted = Boolean(mastraTurnAttempt);
      const agentRun = createTurnAgentRun({
        agentPath: useAgentPath && !publicWebSearchPath,
        operationId: sendTurnId,
        projectId: turnProjectId,
        chatSessionId: sessionIdForPersist,
        preflight,
        commandInstruction,
        workspacePath: turnWorkspaceIdentity?.path,
      });
      const authorStop = createAuthorStopToolRecords(sendControl, {
        savesStoppedTools: () => !mastraTurnAdmitted,
        keepsAfterStopAllowed: () =>
          !isAiFeatureBlockedByPolicy("chat") && !isWriteRestrictedByLicense(),
      });
      // Scope changes clear the live session list while the captured turn still
      // owns its persisted session and may need to finish its first title.
      const recovery = createTurnRecovery({
        authorStop,
        runtime: turnRuntime,
        turnId: sendTurnId,
        workspaceIdentity: turnWorkspaceIdentity,
        projectId: turnProjectId,
        userMessage: userMsg,
        content,
        chatApi,
        get,
        set,
        getSessionId: () => sessionIdForPersist,
        isCapturedWorkspaceCurrent: capturedWorkspaceIsCurrent,
        isCapturedProjectCurrent: capturedProjectIsCurrent,
        isCurrentTurn,
        isAborted: () => sendControl.aborted,
        transportStarted: () => transportStarted,
        isAgentPath: useAgentPath,
        transport: sendControl.transport,
        chatScope,
        scopeAnchorId,
        options,
        assistantMessage: assistantMsg,
        agentRun,
        getObservedResponseText: () => observedResponseText,
        model: chatModelEarly,
        routeModel: turnRoute?.model,
        isAiFeatureBlockedByPolicy,
        isWriteRestrictedByLicense,
        chatFailure,
        aiFailureToastText,
        toast,
        i18next,
        debugLog,
        errorDetail,
      });
      const persistCompletedTurn = recovery.persistCompletedTurn;
      const preserveFailedAnchoredTurn = recovery.preserveFailedAnchoredTurn;
      const hasManualSessionTitleInStore =
        recovery.hasManualSessionTitleInStore;
      const hasManualSessionTitle = recovery.hasManualSessionTitle;
      const titleEligibleAtTurnStart =
        get().sessions.find((session) => session.id === sessionIdForPersist)
          ?.titleManual === 0;
      // -----------------------------------------------------------------------
      // Agent mode path — tool-use loop
      //
      // 通常モードと同じ application preparation port 経由で
      // L1〜L4（自動検出 Codex の summary + Spotlight された Codex/Snippet の content）
      // を注入する。Agent はその上で必要に応じて search_codex / get_codex_entry を
      // 叩いて未注入エントリの探索や詳細深掘りを行う、という階層的アクセス前提。
      // -----------------------------------------------------------------------
      if (useAgentPath) {
        let systemPromptForAgent = "";
        let sentSystemPromptForAgent = "";
        let sentAgentContextLayers: LayerBreakdown[] = [];
        let sentAgentContextTokenCount: number | null = null;
        let currentAgentModel = "";
        const assistantRow = createAssistantRowReservation({
          chatApi,
          getSessionId: () => sessionIdForPersist,
          message: assistantMsg,
          getMessages: () => get().messages,
          assertCurrent: assertTurnAuthority,
          writeGuards: [capturedWorkspaceIsCurrent, capturedProjectIsCurrent],
          onAbandoned: () => agentRun?.abandoned(sendControl.stopCause),
          debugLog,
          errorDetail,
        });
        const canFinalizeStoppedAgentTurn = (): boolean =>
          sendControl.aborted &&
          isCurrentTurn() &&
          transportStarted &&
          (!mastraTurnAdmitted || capturedBindingIsCurrent());
        // 送信の条件（モデルや接続先）だけが途中で変わった回。次の送信と tool は
        // shouldAbortTurn が止め続ける。受け取った分は、同じ会話で AI の利用が
        // 許されている間は保存する。Mastra の回は自分の判定のまま。
        const mayStoreReceivedTurn = (): boolean =>
          !mastraTurnAdmitted &&
          transportStarted &&
          !sendControl.aborted &&
          isCurrentTurn() &&
          canScheduleQuiescenceMutation() &&
          capturedBindingIsCurrent() &&
          capturedConversationIsCurrent() &&
          !isAiFeatureBlockedByPolicy("chat") &&
          !isWriteRestrictedByLicense();
        // 条件が変わった回は、全部届いたときだけ置き換える（設定を戻しても同じ）。
        let replaceAfterConditionChange: boolean | undefined;
        const commitAgentReplacement = (): Promise<void> =>
          commitAssistantReplacement(() =>
            replaceAfterConditionChange === undefined
              ? capturedTurnAuthorityIsCurrent()
              : replaceAfterConditionChange && mayStoreReceivedTurn(),
          );
        const finalizeStoppedAgentTurnAfterTransport = (): Promise<boolean> =>
          recovery.finalizeStoppedAgentTurnAfterTransport({
            agentRun,
            getStopCause: () => sendControl.stopCause,
            // 保存を始めた後の失敗では、停止の扱いで保存し直さない。
            canFinalize: () =>
              canFinalizeStoppedAgentTurn() ||
              (sendControl.phase !== "persisting" && mayStoreReceivedTurn()),
            get,
            set,
            assistantMessageId: assistantMsg.id,
            getSessionId: () => sessionIdForPersist,
            options,
            userMessage: userMsg,
            content,
            getPromptSnapshot: () => sentSystemPromptForAgent,
            getSystemPrompt: () => systemPromptForAgent,
            getLayers: () => sentAgentContextLayers,
            getTokenCount: () => sentAgentContextTokenCount,
            getModel: () => currentAgentModel,
            route: turnRoute,
            chatApi,
            assistantRow,
            persistCompletedTurn,
            commitAssistantReplacement: commitAgentReplacement,
            turnCoordinator,
            sendControl,
            debugLog,
            errorDetail,
          });
        try {
          if (await mastraTurnAttempt?.preflight) return;
          const projectCtx = await fetchRequiredProjectContext(turnProjectId);
          if (cancelBeforeTransport()) return;

          const projectCtxLang = projectCtx?.language ?? "ja";
          let agentMessages = publicWebSearchPath ? [] : prevMessages;
          if (sessionIdForPersist && !publicWebSearchPath) {
            const agentApiVariant = turnRoute
              ? turnRoute.apiVariant
              : xprov
                ? xprov.variant
                : getChatApiVariant(chatModelEarly);
            const fallbackCaps = resolveModelCapabilities(
              chatModelEarly,
              aiSettingsEarly,
              agentApiVariant,
            );
            const contextWindow =
              turnRoute?.contextWindow ?? fallbackCaps.contextWindow;
            const maxOutputTokens =
              turnRoute?.capabilities.maxOutputTokens ??
              fallbackCaps.maxOutputTokens;
            const budgets = allocateLayerBudgets(contextWindow, {
              maxOutputTokens,
              responseReservationTokens:
                turnRoute?.outputBudget.responseReservationTokens,
            });
            agentMessages = await maybeRunSummarization(
              sessionIdForPersist,
              turnProjectId,
              sendTurnId,
              prevMessages,
              mastraTurnAttempt?.skip() ? Number.POSITIVE_INFINITY : budgets.l5,
              projectCtxLang,
              set,
              () => !shouldAbortTurn(),
            );
            if (cancelBeforeTransport()) return;
          }
          const summarizedAgentHistory = sendableHistory(agentMessages).filter(
            (message) =>
              message.id !== userMsg.id &&
              message.id !== assistantMsg.id &&
              !message.isSummarized,
          );
          const mentions = agentRun?.captureMentions(options) ?? options;
          const prepared = await get().refreshContextLayers({
            purpose: "send",
            conversationMessages: [...summarizedAgentHistory, userMsg],
            outgoingUserMessage: content,
            commandInstruction,
            mentionedSceneIds: mentions?.mentionedSceneIds,
            mentionedCodexIds: mentions?.mentionedCodexIds,
            agentModeOverride: useAgentPath,
            turnRoute: turnRoute ?? undefined,
            privacy: publicWebSearchPath ? "public-web" : "private",
            ragActiveOverride: ragActive,
            inputOverheadTokens: contextInputOverheadTokens,
            preparationSeed,
            preparationSnapshot,
            trackRecallPromote: true,
            isAuthorized: () => !shouldAbortTurn(),
            strict: true,
          });
          if (cancelBeforeTransport()) return;
          agentRun?.captureInjection(prepared?.injectionExposure);
          systemPromptForAgent = prepared?.prompt ?? "";
          const systemCacheSegmentsForAgent = prepared?.cacheSegments;
          const systemVolatileTailForAgent = prepared?.volatileTail;
          sentAgentContextLayers = (prepared?.layers ?? []).map((layer) => ({
            ...layer,
          }));
          sentAgentContextTokenCount = prepared?.totalTokens ?? null;
          const fullyInjectedIds = new Set(prepared?.fullyInjectedIds ?? []);
          const agentMsgs = buildAgentPayloadMessages({
            systemPrompt: systemPromptForAgent,
            history: summarizedAgentHistory,
            content,
          });
          // Token budget + thinking params
          const aiSettings = useAiSettingsStore.getState().settings;
          // チャットパネルで一時選択したモデル(あれば)。role 未設定時に既定より優先する。
          const chatModelOverride =
            useAiSettingsStore.getState().chatModelOverride;
          // agent ロールの override を実モデルとして解決し、API variant / トークン予算 /
          // thinking パラメータ / usage 記録を全て実モデルから導出する。これにより
          // send_agent_message に渡す override（resolveModelForPath / 一時モデル）と
          // thinking 等が一致する（未設定なら既定モデル = byte-identical）。
          // agent ロールの横断割り当て（別プロバイダ/別エンドポイント）。chat_agent_main /
          // agent_research_subagent は同一 "agent" ロールなので、ここで解決した
          // provider/endpoint/variant をサブエージェント送信にも流用する。
          const agentRole = resolveRolePathConfig(
            "chat_agent_main",
            undefined,
            aiSettings?.provider,
          );
          const currentModel =
            turnRoute?.model ??
            (xprov
              ? xprov.model
              : (agentRole?.model ??
                chatModelOverride ??
                aiSettings?.model ??
                ""));
          currentAgentModel = currentModel;
          const currentProvider =
            turnRoute?.provider ??
            xprov?.provider ??
            agentRole?.provider ??
            aiSettings?.provider ??
            "unknown";
          const agentUsageRoute = turnRoute
            ? snapshotInputTokenRoute(turnRoute)
            : null;
          const tokenEstimatorFamily = getTokenEstimatorFamily();
          // The prepared context is the immutable payload for this turn. The
          // live store publication may be suppressed when authority changes
          // while preparation is awaiting I/O, so telemetry must never read
          // the mutable UI projection here.
          const agentContextPlanDigest = prepared?.contextPlan?.digest ?? null;
          const agentApiVariant = turnRoute
            ? turnRoute.apiVariant
            : xprov
              ? xprov.variant
              : agentRole?.provider
                ? agentRole.variant
                : getChatApiVariant(currentModel);
          const effectiveContextWindow =
            turnRoute?.contextWindow ??
            resolveModelCapabilities(currentModel, aiSettings, agentApiVariant)
              .contextWindow;
          const tokenBudget = getToolTokenBudgetForContext(
            effectiveContextWindow,
          );
          // model-aware なツール呼び出し上限。大窓モデルほど多段探索を許す。
          const maxToolCalls = getAgentToolCallBudgetForContext(
            effectiveContextWindow,
          );
          // run_research（サブエージェント）の 1 ターンあたり呼び出し上限。
          // 各サブエージェントは独立したループ（高コスト）なので、親予算とは別枠で
          // 厳しめに絞る。各呼び出しは maxToolCalls も 1 消費する。
          let parentAuditExecutionId: string | null = null;
          const agentThinkingParams =
            turnRoute?.thinking ??
            buildThinkingParams(
              currentModel,
              getEffortForTask("agent"),
              "summarized",
              aiSettings?.thinkingEnabled ?? true,
              aiSettings,
              agentApiVariant,
              aiSettings?.reasoningEffortOverride ?? undefined,
            );
          // Accumulate tool calls for live metadata update
          const accToolCalls: ToolCallRecord[] = [];
          // 短絡: get_codex_entry が「事前に full body + custom details +
          // aliases が注入されているエントリ」に対して呼ばれた場合は、
          // executor (DB アクセス) を呼ばずスタブを返す。LLM はプロンプト
          // 指示に従わず再 fetch しがちなため、ランタイム側で受け止める。
          const agentControl = englishPrompts.agentControl(
            projectCtx?.language ?? "ja",
          );
          const toolContext = createChatTurnToolContext({
            executeTool,
            executeReadOnlyTool,
            enabled: agentModeForThisSend,
            projectId: turnProjectId,
            workspacePath: turnWorkspaceIdentity?.path ?? null,
            sceneOrigin: { activeSceneId, effectiveSceneId },
            tokenBudget,
            shouldAbortTurn,
            toolAssertCurrent: "stop-only",
            assertTurnAuthority,
          });
          const runResearchSubagent = createChatResearchSubagentHandler({
            set,
            sendAgentMessage: chatApi.sendAgentMessage,
            research: toolContext.research,
            recordAiUsage,
            assertTurnAuthority,
            isCurrentTurn,
            shouldAbortTurn,
            signal: sendControl.abortController.signal,
            getParentAuditExecutionId: () => parentAuditExecutionId,
            resolveTransportOverride: () =>
              resolveResearchTransportOverride(
                turnRoute,
                xprov,
                agentRole,
                aiSettings?.provider,
                resolveModelForPath,
              ),
            turnRoute,
            turnProjectId,
            operationId: sendTurnId,
            assistantMessageId: assistantMsg.id,
            projectLanguage: projectCtxLang,
            model: currentModel,
            provider: currentProvider,
            usageRoute: agentUsageRoute,
            tokenEstimatorFamily,
            apiVariant: agentApiVariant,
            thinkingParams: agentThinkingParams,
            tokenBudget,
            parentMaxToolCalls: maxToolCalls,
            systemPrompt: agentControl.researchSubagentSystem,
            limitMessage: agentControl.researchLimitMessage,
          });
          const handleAskUserTool = createAskUserToolHandler({
            set,
            runtime: userQuestionRuntime,
            getSessionId: () => sessionIdForPersist ?? activeSessionId,
            dismissNote: agentControl.userDismissMessage,
            checkpoint: agentRun?.checkpoint,
          });
          const guardedExecuteTool = createGuardedExecuteTool({
            executeTool: toolContext.executeTool,
            assertTurnAuthority,
            handleAskUserTool,
            runResearchSubagent,
            beforeExecute: (name, toolCallId, authorized) =>
              assistantRow.before(name, toolCallId, authorized),
            fullyInjectedIds,
            chatMessageId: assistantMsg.id,
            approval: {
              projectId: turnProjectId,
              getConversationId: () => sessionIdForPersist ?? activeSessionId,
              getExecutionId: () => parentAuditExecutionId,
              getSignal: () => sendControl.abortController.signal,
              abortTurn: (why) => void turnCoordinator.abort(sendControl, why),
            },
          });
          // client tool は private Agent だけ。Public RAG は tools=[] の Web 検索のみ。
          const agentTools = agentModeForThisSend ? turnAgentToolsSnapshot : [];
          let parentInputTokenDrift = createInputTokenDriftTotals();
          const agentTextBatcher = createAgentTextBatcher((text) => {
            if (!isCurrentTurn() || authorStop.dropsPendingText()) return;
            set((s) => {
              const msgs = [...s.messages];
              const index = msgs.findIndex(
                (message) => message.id === assistantMsg.id,
              );
              const assistant = index >= 0 ? msgs[index] : undefined;
              if (assistant?.role === "assistant") {
                msgs[index] = {
                  ...assistant,
                  content: assistant.content + text,
                };
              }
              return { messages: msgs };
            });
          });
          let agentLoopResult!: Awaited<ReturnType<typeof runAgentLoop>>;
          let outputTruncatedForContinuation: boolean | undefined;
          try {
            const mastraResult = mastraTurnAttempt
              ? await mastraTurnAttempt.run({
                  turnId: sendTurnId,
                  chatSessionId: sessionIdForPersist,
                  projectId: turnProjectId,
                  currentSceneId: effectiveSceneId,
                  chatMessageId: assistantMsg.id,
                  assistantMessage: assistantMsg,
                  messages: agentMsgs,
                  route: turnRoute,
                  systemCacheSegments: systemCacheSegmentsForAgent ?? null,
                  systemVolatileTail: systemVolatileTailForAgent ?? null,
                  fullyInjectedIds,
                  tokenBudget,
                  maxToolCalls,
                  contextWindow: effectiveContextWindow,
                  language: projectCtxLang === "en" ? "en" : "ja",
                  callLimitMessage: agentControl.callLimitMessage,
                  tokenBudgetMessage: agentControl.tokenBudgetMessage,
                  userQuestionLimitMessage:
                    agentControl.userQuestionLimitMessage,
                  fallbackSystem: systemPromptForAgent,
                  tools: agentTools,
                  set,
                  userQuestionRuntime,
                  dismissNote: agentControl.userDismissMessage,
                  assertAuthority: assertTurnAuthority,
                  signal: sendControl.abortController.signal,
                  subscribeChat: ports.subscribe,
                  bindingIsCurrent: capturedBindingIsCurrent,
                  checkRunningAuthority: () => {
                    if (mastraAuthorityLost())
                      turnCoordinator.abort(sendControl);
                  },
                  isCurrentTurn,
                  isAborted: () => sendControl.aborted,
                  isAuthorStopRequested: () =>
                    sendControl.authorStopRequested === true,
                  onSendAccepted: () => {
                    transportStarted = true;
                    sendControl.transportStarted = true;
                    sentSystemPromptForAgent = systemPromptForAgent;
                    captureTurn.notifyAccepted(options?._onAccepted);
                  },
                  onResponseText: (text) => {
                    observedResponseText = text;
                    assistantRow.observeText(text);
                  },
                  routeAuthorityKey: turnRouteAuthorityKey,
                  updateContextUsage: (usage) => {
                    sentAgentContextTokenCount = usage.inputTokens;
                  },
                  cancelBeforeTransport,
                  onLegacyFallback: () => {
                    mastraTurnAdmitted = false;
                  },
                  transitionAgentRunning: () =>
                    turnCoordinator.transition(sendControl, "agent-running"),
                })
              : null;
            if (mastraResult?.kind === "cancelled") return;
            if (mastraResult?.kind === "completed") {
              agentLoopResult = mastraResult.result;
              outputTruncatedForContinuation =
                mastraResult.outputTruncatedForContinuation;
            } else {
              const executeWithUiLimit =
                withUiOperationLimit(guardedExecuteTool);
              agentLoopResult = await runAgentLoop({
                messages: agentMsgs,
                tools: agentTools,
                tokenBudget,
                maxToolCalls,
                shouldAbort: shouldAbortTurn,
                keepsAfterStop: authorStop.keepsAfterStop,
                callLimitMessage: agentControl.callLimitMessage,
                tokenBudgetMessage: agentControl.tokenBudgetMessage,
                userQuestionLimitMessage: agentControl.userQuestionLimitMessage,
                sendToLLM: createAgentSendToLLM({
                  turnRoute,
                  xprov,
                  agentRole,
                  chatModelOverride,
                  turnProjectId,
                  sendTurnId,
                  assistantMessageId: assistantMsg.id,
                  agentThinkingParams,
                  systemCacheSegmentsForAgent,
                  agentApiVariant,
                  webSearchConfig,
                  systemVolatileTailForAgent,
                  currentProvider,
                  chatApi,
                  getSystemPrompt: () => systemPromptForAgent,
                  assertTurnAuthority,
                  retirePriorCapture: () =>
                    captureTurn.retirePriorCapture(sessionIdForPersist),
                  cancelBeforeTransport,
                  setSentSystemPrompt: (prompt) => {
                    sentSystemPromptForAgent = prompt;
                  },
                  setSentContextTokenCount: (count) => {
                    sentAgentContextTokenCount = count;
                  },
                  set,
                  notifyAccepted: () =>
                    captureTurn.notifyAccepted(options?._onAccepted),
                  transitionToAgentRunning: () =>
                    turnCoordinator.transition(sendControl, "agent-running"),
                  markTransportStarted: () => {
                    transportStarted = true;
                    sendControl.transportStarted = true;
                  },
                  startAgentRun: agentRun?.startFor(tokenBudget, maxToolCalls),
                  canScheduleQuiescenceMutation,
                  shouldAbortTurn,
                  getParentAuditExecutionId: () => parentAuditExecutionId,
                  getSignal: () => sendControl.abortController.signal,
                  setParentAuditExecutionId: (id) => {
                    parentAuditExecutionId = id;
                  },
                  getParentInputTokenDrift: () => parentInputTokenDrift,
                  setParentInputTokenDrift: (totals) => {
                    parentInputTokenDrift = totals;
                  },
                }),
                executeTool: executeWithUiLimit,
                onCheckpoint: agentRun?.checkpointFor(
                  runResearchSubagent,
                  executeWithUiLimit,
                  toolContext,
                ),
                onProgress: (progress) => {
                  if (isCurrentTurn() && !sendControl.aborted) {
                    set({ agentProgress: progress });
                  }
                },
                onToolComplete: (record, succeededAfterStop) => {
                  toolContext.attachUsedIds(record);
                  if (
                    !isCurrentTurn() ||
                    authorStop.dropsToolCompletion(succeededAfterStop)
                  )
                    return;
                  authorStop.noteCompletion(record, succeededAfterStop);
                  accToolCalls.push(record);
                  recovery.publishToolCalls(assistantMsg.id, accToolCalls);
                },
                onTextChunk: (text) => {
                  assistantRow.observeText(text);
                  if (!isCurrentTurn() || sendControl.aborted) return;
                  agentTextBatcher.push(text);
                },
              });
            }
          } finally {
            agentTextBatcher.flush();
            agentTextBatcher.dispose();
          }
          const {
            toolCallRecords,
            finalThinkingBlocks,
            citations,
            cost,
            tokensIn: agentTokensIn,
            tokensOut: agentTokensOut,
            outputTruncated,
          } = agentLoopResult;

          const stoppedAgentTurnCanFinalize = canFinalizeStoppedAgentTurn();
          if (stoppedAgentTurnCanFinalize && agentRun?.recorded()) {
            await finalizeStoppedAgentTurnAfterTransport();
            return;
          }
          const sendConditionLost =
            !stoppedAgentTurnCanFinalize && shouldAbortTurn();
          if (sendConditionLost && !mayStoreReceivedTurn()) {
            debugLog.warn(
              "ChatStore",
              `Agent completion lost turn authority: aborted=${sendControl.aborted} current=${isCurrentTurn()} transport=${transportStarted} workspace=${capturedWorkspaceIsCurrent()} project=${capturedProjectIsCurrent()} chat=${capturedChatAuthorityIsCurrent()}`,
            );
            return await assistantRow.settleAbandoned(currentAgentModel);
          }
          replaceAfterConditionChange = sendConditionLost
            ? agentLoopResult.stoppedReason !== "aborted"
            : undefined;

          const reason = agentContinuationReason(
            {
              outputTruncated:
                outputTruncatedForContinuation ?? outputTruncated,
              stoppedReason: agentLoopResult.stoppedReason,
            },
            agentModeForThisSend &&
              !stoppedAgentTurnCanFinalize &&
              !sendConditionLost,
          );
          if (reason) {
            set({
              agentContinuation: { sessionId: sessionIdForPersist, reason },
            });
          }

          // 引用の事後検証: 不正 URL を排除 + 本文中の裏付けなし URL を検出。
          const safeCitations = sanitizeCitations(citations);
          const answerForCheck =
            get().messages.find((message) => message.id === assistantMsg.id)
              ?.content ?? "";
          const unbackedUrls = findUnbackedUrls(answerForCheck, safeCitations);
          if (unbackedUrls.length > 0) {
            debugLog.warn(
              "ChatStore",
              "RAG: 引用に裏付けのない URL を検出",
              unbackedUrls.join(", "),
            );
          }

          // tool_calls / thinking / 引用 / コストをまとめた最終 metadata。
          // in-memory メッセージ (UI 即時表示) と DB 永続化で共有する。
          const finalAgentMetadata = JSON.stringify({
            tool_calls: toolCallRecords,
            // 条件の変化で loop が途中で止まった回は、停止した回と同じ印で残す。
            ...(stoppedAgentTurnCanFinalize ||
            (sendConditionLost && agentLoopResult.stoppedReason === "aborted")
              ? { stopped: true }
              : {}),
            ...(outputTruncated ? { output_truncated: true } : {}),
            ...(finalThinkingBlocks.length > 0
              ? { thinking_blocks: finalThinkingBlocks }
              : {}),
            ...(safeCitations.length > 0 ? { citations: safeCitations } : {}),
            ...(cost != null ? { cost } : {}),
          });
          set((s) => {
            const msgs = [...s.messages];
            const index = msgs.findIndex(
              (message) => message.id === assistantMsg.id,
            );
            const assistant = index >= 0 ? msgs[index] : undefined;
            if (assistant?.role === "assistant") {
              msgs[index] = { ...assistant, metadata: finalAgentMetadata };
            }
            return { messages: msgs };
          });

          // Persist
          turnCoordinator.transition(sendControl, "persisting");
          const userMetadata =
            options?.mentionedSceneIds && options.mentionedSceneIds.length > 0
              ? JSON.stringify({
                  mentioned_scene_ids: options.mentionedSceneIds,
                })
              : undefined;
          const lastMsg = get().messages.find(
            (message) => message.id === assistantMsg.id,
          );
          // 実際に使用したモデル（xprov / agent ロール / chat 一時 override）を
          // 完了payloadへ固定し、retryでも同じID・同じ値を使用する。
          const agentModel = currentModel || undefined;
          const assistantForPersistence =
            mastraTurnAdmitted &&
            transportStarted &&
            !stoppedAgentTurnCanFinalize
              ? (mastraTurnAttempt?.recoverAssistant(
                  lastMsg,
                  agentLoopResult.finalText ||
                    (outputTruncated ? "" : undefined),
                  agentModel,
                  finalAgentMetadata,
                ) ?? lastMsg)
              : lastMsg;
          // 表示先から消えた返信は保存用に復元する。
          // 使用量と題名の確定には、従来どおり表示中の行を使う。
          await recovery.persistAgentTurn({
            terminalWord: agentRun?.terminalWordForLoop(
              agentLoopResult,
              sendControl,
            ),
            sessionId: sessionIdForPersist,
            userMetadata,
            promptSnapshot: sentSystemPromptForAgent || systemPromptForAgent,
            layers: sentAgentContextLayers,
            totalTokens: sentAgentContextTokenCount,
            model: currentModel || null,
            route: turnRoute,
            assistantRow,
            lastMessage: assistantForPersistence,
            agentModel,
            agentTokensIn,
            agentTokensOut,
            metadata: finalAgentMetadata,
            hasMastraToolCalls:
              mastraTurnAdmitted && toolCallRecords.length > 0,
            outputTruncated,
            commitAssistantReplacement: commitAgentReplacement,
            finalize: async () =>
              recovery.finalizeAgentTurn({
                // 条件が変わった回は、題の自動生成を新しい接続先へ送らない。
                // 保存の間に条件が変わった場合も送らない（Mastra は自分の判定）。
                generateTitle:
                  !sendConditionLost &&
                  (mastraTurnAdmitted || sendConditionIsCurrent()),
                sessionId: sessionIdForPersist,
                lastMessage: lastMsg,
                previousMessages: prevMessages,
                content,
                model: agentModel,
                provider: currentProvider,
                tokensIn: agentTokensIn,
                tokensOut: agentTokensOut,
                cacheTotals: parentInputTokenDrift,
                cost,
                messageId: assistantMsg.id,
                usageRoute: agentUsageRoute,
                estimatorFamily: tokenEstimatorFamily,
                language: projectCtxLang,
                contextPlanDigest: agentContextPlanDigest,
                titleLanguage: projectCtx?.language ?? "ja",
              }),
          });
        } catch (caught) {
          let e: unknown = caught;
          if (
            e instanceof ChatTurnPersistenceError &&
            !canScheduleQuiescenceMutation()
          ) {
            throw e;
          }
          if (
            shouldAbortTurn() &&
            !(agentRun?.recorded() && sendControl.phase === "persisting")
          ) {
            try {
              if (await finalizeStoppedAgentTurnAfterTransport()) {
                return;
              }
            } catch (error) {
              e = error;
              if (
                e instanceof ChatTurnPersistenceError &&
                !canScheduleQuiescenceMutation()
              ) {
                throw e;
              }
            }
            if (!(e instanceof ChatTurnPersistenceError)) {
              await assistantRow.settleAbandoned(currentAgentModel);
              cancelBeforeTransport();
              return;
            }
          }
          const { msg, fixed, kind } = chatFailure(e);
          if (!transportStarted) removeOwnedTurnMessages();
          await assistantRow.finalizeAfterFailure(
            e,
            msg,
            currentAgentModel,
            agentRun,
          );
          if (kind === "context") toast.error(msg);
          else if (kind === "auth") {
            toast.error(i18next.t("chat.invalidApiKey"));
          } else if (kind === "network") {
            toast.error(i18next.t("chat.networkError"));
          } else {
            toast.error(fixed ?? aiFailureToastText("chat.agentFailed", msg));
          }
          const failedContextWindowUsage = contextWindowUsageFromError(e);
          set({
            error: fixed ?? msg,
            ...(failedContextWindowUsage
              ? {
                  contextTokenCount: failedContextWindowUsage.inputTokens,
                  contextWindowUsage: failedContextWindowUsage,
                  contextWindowSize: failedContextWindowUsage.contextWindow,
                  contextModel: turnRoute?.model ?? null,
                  contextProvider: turnRoute?.provider ?? null,
                  contextRouteAuthorityKey:
                    resolvedChatTurnRouteAuthorityKey(turnRoute),
                }
              : {}),
          });
        } finally {
          // Preparation may stop before run() owns the attempt's cleanup.
          mastraTurnAttempt?.release();
          // 例外で抜けた場合も含め、回答待ちの ask_user を確実に解決して
          // awaiting 中のループ Promise をリークさせない。中断フラグもリセット。
          if (isCurrentTurn()) {
            get()._cancelPendingUserQuestion();
            turnRuntime.clearActiveRouteIf(turnRoute);
            turnCoordinator.release(sendControl);
            set({
              isStreaming: false,
              agentProgress: null,
              subAgentProgress: null,
            });
          } else {
            turnCoordinator.release(sendControl);
          }
          if (agentRun) await agentRun.closeUnconfirmed(sendControl.stopCause);
        }
        return;
      }

      // -----------------------------------------------------------------------
      // Normal mode path (existing)
      // -----------------------------------------------------------------------
      const cliInput = turnLifecycle.createCliInputRecovery(
        sendControl,
        options,
      );
      let retry: ReturnType<typeof ports.retry.reserve> | undefined;
      const reserveRetry = () =>
        (retry ??= ports.retry.reserve(
          sendControl,
          content,
          commandInstruction,
          options,
        ));
      try {
        const projectCtx = await fetchRequiredProjectContext(turnProjectId);
        if (cancelBeforeTransport()) return;

        const {
          aiSettings,
          chatModelOverride,
          convRole,
          chatModel,
          chatProvider,
          chatUsageRoute,
          tokenEstimatorFamily,
          chatApiVariant,
          budgets,
        } = resolveConversationTurnModelAndBudget({
          useAiSettingsStore,
          resolveRolePathConfig,
          getChatApiVariant,
          turnRoute,
          xprov,
        });

        let currentMessages = prevMessages;
        if (sessionIdForPersist) {
          currentMessages = await maybeRunSummarization(
            sessionIdForPersist,
            turnProjectId,
            sendTurnId,
            prevMessages,
            budgets.l5,
            projectCtx?.language ?? "ja",
            set,
            () => !shouldAbortTurn(),
          );
          if (cancelBeforeTransport()) return;
        }
        // Summarization publishes its result through the live store, which also
        // contains this turn's optimistic user/assistant pair. Keep a single
        // explicit pre-turn projection for App Server bootstrap and revision
        // hashing so the current user message is never imported and sent twice.
        const priorHistoryMessages = sendableHistory(currentMessages).filter(
          (message) =>
            message.id !== userMsg.id && message.id !== assistantMsg.id,
        );

        // APIペイロードを構築（要約済みメッセージを除外）
        const messagesForApi: ChatMessage[] = [
          ...priorHistoryMessages.filter((message) => !message.isSummarized),
          userMsg,
        ];

        let systemCacheSegments: string[] | undefined;
        let systemVolatileTail: string | undefined;
        // 過去メッセージのプロンプト確認用: このターンで実際に送った system
        // プロンプトを退避し、persist 時に userMsg.id へひも付けて保存する。
        // 空 = この経路では system メッセージを送らなかった (スナップショット不要)。
        let sentSystemPrompt = "";
        let sentContextLayers: LayerBreakdown[] = [];
        let sentContextTokenCount: number | null = null;

        if (cancelBeforeTransport()) return;
        const prepared = await get().refreshContextLayers({
          purpose: "send",
          conversationMessages: messagesForApi,
          outgoingUserMessage: content,
          commandInstruction,
          mentionedSceneIds: options?.mentionedSceneIds,
          mentionedCodexIds: options?.mentionedCodexIds,
          agentModeOverride: useAgentPath,
          turnRoute: turnRoute ?? undefined,
          privacy: "private",
          ragActiveOverride: ragActive,
          inputOverheadTokens: contextInputOverheadTokens,
          preparationSeed,
          preparationSnapshot,
          trackRecallPromote: true,
          isAuthorized: () => !shouldAbortTurn(),
          strict: true,
        });
        if (cancelBeforeTransport()) return;

        const systemPrompt = prepared?.prompt ?? "";
        systemCacheSegments = prepared?.cacheSegments;
        systemVolatileTail = prepared?.volatileTail;
        sentContextLayers = (prepared?.layers ?? []).map((layer) => ({
          ...layer,
        }));
        sentContextTokenCount = prepared?.totalTokens ?? null;
        if (systemPrompt) {
          messagesForApi.unshift({
            id: "system",
            sessionId,
            role: "system",
            content: systemPrompt,
            createdAt: new Date().toISOString(),
          });
          sentSystemPrompt = systemPrompt;
        }
        const chatThinkingParams =
          turnRoute?.thinking ??
          buildThinkingParams(
            chatModel,
            getEffortForTask("chat"),
            "summarized",
            aiSettings?.thinkingEnabled ?? true,
            aiSettings,
            chatApiVariant,
            aiSettings?.reasoningEffortOverride ?? undefined,
          );
        const apiPayload = messagesForApi.map((m) => ({
          role: m.role,
          // assistant 履歴の擬似ツール記法を除去してからモデルへ戻す（模倣抑止）。
          content:
            m.role === "assistant" ? stripToolProtocol(m.content) : m.content,
        }));
        // `prepared` is the context that is actually finalized and sent. The
        // live `contextPlan` is only a UI projection and can intentionally be
        // stale when authority changed during preparation.
        const chatContextPlanDigest = prepared?.contextPlan?.digest ?? null;
        const turnTransport =
          turnRoute?.transport ??
          (turnRoute?.provider === "cli" ? "cli-exec" : "http");
        const isCodexAppServer = turnTransport === "codex-app-server";
        const codexExpectedWorkspacePath = isCodexAppServer
          ? turnWorkspaceIdentity?.path
          : undefined;
        if (isCodexAppServer && !codexExpectedWorkspacePath) {
          throw new Error(
            "Active workspace is unavailable for Codex App Server",
          );
        }
        let estimatedChatInputTokens: number | null = null;
        let chatSafetyMarginTokens: number | null = null;
        if (turnRoute) {
          const finalized = finalizeConversationTurnPayload({
            route: turnRoute,
            transport: turnTransport,
            fallbackSystemPrompt: sentSystemPrompt,
            cacheSegments: systemCacheSegments,
            volatileTail: systemVolatileTail,
            messages: apiPayload,
          });
          systemCacheSegments = finalized.transport.systemCacheSegments;
          systemVolatileTail = finalized.transport.systemVolatileTail;
          estimatedChatInputTokens = finalized.usage.inputTokens;
          chatSafetyMarginTokens = finalized.usage.safetyMarginTokens;
          sentContextTokenCount = finalized.usage.inputTokens;
          if (turnTransport !== "cli-exec") {
            sentSystemPrompt = materializeSystemDeliverySnapshot(finalized);
          }
          set(finalizedChatTurnContextFields(finalized, turnRoute));
        }
        if (cancelBeforeTransport()) return;
        const chatStartTime = performance.now();

        // Accumulate thinking text locally during streaming
        let thinkingAccumulator = "";
        const isFirstResponse =
          prevMessages.filter((m) => m.role === "assistant").length === 0;

        // CLI プロバイダ選択時は subprocess 経由のストリームに切り替える。
        // CLI は単一プロンプトしか受け付けないので、会話履歴は role タグ付きで
        // 平坦化する。
        // 別プロバイダ override 中は HTTP 経路(別プロバイダは cli 非対象)に流すため、
        // active provider が cli でも cli subprocess 経路には落とさない。
        const isCliExec = turnRoute
          ? turnTransport === "cli-exec"
          : !xprov && aiSettings?.provider === "cli";
        const cliConfig = turnRoute?.effectiveSettings.cli ??
          aiSettings?.cli ?? {
            kind: "claude" as const,
            binaryPath: "",
            model: "",
          };
        const codexTransport = cliConfig.codexTransport ?? "exec";
        const codexHistoryRevision = isCodexAppServer
          ? await computeChatHistoryRevision(priorHistoryMessages)
          : null;
        const codexBootstrapHistory = isCodexAppServer
          ? buildCodexBootstrapHistory(priorHistoryMessages)
          : undefined;
        // Web Crypto yields while hashing the imported history. Stop/session
        // changes during that await must be observed before start_turn is issued.
        if (cancelBeforeTransport()) return;
        let codexThreadId: string | undefined;
        let codexTurnId: string | undefined;
        const codexItems = new Map<string, CodexAppItem>();
        const codexWarnings: string[] = [];

        // Revoke prior same-session authority only after the route and turn
        // have otherwise reached the existing pre-transport admission point.
        if (!captureRouteEligible) {
          await captureTurn.retirePriorCapture(sessionIdForPersist);
          if (cancelBeforeTransport()) return;
          assertTurnAuthority();
        }

        // Start streaming — returns a Promise<cleanup_fn>
        await new Promise<void>((resolve, reject) => {
          // delta coalesce: provider が 1:1 で emit する SSE delta(秒間 20〜40)を
          // requestAnimationFrame でまとめ、Markdown publish は最大約 30Hz に抑える。
          // messages 本体は触らず末尾 draft だけを更新するため static chrome / 過去行 /
          // virtualizer の配列 identity は生成完了まで安定する。
          // onDone/onError/stop では必ず同期 flush して末尾を取りこぼさない。
          let pendingDelta = "";
          let flushHandle: number | null = null;
          let lastDraftPublishAt = Number.NEGATIVE_INFINITY;
          let callbacksSettled = false;
          let turnStreamCleanup: (() => void) | null = null;
          const flushDelta = (frameTime?: number) => {
            if (flushHandle !== null) {
              if (typeof cancelAnimationFrame === "function") {
                cancelAnimationFrame(flushHandle);
              }
              flushHandle = null;
            }
            if (
              frameTime !== undefined &&
              frameTime - lastDraftPublishAt < 30
            ) {
              flushHandle = requestAnimationFrame(flushDelta);
              return;
            }
            if (!isCurrentTurn()) {
              pendingDelta = "";
              return;
            }
            if (!pendingDelta) return;
            const chunk = pendingDelta;
            pendingDelta = "";
            lastDraftPublishAt = frameTime ?? performance.now();
            set((s) => {
              if (s.streamingDraft?.messageId !== assistantMsg.id) return {};
              return {
                streamingDraft: {
                  messageId: assistantMsg.id,
                  content: s.streamingDraft.content + chunk,
                },
              };
            });
          };
          const scheduleFlush = () => {
            if (flushHandle !== null) return;
            if (typeof requestAnimationFrame !== "function") {
              // 非ブラウザ環境(テスト等)は即時 flush にフォールバック（従来挙動）。
              flushDelta();
              return;
            }
            flushHandle = requestAnimationFrame(flushDelta);
          };
          turnRuntime.setPendingDeltaFlusher(flushDelta);

          const callbacks: StreamCallbacks = {
            onTextDelta: (delta: string) => {
              cliInput.received();
              if (!isCurrentTurn()) return;
              observedResponseText += delta;
              pendingDelta += delta;
              scheduleFlush();
            },
            onThinkingDelta: (delta: string) => {
              cliInput.received();
              if (!isCurrentTurn()) return;
              thinkingAccumulator += delta;
            },
            onDone: (info: {
              stopReason: string;
              inputTokens?: number;
              outputTokens?: number;
              cost?: number;
              cacheReadTokens?: number;
              cacheWriteTokens?: number;
            }) => {
              if (callbacksSettled) return;
              callbacksSettled = true;
              cliInput.received();
              turnRuntime.clearStoppedStreamFinalizerIf(finalizeStoppedStream);
              if (!isCurrentTurn()) {
                pendingDelta = "";
                if (flushHandle !== null) {
                  if (typeof cancelAnimationFrame === "function") {
                    cancelAnimationFrame(flushHandle);
                  }
                  flushHandle = null;
                }
                turnStreamCleanup?.();
                resolve();
                return;
              }
              // 末尾の buffered delta を確定前に同期反映。
              flushDelta();
              turnRuntime.clearPendingDeltaFlusherIf(flushDelta);
              const chatDurationMs = Math.round(
                performance.now() - chatStartTime,
              );
              const chatInputTokenDrift = accumulateInputTokenDrift(
                createInputTokenDriftTotals(),
                chatProvider,
                {
                  estimatedInputTokens: estimatedChatInputTokens,
                  safetyMarginTokens: chatSafetyMarginTokens,
                  inputTokens: info.inputTokens,
                  cacheReadTokens: info.cacheReadTokens,
                  cacheWriteTokens: info.cacheWriteTokens,
                },
              );

              // N4: 通常チャットの usage を台帳に記録 (chat_messages.tokens_* とは
              // 別に、集計用の単一台帳に集約する。cost は OpenRouter streaming 実値)。
              void recordAiUsage({
                surface: "chat",
                model: chatModel || undefined,
                provider: chatProvider,
                projectId: turnProjectId,
                tokensIn: info.inputTokens,
                tokensOut: info.outputTokens,
                costUsd: info.cost ?? null,
                cacheReadTokens: info.cacheReadTokens,
                cacheWriteTokens: info.cacheWriteTokens,
                durationMs: chatDurationMs,
                traceId: assistantMsg.id,
                refId: assistantMsg.id,
                metadata: chatUsageRoute
                  ? buildInputTokenDriftMetadata({
                      scope: "chat",
                      projectId: turnProjectId,
                      route: chatUsageRoute,
                      estimatorFamily: tokenEstimatorFamily,
                      language: projectCtx?.language ?? null,
                      contextPlanDigest: chatContextPlanDigest,
                      totals: chatInputTokenDrift,
                    })
                  : null,
              });

              // Build metadata: thinking blocks + codex records + stop flags
              const outputTruncated = isTruncatedStopReason(info.stopReason);
              const chatMetadata = streamAssistantMetadata({
                stopReason: info.stopReason,
                thinking: thinkingAccumulator,
                codex:
                  sendControl.transport === "codex-app-server"
                    ? {
                        threadId: codexThreadId,
                        turnId: codexTurnId,
                        items: codexItems,
                        warnings: codexWarnings,
                      }
                    : null,
              });

              // draft を一度だけ確定 messages へ移し、以後は通常 message として扱う。
              finalizeStreamingDraft(chatMetadata);

              // A binding stores the history that existed before this turn. Once
              // both messages are durable, advance it to the exact active-history
              // projection that the next turn will hash. Synthetic local Stop and
              // exec fallback deliberately leave the old revision in place, which
              // forces a safe new thread on the next send.
              const completedCodexBinding =
                sendControl.transport === "codex-app-server" &&
                info.stopReason !== "stopped" &&
                codexHistoryRevision !== null &&
                codexThreadId &&
                codexTurnId &&
                get().messages.some(
                  (message) =>
                    message.id === assistantMsg.id &&
                    message.role === "assistant" &&
                    message.content.length > 0,
                )
                  ? {
                      threadId: codexThreadId,
                      turnId: codexTurnId,
                      expectedHistoryRevision: codexHistoryRevision,
                      // Hash the exact pre-turn projection plus only the two
                      // messages owned by this turn. A live-store mutation must
                      // not become the revision of an already-running thread.
                      nextHistoryRevision: computeChatHistoryRevision([
                        ...priorHistoryMessages.map((message) => ({
                          ...message,
                        })),
                        { ...userMsg },
                        {
                          ...assistantMsg,
                          content:
                            get().messages.find(
                              (message) => message.id === assistantMsg.id,
                            )?.content ?? "",
                        },
                      ]),
                    }
                  : null;

              // Persist to DB
              const lastMsg = get().messages.find(
                (message) => message.id === assistantMsg.id,
              ) ?? {
                ...assistantMsg,
                content: observedResponseText,
              };
              const userMetadata =
                options?.mentionedSceneIds &&
                options.mentionedSceneIds.length > 0
                  ? JSON.stringify({
                      mentioned_scene_ids: options.mentionedSceneIds,
                    })
                  : undefined;
              turnCoordinator.transition(sendControl, "persisting");
              const recoverableAssistant =
                lastMsg?.role === "assistant" &&
                (lastMsg.content || outputTruncated) &&
                sessionIdForPersist
                  ? {
                      ...lastMsg,
                      sessionId: sessionIdForPersist,
                      model: chatModel || null,
                      tokensIn: info.inputTokens,
                      tokensOut: info.outputTokens,
                      durationMs: chatDurationMs,
                      ...(chatMetadata ? { metadata: chatMetadata } : {}),
                    }
                  : undefined;
              const persistToDb = createRetryableCompletedTurnPersistence({
                persistUser: async () => {
                  if (!sessionIdForPersist) return;
                  await chatApi.addMessage(
                    sessionIdForPersist,
                    "user",
                    content,
                    {
                      id: userMsg.id,
                      createdAt: userMsg.createdAt,
                      recordTimelapse: false,
                      ...(userMetadata ? { metadata: userMetadata } : {}),
                    },
                  );
                  // 過去メッセージのプロンプト確認用スナップショット
                  // (fire-and-forget)。user 行が存在してから FK 付きで保存する。
                  if (sentSystemPrompt) {
                    void chatApi
                      .saveMessagePrompt(userMsg.id, {
                        systemPrompt: sentSystemPrompt,
                        layers: sentContextLayers,
                        totalTokens: sentContextTokenCount,
                        model: chatModel || null,
                        provider: turnRoute?.provider ?? null,
                        contextWindow: turnRoute?.contextWindow ?? null,
                      })
                      .catch((e) =>
                        debugLog.warn(
                          "ChatStore",
                          "saveMessagePrompt",
                          errorDetail(e),
                        ),
                      );
                  }
                },
                ...(sessionIdForPersist &&
                lastMsg?.role === "assistant" &&
                (lastMsg.content || outputTruncated)
                  ? {
                      persistAssistant: async () => {
                        await chatApi.addMessage(
                          sessionIdForPersist,
                          "assistant",
                          lastMsg.content,
                          {
                            id: assistantMsg.id,
                            model: chatModel || undefined,
                            tokensIn: info.inputTokens,
                            tokensOut: info.outputTokens,
                            durationMs: chatDurationMs,
                            ...(chatMetadata ? { metadata: chatMetadata } : {}),
                            createdAt: assistantMsg.createdAt,
                            recordTimelapse: false,
                          },
                        );
                        await commitAssistantReplacement();
                      },
                    }
                  : {}),
                finalize: async () => {
                  if (!sessionIdForPersist) return;
                  if (completedCodexBinding) {
                    try {
                      const nextHistoryRevision =
                        await completedCodexBinding.nextHistoryRevision;
                      const liveHistoryRevision =
                        await computeChatHistoryRevision(
                          get().messages.map((message) => ({ ...message })),
                        );
                      if (liveHistoryRevision !== nextHistoryRevision) {
                        debugLog.warn(
                          "ChatStore",
                          "skip Codex history revision after concurrent history mutation",
                        );
                      } else {
                        await codexAppApi.advanceCodexHistoryRevision({
                          projectId: turnProjectId,
                          sessionId: sessionIdForPersist,
                          grimodexTurnId: sendTurnId,
                          codexThreadId: completedCodexBinding.threadId,
                          codexTurnId: completedCodexBinding.turnId,
                          expectedHistoryRevision:
                            completedCodexBinding.expectedHistoryRevision,
                          nextHistoryRevision,
                        });
                      }
                    } catch (error: unknown) {
                      // Persistence already succeeded. Keeping the old revision is
                      // the fail-safe: the next send archives instead of resuming a
                      // thread whose local history could be stale.
                      debugLog.warn(
                        "ChatStore",
                        "advance Codex history revision",
                        errorDetail(error),
                      );
                    }
                  }

                  const currentSession = get().sessions.find(
                    (s) => s.id === sessionIdForPersist,
                  );
                  const titleEligible = currentSession
                    ? currentSession.titleManual === 0
                    : titleEligibleAtTurnStart;
                  if (
                    isFirstResponse &&
                    titleEligible &&
                    lastMsg?.role === "assistant" &&
                    lastMsg.content
                  ) {
                    const titleGeneration = chatApi
                      .generateSessionTitle(
                        content,
                        lastMsg.content,
                        chatModel,
                        projectCtx?.language ?? "ja",
                        turnProjectId,
                      )
                      .then(async (title) => {
                        if (!title) {
                          title = content.slice(0, 30);
                        }
                        if (sessionIdForPersist) {
                          const updated =
                            await chatApi.updateSessionTitleIfAutomatic(
                              sessionIdForPersist,
                              title,
                            );
                          if (!updated) return;
                          if (
                            (await hasManualSessionTitle(
                              sessionIdForPersist,
                              turnProjectId,
                            )) ||
                            hasManualSessionTitleInStore(sessionIdForPersist)
                          ) {
                            return;
                          }
                          if (isCodexAppServer && turnWorkspaceIdentity) {
                            void codexAppApi
                              .setCodexSessionThreadName({
                                projectId: turnProjectId,
                                sessionId: sessionIdForPersist,
                                expectedWorkspacePath:
                                  turnWorkspaceIdentity.path,
                                name: title,
                              })
                              .catch((error: unknown) =>
                                debugLog.warn(
                                  "ChatStore",
                                  "sync Codex thread title",
                                  errorDetail(error),
                                ),
                              );
                          }
                          set((state) => ({
                            sessions: state.sessions.map((s) =>
                              s.id === sessionIdForPersist
                                ? { ...s, title }
                                : s,
                            ),
                          }));
                        }
                      })
                      .catch((e) => {
                        const detail = errorDetail(e);
                        const log = /IPC_\w+_CANCELLED/.test(detail)
                          ? debugLog.warn // a lifecycle switch cancelled it
                          : debugLog.error;
                        log("ChatStore", "title generation", detail);
                      });
                    void turnRuntime.trackTurn(titleGeneration);
                  }
                },
              });

              void persistCompletedTurn({
                retry: persistToDb,
                sessionId: sessionIdForPersist,
                ...(userMetadata ? { userMetadata } : {}),
                ...(recoverableAssistant
                  ? { assistantMessage: recoverableAssistant }
                  : {}),
              })
                .then(
                  async () => {
                    if (info.stopReason === "stopped" || sendControl.aborted) {
                      await captureTurn.cancel();
                    } else {
                      captureTurn.keepCurrent();
                      sendControl.preTransportAdmissionPending = false;
                      captureTurn.clearCancellationRetry();
                    }
                  },
                  (error: unknown) => {
                    throw error instanceof ChatTurnPersistenceError
                      ? error
                      : new ChatTurnPersistenceError(error);
                  },
                )
                .finally(() => {
                  turnStreamCleanup?.();
                  if (turnStreamCleanup) {
                    turnRuntime.clearStreamCleanupIf(turnStreamCleanup);
                  }
                  if (isCurrentTurn()) set({ isStreaming: false });
                })
                .then(resolve, async (error: unknown) => {
                  try {
                    await captureTurn.cancel();
                  } catch (cleanupError) {
                    error = cleanupError;
                  }
                  debugLog.error(
                    "ChatStore",
                    "persist after stream",
                    errorDetail(error),
                  );
                  reject(
                    error instanceof ChatTurnPersistenceError
                      ? error
                      : new ChatTurnPersistenceError(error),
                  );
                });
            },
            onError: (message: string) => {
              if (callbacksSettled) return;
              callbacksSettled = true;
              turnRuntime.clearStoppedStreamFinalizerIf(finalizeStoppedStream);
              if (!isCurrentTurn()) {
                if (cliInput.restore()) removeOwnedTurnMessages();
                pendingDelta = "";
                turnStreamCleanup?.();
                resolve();
                return;
              }
              if (chatFailure(new Error(message)).kind === "rate_limit")
                reserveRetry();
              // エラー時も partial content を保持するため同期 flush。
              flushDelta();
              finalizeStreamingDraft();
              turnRuntime.clearPendingDeltaFlusherIf(flushDelta);
              turnStreamCleanup?.();
              if (turnStreamCleanup) {
                turnRuntime.clearStreamCleanupIf(turnStreamCleanup);
              }
              if (sendControl.transport === "codex-app-server") {
                const runtimeMetadata = {
                  runtime: "codex-app-server",
                  runtime_error: message,
                  ...(codexThreadId ? { codex_thread_id: codexThreadId } : {}),
                  ...(codexTurnId ? { codex_turn_id: codexTurnId } : {}),
                };
                set((s) => ({
                  messages: s.messages.map((messageItem) =>
                    messageItem.id === assistantMsg.id
                      ? {
                          ...messageItem,
                          metadata: JSON.stringify(runtimeMetadata),
                        }
                      : messageItem,
                  ),
                }));
              }
              reject(new Error(message));
            },
          };

          const codexCallbacks: CodexAppStreamCallbacks = {
            ...callbacks,
            onTurnStarted: ({ threadId, turnId }) => {
              if (threadId) codexThreadId = threadId;
              if (turnId) codexTurnId = turnId;
            },
            onItemStarted: (item) => {
              codexItems.set(item.id, item);
            },
            onItemCompleted: (item) => {
              codexItems.set(item.id, item);
            },
            onWarning: (message) => {
              if (codexWarnings.length < 32) codexWarnings.push(message);
            },
            onFallback: () => {
              sendControl.transport = "cli-exec";
            },
          };

          const finalizeStoppedStream = () => {
            callbacks.onDone({ stopReason: "stopped" });
          };
          turnRuntime.setStoppedStreamFinalizer(finalizeStoppedStream);

          assertTurnAuthority();
          captureTurn.notifyAccepted(options?._onAccepted);
          assertTurnAuthority();
          turnCoordinator.transition(sendControl, "streaming");
          transportStarted = true;
          sendControl.transportStarted = true;
          const streamPromise = isCodexAppServer
            ? codexAppApi.sendCodexAppTurn(
                {
                  projectId: turnProjectId,
                  sessionId: sessionIdForPersist,
                  expectedWorkspacePath: codexExpectedWorkspacePath!,
                  grimodexTurnId: sendTurnId,
                  clientUserMessageId: userMsg.id,
                  model: turnRoute?.model || cliConfig.model || undefined,
                  effort: turnRoute?.thinking.effort ?? undefined,
                  contextPacket:
                    sentSystemPrompt ||
                    systemCacheSegments?.join("\n\n") ||
                    "No additional Grimodex context is available.",
                  bootstrapHistory: codexBootstrapHistory,
                  historyRevision: codexHistoryRevision ?? "empty",
                  userMessage: content,
                  transport: codexTransport === "auto" ? "auto" : "app-server",
                  ...(codexTransport === "auto"
                    ? {
                        fallbackCli: {
                          cli: cliConfig.kind,
                          binaryPath: cliConfig.binaryPath || undefined,
                          model:
                            turnRoute?.model || cliConfig.model || undefined,
                          prompt: flattenMessagesForCli(apiPayload),
                        },
                      }
                    : {}),
                },
                codexCallbacks,
              )
            : isCliExec
              ? cliApi.sendCliChatStream(
                  {
                    cli: cliConfig.kind,
                    binaryPath: cliConfig.binaryPath || undefined,
                    model:
                      (turnRoute?.provider === "cli"
                        ? turnRoute.model
                        : cliConfig.model) || undefined,
                    prompt: flattenMessagesForCli(apiPayload),
                  },
                  {
                    projectId: turnProjectId,
                    pathId: "cli_chat_stream",
                    operationId: sendTurnId,
                  },
                  callbacks,
                )
              : chatApi.sendChatMessageStream(
                  apiPayload,
                  chatThinkingParams,
                  callbacks,
                  {
                    projectId: turnProjectId,
                    pathId: "chat_stream_non_agent",
                    operationId: sendTurnId,
                  },
                  systemCacheSegments,
                  chatApiVariant,
                  systemVolatileTail,
                  // role 未設定なら一時モデル(あれば)を送る。両方無ければ null=既定で
                  // byte-identical(キャッシュ温存)。agent 経路と同契約。別プロバイダ override 最優先。
                  turnRoute?.model ??
                    (xprov
                      ? xprov.model
                      : (convRole?.model ?? chatModelOverride ?? null)),
                  // 別プロバイダ override 時のみ provider を渡す(同一プロバイダは null=既定)。
                  // role に横断割り当てがあればそれを送る。
                  turnRoute
                    ? turnRoute.providerOverride
                    : (xprov?.provider ?? convRole?.provider ?? null),
                  // OpenAI 互換の別エンドポイント override（同一 provider でも送信先を切替）。
                  turnRoute
                    ? turnRoute.endpointId
                    : (xprov?.endpointId ?? convRole?.endpointId ?? null),
                  turnRoute?.outputBudget.requestMaxOutputTokens ?? null,
                  turnRoute?.provider ?? null,
                  turnRoute?.resolvedEndpointId ?? null,
                  turnRoute?.resolvedOllamaEndpoint ?? null,
                );

          streamPromise
            .then((cleanup) => {
              turnStreamCleanup = cleanup;
              if (callbacksSettled || !isCurrentTurn()) {
                cleanup();
              } else {
                turnRuntime.setStreamCleanup(cleanup);
              }
            })
            .catch((error) => {
              if (cliInput.pending && sendControl.transport === "cli-exec") {
                callbacks.onError(
                  error instanceof Error ? error.message : String(error),
                );
              } else if (isCurrentTurn()) reject(error);
              else resolve();
            });
        });
      } catch (caught) {
        let e = caught;
        if (isCurrentTurn() && chatFailure(e).kind === "rate_limit") {
          turnRuntime.setStoppedStreamFinalizer(null);
          reserveRetry();
        }
        let captureCleanupFailed = false;
        try {
          await captureTurn.cancel();
        } catch (cleanupError) {
          captureCleanupFailed = true;
          debugLog.error(
            "ChatStore",
            "cancel current chat capture",
            errorDetail(cleanupError),
          );
          if (!retry && !(e instanceof ChatTurnPersistenceError))
            e = cleanupError;
        }
        if (
          e instanceof ChatTurnPersistenceError &&
          !canScheduleQuiescenceMutation()
        ) {
          // A destructive lifecycle must remain on the old authority when the
          // completed turn could not become durable in that old scope.
          throw e;
        }
        if (!captureCleanupFailed && (await preserveFailedAnchoredTurn(e))) {
          retry?.release();
          return;
        }
        retry?.notPreserved();
        if (
          shouldAbortTurn() &&
          !(e instanceof ChatTurnPersistenceError) &&
          !captureCleanupFailed
        ) {
          if (retry) retry.cancel();
          else if (options?._retryTurn) options._retryTurn.aborted();
          else cliInput.restore();
          cancelBeforeTransport();
          return;
        }
        // CLI の固定文は通常の失敗として入力を戻し、再送は予約しない。
        const { msg, fixed, kind } = chatFailure(e);
        if (kind === "rate_limit") reserveRetry();
        else retry?.cancel();
        if (transportStarted) finalizeStreamingDraft();
        if (!transportStarted || (kind !== "rate_limit" && cliInput.restore()))
          removeOwnedTurnMessages();
        if (kind === "context") toast.error(msg);
        else if (kind === "auth") {
          toast.error(i18next.t("chat.invalidApiKey"), {
            action: {
              label: i18next.t("chat.openSettings"),
              onClick: () => {
                // Signal to open settings dialog via a custom event
                window.dispatchEvent(
                  new CustomEvent("open-settings", {
                    detail: { category: "ai" },
                  }),
                );
              },
            },
            duration: 8000,
          });
        } else if (kind === "rate_limit") {
          toast.warning(i18next.t("chat.rateLimited"));
          const ticket = reserveRetry();
          turnLifecycle.dropTurnRows(userMsg.id, assistantMsg.id);
          if (ticket.attempt > MAX_RATE_LIMIT_RETRIES || captureCleanupFailed) {
            ticket.cancel();
            set({ error: msg });
          } else ticket.schedule(msg);
          return;
        } else if (kind === "network") {
          toast.error(i18next.t("chat.networkError"));
        } else {
          // D-10 (a), DR-DA2-34: the activation's AI stop has a fixed reason.
          toast.error(fixed ?? aiFailureToastText("chat.sendFailed", msg));
        }

        const failedContextWindowUsage = contextWindowUsageFromError(e);
        set({
          error: fixed ?? msg,
          ...(failedContextWindowUsage
            ? {
                contextTokenCount: failedContextWindowUsage.inputTokens,
                contextWindowUsage: failedContextWindowUsage,
                contextWindowSize: failedContextWindowUsage.contextWindow,
                contextModel: turnRoute?.model ?? null,
                contextProvider: turnRoute?.provider ?? null,
                contextRouteAuthorityKey:
                  resolvedChatTurnRouteAuthorityKey(turnRoute),
              }
            : {}),
        });
      } finally {
        const unresolvedCurrentCapture = captureTurn.resolveFinally(
          capturedWorkspaceIsCurrent(),
        );
        if (isCurrentTurn()) {
          if (!captureTurn.isCaptureOnly()) {
            // isStreaming is set to false inside onDone/onError callbacks
            // but guard here in case of early exit.
            if (get().isStreaming) set({ isStreaming: false });
            turnRuntime.clearActiveRouteIf(turnRoute);
          }
          if (!unresolvedCurrentCapture) turnCoordinator.release(sendControl);
        } else if (!unresolvedCurrentCapture) {
          turnCoordinator.release(sendControl);
        }
      }
    }),

    stopGeneration: turnLifecycle.stopGeneration,
  };
}
