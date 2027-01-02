import { toast } from "sonner";
import { createSendVisibilityGuard } from "@/features/ai-context/sendVisibilityGuard";
import { AGENT_TOOL_STOP_CODE } from "@/../electron/shared/agentToolFailure";
import { isUiOperationTool } from "@/../electron/shared/mastraUiToolDefinitions";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { createInputTokenDriftTotals } from "@/features/ai-usage/inputTokenDrift";
import {
  getAiFeatureBlockReason,
  isAiFeatureBlockedByPolicy,
} from "@/features/ai-policy/policyGuard";
import {
  runAgentLoop,
  type AgentLoopOptions,
  type AgentLoopResult,
} from "@/features/chat/agent/agentLoop";
import { rebuildAgentToolCallRecords } from "@/features/chat/agent/agentLoopResume";
import {
  getAgentToolCallBudgetForContext,
  getToolTokenBudgetForContext,
} from "@/features/chat/agent/modelLimits";
import { CHAT_PAGES_OPEN } from "@/../electron/shared/chatPageAvailability";
import { SHOW_PAGE } from "@/../electron/shared/chatPageTool";
import { CHAT_FIGURES_OPEN } from "@/../electron/shared/chatFigureAvailability";
import {
  SHOW_FIGURE,
  toolsForChatRoute,
} from "@/../electron/shared/chatFigureTool";
import { loadAgentToolsSnapshot } from "@/features/chat/agent/toolCatalog";
import {
  executeReadOnlyTool,
  executeTool,
} from "@/features/chat/agent/toolExecutors";
import * as chatApi from "@/features/chat/chatApi";
import type { ChatMessage } from "@/features/chat/chatTypes";
import { getTokenEstimatorFamily } from "@/features/chat/contextBuilder";
import { useAiSettingsStore } from "@/features/chat/store";
import { AiVisibilityUnconfirmedError } from "@/features/codex/context/codexExclusionCheck";
import { prepareResumeContext } from "./chatAgentResumeContext";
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
import { resolveResumeAnchor } from "@/../electron/shared/agentRunResumeAnchor";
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
import { createTurnView } from "./chatTurnView";
import type { ChatUserQuestionRuntime } from "./chatUserQuestionRuntime";
import { MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN } from "./mastraAgentTurnProductGate";
import { watchMastraTurnAuthority } from "./mastraTurnAuthorityWatcher";
import { isCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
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
  ports: ResumePorts,
  selection: InterruptedConversation,
  run: AgentRunInterruptedStatus,
  sameConversation: () => boolean,
  accepted: () => void,
): Promise<"resume_unknown" | "route_unsupported" | undefined> {
  const { subscribe, turnRuntime, userQuestionRuntime, dependencies } = ports;
  const {
    aiFailureToastText,
    chatFailure,
    fetchRequiredProjectContext,
    ChatTurnPersistenceError,
    createAuthorStopToolRecords,
    createTurnRecovery,
    createAssistantRowReservation,
    holdAgentRows,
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
  const state = ports.get();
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
  const isSessionVisible = () => ports.get().activeSessionId === chatSessionId;
  const sameProjection = () => {
    const current = ports.get();
    return (
      sameConversation() &&
      current.chatScope === state.chatScope &&
      current.scopeAnchorId === state.scopeAnchorId &&
      (state.chatScope !== "scene" ||
        current.activeSceneId === state.activeSceneId)
    );
  };
  // 閉門時は従来どおり、再開後に別会話を表示しても起点の権限で続ける。
  const mastraOpen = MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN;
  const sameWorkspace = () => isCurrentWorkspaceIdentity(selection.workspace);
  const sameProject = () => getLoadedProjectId() === projectId;
  const canContinue = (preexistingDraft = false) =>
    sameWorkspace() &&
    sameProject() &&
    canScheduleQuiescenceMutation({ preexistingDraft }) &&
    !isWriteRestrictedByLicense() &&
    getAiFeatureBlockReason("chat", { refreshMissingProject: false }) ===
      null &&
    isSameAgentPreflightAuthority(
      capturedAuthority,
      captureAgentPreflightAuthority(),
    );
  const isCurrentTurn = () => coordinator.isCurrent(control);
  const shouldAbortTurn = () =>
    control.aborted ||
    !isCurrentTurn() ||
    !canContinue() ||
    (mastraOpen && !sameConversation());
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
  if (
    !sameProjection() ||
    !canContinue() ||
    !coordinator.claimExclusive(control)
  )
    return;

  let { get, set } = createTurnView(ports, control);
  const check = () => {
    if (shouldAbortTurn() && coordinator.abort(control))
      ports.get()._cancelPendingUserQuestion(chatSessionId);
  };
  const unsubscribeAuthority = watchMastraTurnAuthority(check, subscribe);
  const unsubscribeAi = useAiSettingsStore.subscribe(check);
  // 会話切替で初期化される値を、起点の会話での選択変更として扱わない。
  // 一度外した項目は、表示が初期化されてもこの回では送らない。
  const excludedAutoEntryIds = new Set(state.excludedAutoEntryIds);
  let {
    inputPinnedEntryIds,
    sessionStableCodexIds,
    sessionStableContextInitialized,
    includeBodies,
    includeMapBoard,
    mapBoardId,
  } = state;
  const unsubscribeSelection = subscribe((current, previous) => {
    if (mastraOpen && !sameConversation()) check();
    if (
      previous.activeSessionId !== chatSessionId ||
      previous.isLoadingMessages ||
      !sameProjection()
    )
      return;
    if (current.inputPinnedEntryIds !== previous.inputPinnedEntryIds)
      inputPinnedEntryIds = current.inputPinnedEntryIds;
    if (current.excludedAutoEntryIds !== previous.excludedAutoEntryIds) {
      for (const id of current.excludedAutoEntryIds)
        excludedAutoEntryIds.add(id);
    }
    if (current.sessionStableCodexIds !== previous.sessionStableCodexIds)
      sessionStableCodexIds = current.sessionStableCodexIds;
    if (
      current.sessionStableContextInitialized !==
      previous.sessionStableContextInitialized
    )
      sessionStableContextInitialized = current.sessionStableContextInitialized;
    if (current.includeBodies !== previous.includeBodies)
      includeBodies = current.includeBodies;
    if (
      current.includeMapBoard !== previous.includeMapBoard ||
      current.mapBoardId !== previous.mapBoardId
    ) {
      includeMapBoard = current.includeMapBoard;
      mapBoardId = current.mapBoardId;
    }
  });
  const contextSelection = () => {
    const current = get();
    // ID 未指定では現在開いている別の地図にフォールバックする。
    const sameBoard =
      state.includeMapBoard &&
      includeMapBoard &&
      current.includeMapBoard &&
      mapBoardId !== null &&
      state.mapBoardId === mapBoardId &&
      mapBoardId === current.mapBoardId;
    return {
      inputPinnedEntryIds: state.inputPinnedEntryIds.filter((id) =>
        inputPinnedEntryIds.includes(id),
      ),
      excludedAutoEntryIds: [
        ...new Set([...excludedAutoEntryIds, ...current.excludedAutoEntryIds]),
      ],
      sessionStableCodexIds: state.sessionStableCodexIds.filter((id) =>
        sessionStableCodexIds.includes(id),
      ),
      // 未初期化だと全件が固定扱いになるため、片方でも初期化済みなら限定する。
      sessionStableContextInitialized:
        state.sessionStableContextInitialized ||
        sessionStableContextInitialized,
      includeBodies:
        state.includeBodies && includeBodies && current.includeBodies,
      includeMapBoard: sameBoard,
      mapBoardId: sameBoard ? mapBoardId : null,
    };
  };
  let adopted: ReturnType<typeof adoptTurnAgentRun> | undefined;
  let restoreRows: (() => void) | undefined;
  let saving = false;
  let visibilityStop: AiVisibilityUnconfirmedError | undefined;
  const stopVisibility = () =>
    (visibilityStop ??= new AiVisibilityUnconfirmedError());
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
    // 表示中の会話で、再開できないと確定した時だけ知らせる（取り消し・会話の切り替えは知らせない）。
    if (claim === "not_resumable" && !shouldAbortTurn() && isSessionVisible())
      toast.error(i18next.t("agentRunInterrupt.resumeFailed"));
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
    const runHooks = adoptTurnAgentRun({
      ...scope,
      chatSessionId,
      assistantMessageId: reply.id,
    });
    adopted = runHooks;
    if (!coordinator.replace(control, liveControl)) {
      await runHooks.closed(interruptWord());
      return;
    }
    control = liveControl;
    ({ get, set } = createTurnView(ports, control, get()));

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
    let savedOrigin: ChatMessage | undefined;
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
      control.sessionId === chatSessionId &&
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
    const completedToolCalls = resumedToolCalls ?? [];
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
    const putRows = (rows: ChatMessage[]) => {
      if (!sameProjection()) return;
      set((current) => ({
        messages: [...withoutOrigin(current.messages), ...rows].sort(
          originOrder,
        ),
      }));
    };
    restoreRows = () => {
      putRows(
        [
          savedOrigin ?? (batchResume ? storedUser : liveOrigin),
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
    const held = holdAgentRows(control, userMessage, assistantMessage, set);
    putRows(held.getMessages());

    const tools = toolsForChatRoute(
      state.sessionAgentToolsSnapshot ?? (await loadAgentToolsSnapshot()),
      route,
    );
    let prepared: Awaited<ReturnType<typeof prepareChatContext>> | undefined;
    let result: AgentLoopResult | undefined;
    let mastraCompletion: { memorySaved?: boolean } | undefined;
    let observedText = assistantMessage.content;
    // 再開の ACK とは別に、今回の親の送信を受け付けたかを記録する。
    let sent = false;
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
      getMessages: held.getMessages,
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
      held.update({ content: held.rows.assistant.content + text });
    });
    turnRuntime.setPendingDeltaFlusher(batcher.flush, control);
    try {
      if (!shouldAbortTurn()) {
        language =
          (await fetchRequiredProjectContext(projectId)).language ?? "ja";
        assertTurnAuthority();
        const input = [...history, userMessage];
        const buildContext = async () => {
          let anchor = resolveResumeAnchor(turn);
          if (!anchor) {
            const session = await chatApi
              .getSessionForProject(chatSessionId, projectId)
              .catch(() => null);
            assertTurnAuthority();
            anchor = resolveResumeAnchor(turn, session);
            if (!anchor) throw new AiVisibilityUnconfirmedError();
          }
          return prepareResumeContext(
            {
              projectId,
              sceneId: anchor.anchorSceneId,
              checkLatest: anchor.checkLatest,
            },
            () =>
              prepareChatContext({
                requestId: operationId,
                purpose: "send",
                privacy: "private",
                projectId,
                workspaceIdentity: {
                  workspaceKey: selection.workspace.path,
                  workspaceOpenRevision: selection.workspace.openRevision,
                },
                sessionId: chatSessionId,
                activeSceneId: turn.activeSceneId ?? "",
                activeProjectId: projectId,
                effectiveSceneId: turn.effectiveSceneId,
                ...(CHAT_PAGES_OPEN
                  ? {
                      figureResumeAnchor: anchor,
                      showPageAvailable: tools.some(
                        ({ name }) => name === SHOW_PAGE,
                      ),
                    }
                  : {}),
                ...(CHAT_FIGURES_OPEN
                  ? {
                      figureResumeAnchor: anchor,
                      showFigureAvailable: tools.some(
                        ({ name }) => name === SHOW_FIGURE,
                      ),
                    }
                  : {}),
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
                ...contextSelection(),
                trackRecallPromote: false,
                allowSceneRecallSeedFallback: false,
              }),
            assertTurnAuthority,
          );
        };
        const recordInjection = (
          exposure: NonNullable<typeof prepared>["injectionExposure"],
        ) =>
          exposure &&
          agentRun.checkpoint({
            kind: "injection",
            ...exposure,
            generation: claim.version,
          });
        let context = await buildContext().catch(async (error) => {
          if (
            !(error instanceof AiVisibilityUnconfirmedError) ||
            shouldAbortTurn()
          )
            throw error;
          visibilityStop = error;
          const receipt = await recordInjection({
            items: [],
            unrecorded: false,
          });
          if (receipt !== "recorded")
            debugLog.warn("ChatStore", "再開時の注入の記録が未確認です");
          throw error;
        });
        assertTurnAuthority();
        prepared = context.prepared;
        const pendingBatch = batch?.phase === "batch";
        // 保留がある時は到着だけを通知し、親に送る組み直しで項目を記録する。
        void recordInjection(
          pendingBatch && prepared.injectionExposure
            ? { items: [], unrecorded: false }
            : prepared.injectionExposure,
        );
        const fullyInjectedIds = new Set(prepared.fullyInjectedIds);
        const confirmVisibility = () =>
          context.confirm().catch(() => {
            throw stopVisibility();
          });
        const sendAgentMessage: typeof chatApi.sendAgentMessage = async (
          ...args
        ) => {
          if (visibilityStop) throw visibilityStop;
          const allow = await confirmVisibility();
          assertTurnAuthority();
          // 送信側で道具を選んだ後の確認中にも表示は切り替わる。
          if (!isSessionVisible())
            args[1] = args[1].filter(({ name }) => !isUiOperationTool(name));
          args[17] = () => {
            if (mastraOpen && shouldAbortTurn()) return false;
            if (visibilityStop || !allow()) {
              stopVisibility();
              return false;
            }
            return true;
          };
          try {
            return await chatApi.sendAgentMessage(...args);
          } catch (error) {
            // 見せ方の控えで止めた時は、送信側の allow を通らないので、ここで停止として覚える。
            if (error instanceof AiVisibilityUnconfirmedError)
              visibilityStop ??= error;
            throw visibilityStop ?? error;
          }
        };
        promptSnapshot = prepared.prompt;
        totalTokens = prepared.totalTokens;
        const agentControl = getAgentControlPrompts(language);
        const currentLimits = {
          tokenBudget: getToolTokenBudgetForContext(
            route.contextWindow,
            route.outputBudget.responseReservationTokens,
          ),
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
        const questionSceneId =
          state.chatScope === "scene" ? activeSceneId : effectiveSceneId;
        const handleAskUserTool = createAskUserToolHandler({
          set: ports.set,
          runtime: userQuestionRuntime,
          projectId,
          sceneId: questionSceneId,
          getSessionId: () => chatSessionId,
          dismissNote: agentControl.userDismissMessage,
        });
        // 回の中の送信と研究の子は、同じ版の控えで比べる。
        const turnVisibilityGuard = createSendVisibilityGuard();
        const runResearchSubagent = createChatResearchSubagentHandler({
          set,
          visibilityGuard: turnVisibilityGuard,
          sendAgentMessage,
          research: toolContext.research,
          recordAiUsage,
          assertTurnAuthority,
          isCurrentTurn,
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
          isSessionVisible,
          assertTurnAuthority,
          handleAskUserTool,
          runResearchSubagent,
          beforeExecute: assistantRow.before,
          fullyInjectedIds,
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
        const messages = buildAgentPayloadMessages({
          systemPrompt: prepared.prompt,
          history,
          content: origin.content,
        });
        const transitionAgentRunning = () =>
          coordinator.transition(control, "agent-running");
        const makeSender = ({
          prompt,
          cacheSegments,
          volatileTail,
        }: typeof context.prepared) => {
          const delivery = {
            systemCacheSegmentsForAgent: cacheSegments,
            systemVolatileTailForAgent: volatileTail,
            getSystemPrompt: () => prompt,
          };
          const send = createAgentSendToLLM({
            visibilityGuard: turnVisibilityGuard,
            turnRoute: route,
            isSessionVisible,
            xprov: null,
            agentRole: undefined,
            chatModelOverride: null,
            turnProjectId: projectId,
            sendTurnId: operationId,
            assistantMessageId: reply.id,
            agentThinkingParams: route.thinking,
            ...delivery,
            agentApiVariant: route.apiVariant,
            webSearchConfig: null,
            currentProvider: route.provider,
            chatApi: { sendAgentMessage },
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
            transitionToAgentRunning: transitionAgentRunning,
            markTransportStarted: () => {
              sent = true;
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
          });
          return { ...delivery, send };
        };
        let sender = makeSender(prepared);
        let rebuild = pendingBatch;
        const limits = {
          tokenBudget,
          maxToolCalls,
          callLimitMessage: agentControl.callLimitMessage,
          tokenBudgetMessage: agentControl.tokenBudgetMessage,
          userQuestionLimitMessage: agentControl.userQuestionLimitMessage,
        };
        const legacy: AgentLoopOptions = {
          messages: continuation
            ? messages.concat(continuation.messages)
            : messages,
          ...(continuation && {
            resume: continuation.resume,
            maxUserQuestions: continuation.maxUserQuestions,
          }),
          tools,
          ...limits,
          shouldAbort: shouldAbortTurn,
          keepsAfterStop: authorStop.keepsAfterStop,
          sendToLLM: async (msgs, activeTools) => {
            if (visibilityStop) throw visibilityStop;
            if (rebuild) {
              assertTurnAuthority();
              try {
                const next = await buildContext();
                assertTurnAuthority();
                const receipt = await recordInjection(
                  next.prepared.injectionExposure,
                );
                assertTurnAuthority();
                if (receipt !== "recorded") throw stopVisibility();
                context = next;
                prepared = next.prepared;
                sender = makeSender(prepared);
                promptSnapshot = prepared.prompt;
                totalTokens = prepared.totalTokens;
                fullyInjectedIds.clear();
                for (const id of prepared.fullyInjectedIds)
                  fullyInjectedIds.add(id);
                rebuild = false;
              } catch (error) {
                if (shouldAbortTurn()) throw error;
                throw stopVisibility();
              }
            }
            if (pendingBatch) {
              const { prompt, cacheSegments, volatileTail } = context.prepared;
              // ループが保持する会話には待ちに入る前の system がある。
              msgs = msgs.filter((message) => message.role !== "system");
              if (prompt) msgs.unshift({ role: "system", content: prompt });
              if (
                prepared?.prompt !== prompt ||
                sender.getSystemPrompt() !== prompt ||
                prepared.cacheSegments !== cacheSegments ||
                sender.systemCacheSegmentsForAgent !== cacheSegments ||
                prepared.volatileTail !== volatileTail ||
                sender.systemVolatileTailForAgent !== volatileTail ||
                (msgs[0]?.role === "system" ? msgs[0].content : "") !== prompt
              )
                throw stopVisibility();
            }
            return sender.send(msgs, activeTools);
          },
          executeTool: (...args) => {
            if (visibilityStop) throw visibilityStop;
            return executeWithUiLimit(...args);
          },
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
              shouldAbortTurn() &&
              !(succeededAfterStop === true && canSaveAuthorStop())
            )
              return;
            completedToolCalls.push(record);
            if (!resumedToolCalls) return;
            const metadata = JSON.stringify({ tool_calls: resumedToolCalls });
            held.update({ metadata });
          },
          onTextChunk: (text) => {
            if (shouldAbortTurn()) return;
            const delta = observedText ? `\n\n${text}` : text;
            observedText += delta;
            if (batch) assistantRow.observeText(delta);
            batcher.push(batch ? delta : text);
          },
        };

        // Mastra の開始要求には、道具の応答・親の監査 ID・消費済みの回数を渡せない。
        const admission = {
          turnId: operationId,
          route,
          provider: route.provider,
          chatSessionId,
          projectId,
          projectLoaded: sameProject(),
          activeSceneId: activeSceneId ?? "",
          tools,
          userMessage,
          toolProtocol: route.toolProtocol,
          publicWebSearch: false,
          cancelBeforeTransport: shouldAbortTurn,
        };
        const attempt =
          mastraOpen &&
          run.resumeKind === "before_response" &&
          !shouldAbortTurn()
            ? await turnRuntime.tryMastraTurn(admission)
            : null;
        let useLegacy = !attempt;
        if (attempt) {
          try {
            if (!(await attempt.preflight) && !shouldAbortTurn()) {
              const allow = await confirmVisibility();
              assertTurnAuthority();
              const outcome = await attempt.run({
                ...admission,
                ...limits,
                ...runResearchSubagent,
                currentSceneId: effectiveSceneId,
                questionSceneId,
                chatMessageId: reply.id,
                userMessageId: origin.id,
                assistantMessage,
                assistantRow,
                updateAssistant: (patch) => {
                  // 作者停止後に最終応答が届いても、停止時に表示済みの本文を残す。
                  if (control.aborted) return;
                  held.update(patch);
                  observedText = held.rows.assistant.content;
                },
                messages,
                sendSources: prepared.sendSources,
                systemCacheSegments: prepared.cacheSegments ?? null,
                systemVolatileTail: prepared.volatileTail ?? null,
                fullyInjectedIds,
                contextWindow: route.contextWindow,
                language: language === "en" ? "en" : "ja",
                fallbackSystem: prepared.prompt,
                dismissNote: agentControl.userDismissMessage,
                set,
                userQuestionRuntime,
                assertAuthority: assertTurnAuthority,
                signal: control.abortController.signal,
                subscribeChat: subscribe,
                isSessionVisible,
                bindingIsCurrent: () => sameWorkspace() && sameProject(),
                checkRunningAuthority: () => {
                  if (!allow()) stopVisibility();
                  if (!visibilityStop && !shouldAbortTurn()) return;
                  // 解放済みの回は coordinator の対象外。元の送信だけを止める。
                  if (!coordinator.abort(control))
                    control.abortController.abort();
                },
                isCurrentTurn,
                isAborted: () => control.aborted,
                isAuthorStopRequested: () =>
                  control.authorStopRequested === true,
                routeAuthorityKey: request.routeAuthorityKey,
                transitionAgentRunning,
                onSendAccepted: (rebuilt) => {
                  if (rebuilt) promptSnapshot = rebuilt.prompt;
                  accepted();
                },
                onResponseText: (text) => {
                  if (!control.aborted) assistantRow.observeText(text);
                },
                updateContextUsage: (usage) => {
                  totalTokens = usage.inputTokens;
                },
                onLegacyFallback: () => {},
              });
              if (outcome.kind === "completed") {
                mastraCompletion = outcome;
                result = outcome.result;
              }
              useLegacy = outcome.kind === "fallback";
            }
          } finally {
            attempt.release();
          }
        }
        if (useLegacy && (!mastraOpen || !shouldAbortTurn()))
          result = await runAgentLoop(legacy);
      }
    } catch (error) {
      if (!canSaveAuthorStop() && !approvalTimedOut()) {
        if (
          !visibilityStop &&
          !shouldAbortTurn() &&
          failureWord(error) !== "abandoned" &&
          !(error instanceof ChatTurnPersistenceError)
        ) {
          batcher.flush();
          const { fixed, msg } = chatFailure(error);
          if (sent) {
            const result = await createRecovery().preserveFailedTurn(
              error,
              fixed ?? msg,
              {
                assistantRow,
                model: route.model,
                resume: {
                  hasToolCalls: Boolean(resumedToolCalls?.length),
                  onSaved: (reply) => {
                    savedPartialReply = reply;
                  },
                },
              },
            );
            if (result !== "skipped") {
              savedOrigin = storedUser ?? userMessage;
              if (result === "pending" && held.rows.assistant.content)
                savedPartialReply = held.rows.assistant;
              return;
            }
          } else if (observedText || resumedToolCalls?.length) {
            savedPartialReply =
              (await assistantRow.finalizeAfterFailure(
                error,
                msg,
                route.model,
              )) ?? savedPartialReply;
          }
        }
        throw error;
      }
    } finally {
      batcher.flush();
      batcher.dispose();
      turnRuntime.clearPendingDeltaFlusherIf(batcher.flush, control);
    }

    function createRecovery() {
      return createTurnRecovery({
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
        isCapturedWorkspaceCurrent: sameWorkspace,
        isCapturedProjectCurrent: sameProject,
        isCurrentTurn: () => coordinator.isCurrent(control),
        isAborted: () => control.aborted,
        transportStarted: () => control.transportStarted,
        control,
        isAgentPath: true,
        transport: "http",
        getSessionId: () => chatSessionId,
        chatScope: state.chatScope,
        scopeAnchorId: state.scopeAnchorId,
        assistantMessage:
          resumedToolCalls || (approvalTimedOut() && completedToolCalls.length)
            ? {
                ...assistantMessage,
                metadata: JSON.stringify({ tool_calls: completedToolCalls }),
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
    }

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
    held.rows.assistant = lastMessage;
    const hasResumedToolCalls = Boolean(resumedToolCalls?.length);
    const hasMastraToolCalls = Boolean(
      mastraCompletion && result?.toolCallRecords.length,
    );
    putRows(
      observedText ||
        assistantRow.reserved ||
        result?.outputTruncated ||
        hasResumedToolCalls ||
        hasMastraToolCalls ||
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
      ...(mastraCompletion && {
        hasMastraToolCalls,
        memorySaved: mastraCompletion.memorySaved,
      }),
      outputTruncated: result?.outputTruncated ?? false,
      // 再開は出力の途中切れと停止を正常終了とみなさない（置き換えは noop なので動作は変わらない）。
      completedNormally:
        !result?.outputTruncated && !control.aborted && !control.stopCause,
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
    if (visibilityStop && !saving && !shouldAbortTurn()) {
      await adopted?.closed("abandoned");
      toast.error(visibilityStop.message);
      return;
    }
    if (!saving)
      await adopted?.closed(
        shouldAbortTurn() ? interruptWord() : failureWord(error),
      );
  } finally {
    unsubscribeSelection();
    unsubscribeAuthority();
    unsubscribeAi();
    if (coordinator.isCurrent(control))
      ports.get()._cancelPendingUserQuestion(chatSessionId);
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
