import { advanceActiveLifecycleTransition } from "@/application/lifecycle/lifecycleTrace";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import { CLI_INPUT_RETURNED } from "./chatMessageMetadata";
import { mentionedScenesMetadata, settleReplyRow } from "./chatTurnUserRow";
import type { ImeWorkspaceIdentity } from "@/features/ime/workspaceScope";
import type { ChatMessage } from "@/features/chat/chatTypes";
import type { ToolCallRecord } from "@/features/chat/agent/agentTypes";
import { SOURCE_CHAT_MESSAGE_TOOLS } from "@/features/chat/agent/sourceChatMessageTools";
import {
  PROPOSAL_AND_UI_TOOLS,
  PROTECTED_TOOLS,
} from "@/features/chat/agent/toolWriteAuthorization";
import type { chatFailure } from "./chatStoreSupport";
import { reserveChatMessageAdds } from "@/features/timelapse/captureChat";
import type { ChatStoreActionPorts } from "./chatStoreActionPorts";
import type { ChatTurnRuntime } from "./chatTurnRuntime";
import type { ChatState } from "./chatStoreTypes";
import {
  parseMetadataRecord,
  replacesOriginalReply,
  type AssistantRowReservation,
} from "./chatAssistantRowReservation";
import type { ResolvedChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import type { SessionTitleRoute } from "@/features/chat/chatContentGeneration";
import type { LayerBreakdown } from "@/features/chat/contextBuilder";
import type { TurnControl } from "@/features/chat/turn/turnCoordinator";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { buildInputTokenDriftMetadata } from "@/features/ai-usage/inputTokenDrift";
import type {
  InputTokenDriftTotals,
  InputTokenEstimatorFamily,
  InputTokenRouteSnapshot,
} from "@/features/ai-usage/inputTokenDrift";
import type { ChatStopCause } from "@/lib/activeTurnStopRegistry";
import {
  failureWord,
  isFinalizingWord,
  terminalWordForStop,
} from "./agentRunTerminalWord";
import type { AgentRunTurnHooks } from "./agentRunTurnHooks";
import {
  AGENT_RUN_NOTIFY_ENABLED,
  adoptTurnAgentRun,
} from "./agentRunTurnWiring";
import {
  ChatTurnPersistenceError,
  createRetryableCompletedTurnPersistence,
  shouldPersistChatTurnInRenderer,
} from "./chatTurnPersistence";

type ChatApi = typeof import("@/features/chat/chatApi");
type FinalizingWord = Parameters<AgentRunTurnHooks["finalizing"]>[0];
type ClosingWord = Parameters<AgentRunTurnHooks["closed"]>[0];
type FailedTurnResult = "skipped" | "saved" | "pending";
type FailedAgent = {
  assistantRow: AssistantRowReservation;
  model: string;
  resume?: { hasToolCalls: boolean; onSaved: (reply: ChatMessage) => void };
};
type CompletedTurn = {
  retry: () => Promise<void>;
  sessionId: string;
  userMetadata?: string;
  recordUserTimelapse?: false;
  recordAssistantTimelapse?: false;
  assistantMessage?: ChatMessage;
  terminalWord?: FinalizingWord;
  closedWord?: ClosingWord;
  mastra?: boolean;
};

function stoppedAgentMetadata(
  metadata: ChatMessage["metadata"],
  approvalTimedOut: boolean,
): string {
  return JSON.stringify({
    ...parseMetadataRecord(metadata),
    stopped: true,
    ...(approvalTimedOut ? { stop_reason: "approval_timeout" } : {}),
  });
}

async function persistStoppedAgentTurn(
  deps: {
    persistCompletedTurn: (turn: CompletedTurn) => Promise<void>;
    debugLog: {
      warn: (scope: string, operation: string, detail: string) => void;
    };
    errorDetail: (error: unknown) => string;
  },
  turn: CompletedTurn,
): Promise<void> {
  try {
    await deps.persistCompletedTurn(turn);
  } catch (error) {
    deps.debugLog.warn(
      "ChatStore",
      "persist stopped agent turn",
      deps.errorDetail(error),
    );
    throw error;
  }
}

// 作者停止の後に保存する道具の列。停止の判定は control.stopCause のまま、呼ぶ時点で読む。
// 停止前の完了は読み取り・失敗も含め、停止後は承認対象の成功だけを加える。
export function createAuthorStopToolRecords(
  control: Pick<TurnControl, "aborted" | "stopCause" | "authorStopRequested">,
  input: {
    // 保存の列を使ってよいか（Mastra の経路と batch 再開では使わない）。
    savesStoppedTools: () => boolean;
    keepsAfterStopAllowed: () => boolean;
  },
) {
  const calls: ToolCallRecord[] = [];
  // 成功した提案と画面の操作の記録。予約も本文も無い新しい行の列から外す。
  const proposalAndUiSuccesses = new Set<ToolCallRecord>();
  let hasWrite = false;
  const isAuthorStop = (): boolean => control.stopCause === "author_stop";
  const savesTools = () => isAuthorStop() && input.savesStoppedTools();
  return {
    getAuthorStoppedTools: (): readonly ToolCallRecord[] | undefined =>
      savesTools() ? [...calls] : undefined,
    // 予約も本文も無い新しい行へ入れる列。成功した提案と画面の操作は外す。
    getNewRowAuthorStoppedTools: (): readonly ToolCallRecord[] | undefined =>
      savesTools()
        ? calls.filter((record) => !proposalAndUiSuccesses.has(record))
        : undefined,
    hasAuthorStoppedWrite: () => hasWrite && savesTools(),
    keepsAfterStop: (name: string): boolean =>
      PROTECTED_TOOLS.has(name) &&
      isAuthorStop() &&
      input.keepsAfterStopAllowed(),
    // 完了した呼び出しを保存の列へ控える。画面へ入れるかは呼び手の判定に従う。
    noteCompletion: (
      record: ToolCallRecord,
      succeededAfterStop?: boolean,
    ): void => {
      const write =
        succeededAfterStop !== undefined && PROTECTED_TOOLS.has(record.name);
      if (succeededAfterStop ? !isAuthorStop() || !write : control.aborted)
        return;
      calls.push(record);
      if (
        succeededAfterStop !== undefined &&
        PROPOSAL_AND_UI_TOOLS.has(record.name)
      )
        proposalAndUiSuccesses.add(record);
      if (write && !SOURCE_CHAT_MESSAGE_TOOLS.has(record.name)) hasWrite = true;
    },
    // 停止の後に完了した呼び出しは、停止の後も残す書込み（停止の後の成功）だけ画面へ入れる。
    dropsToolCompletion: (succeededAfterStop?: boolean): boolean =>
      control.aborted && !(succeededAfterStop === true && isAuthorStop()),
    // 作者の停止ボタンによる停止では、描画の前に届いた本文も画面へ反映してから保存を判定する。
    // ほかの停止（作品・会話の切替など）の後は、未反映の本文を画面へ入れない。
    dropsPendingText: (): boolean =>
      control.aborted && control.authorStopRequested !== true,
  };
}

export function createTurnRecovery(input: {
  runtime: ChatTurnRuntime;
  turnId: string;
  workspaceIdentity: ImeWorkspaceIdentity | null;
  projectId: string;
  userMessage: ChatMessage;
  userMessageAlreadySaved?: boolean;
  content: string;
  chatApi: Pick<
    ChatApi,
    | "addMessage"
    | "generateSessionTitle"
    | "getSessionForProject"
    | "saveMessagePrompt"
    | "updateSessionTitleIfAutomatic"
  >;
  get: ChatStoreActionPorts["get"];
  set: ChatStoreActionPorts["set"];
  sessionStore?: ChatStoreActionPorts;
  isCapturedWorkspaceCurrent: () => boolean;
  isCapturedProjectCurrent: () => boolean;
  isCurrentTurn: () => boolean;
  isAborted: () => boolean;
  transportStarted: () => boolean;
  control?: TurnControl;
  regeneration?: { keptCreatedAt: string | null } | null;
  isAgentPath: boolean;
  mastraInBackground?: () => boolean;
  titleRoute?: SessionTitleRoute | null;
  transport: string | null;
  getSessionId: () => string | null;
  chatScope: ChatState["chatScope"];
  scopeAnchorId: string | null;
  options?: { mentionedSceneIds?: string[] };
  assistantMessage: ChatMessage;
  getObservedResponseText: () => string;
  authorStop?: ReturnType<typeof createAuthorStopToolRecords>;
  model: string | null | undefined;
  routeModel: string | undefined;
  isAiFeatureBlockedByPolicy: (feature: "chat") => boolean;
  isWriteRestrictedByLicense: () => boolean;
  chatFailure: typeof chatFailure;
  aiFailureToastText: (key: string, message: string) => string;
  toast: {
    error: (message: string) => void;
    warning: (message: string) => void;
  };
  i18next: { t: (key: string) => string };
  debugLog: {
    error: (scope: string, operation: string, detail: string) => void;
    warn: (scope: string, operation: string, detail: string) => void;
  };
  errorDetail: (error: unknown) => string;
  agentRun?: AgentRunTurnHooks;
}): {
  persistAgentTurn: (input: {
    sessionId: string;
    userMetadata?: string;
    promptSnapshot: string;
    layers: LayerBreakdown[];
    totalTokens: number | null;
    model: string | null;
    route: ResolvedChatTurnRoute | null;
    assistantRow: AssistantRowReservation;
    lastMessage: ChatMessage | undefined;
    agentModel: string | undefined;
    agentTokensIn: number | null;
    agentTokensOut: number | null;
    metadata: string;
    hasToolCalls?: boolean;
    hasMastraToolCalls?: boolean;
    outputTruncated: boolean;
    /** 回が最後まで正常に終わった時だけ true。再生成の元の返答を置き換えてよいかの条件。 */
    completedNormally: boolean;
    terminalWord?: ClosingWord;
    mastraWord?: ClosingWord;
    memorySaved?: boolean;
    commitAssistantReplacement: () => Promise<void>;
    finalize: () => Promise<void>;
  }) => Promise<void>;
  finalizeAgentTurn: (input: {
    /** false なら題の自動生成（追加の AI 送信）をしない。 */
    generateTitle?: boolean;
    sessionId: string | null;
    lastMessage: ChatMessage | undefined;
    previousMessages: readonly ChatMessage[];
    content: string;
    model: string | undefined;
    provider: string | null | undefined;
    tokensIn: number | null;
    tokensOut: number | null;
    cacheTotals: InputTokenDriftTotals;
    cost: number | null;
    messageId: string;
    usageRoute: InputTokenRouteSnapshot | null;
    estimatorFamily: InputTokenEstimatorFamily;
    language: string;
    contextPlanDigest: string | null;
    titleLanguage: string;
  }) => void;
  persistCompletedTurn: (input: CompletedTurn) => Promise<void>;
  persistApprovalTimedOutReply: (input: {
    assistantRow: AssistantRowReservation;
    canPersist: () => boolean;
    showReply: (message: ChatMessage) => void;
  }) => Promise<void>;
  preserveFailedTurn: (
    error: unknown,
    failure: string,
    agent?: FailedAgent,
  ) => Promise<FailedTurnResult>;
  preserveFailedAnchoredTurn: (
    error: unknown,
    current?: ReturnType<ChatStoreActionPorts["get"]>,
  ) => Promise<boolean>;
  hasManualSessionTitleInStore: (sessionId: string) => boolean;
  hasManualSessionTitle: (
    sessionId: string,
    projectId: string,
  ) => Promise<boolean>;
  finalizeStoppedAgentTurnAfterTransport: (input: {
    canFinalize: () => boolean;
    set: ChatStoreActionPorts["set"];
    assistantMessageId: string;
    getSessionId: () => string | null;
    options?: { mentionedSceneIds?: string[] };
    userMessage: ChatMessage;
    content: string;
    getPromptSnapshot: () => string;
    getSystemPrompt: () => string;
    getLayers: () => LayerBreakdown[];
    getTokenCount: () => number | null;
    getModel: () => string;
    route: ResolvedChatTurnRoute | null;
    chatApi: Pick<ChatApi, "addMessage" | "saveMessagePrompt">;
    assistantRow: AssistantRowReservation;
    agentRun?: AgentRunTurnHooks;
    getStopCause?: () => ChatStopCause | undefined;
    persistCompletedTurn: (input: CompletedTurn) => Promise<void>;
    commitAssistantReplacement: () => Promise<void>;
    turnCoordinator: {
      transition: (control: TurnControl, state: "persisting") => boolean;
    };
    sendControl: TurnControl;
    debugLog: {
      warn: (scope: string, operation: string, detail: string) => void;
    };
    errorDetail: (error: unknown) => string;
  }) => Promise<boolean>;
} {
  const {
    runtime,
    turnId,
    workspaceIdentity,
    projectId,
    userMessage,
    content,
    chatApi,
    get,
    agentRun,
  } = input;
  const persistCompletedTurn = async (turn: CompletedTurn): Promise<void> => {
    const { terminalWord, closedWord } = turn;
    const mastraRun =
      AGENT_RUN_NOTIFY_ENABLED && turn.mastra && workspaceIdentity?.path
        ? adoptTurnAgentRun({
            mastra: true,
            operationId: turnId,
            projectId,
            expectedWorkspacePath: workspaceIdentity.path,
            chatSessionId: turn.sessionId,
            assistantMessageId: input.assistantMessage.id,
          })
        : undefined;
    let mastraEnded = false;
    await runtime.persistCompletedTurn({
      turnId,
      workspaceIdentity,
      projectId,
      sessionId: turn.sessionId,
      userMessage: {
        ...userMessage,
        sessionId: turn.sessionId,
        content,
        ...(turn.userMetadata ? { metadata: turn.userMetadata } : {}),
      },
      ...(turn.assistantMessage
        ? {
            assistantMessage: {
              ...turn.assistantMessage,
              sessionId: turn.sessionId,
            },
          }
        : {}),
      onRegister: () => {
        const reservation = reserveChatMessageAdds([
          ...(input.userMessageAlreadySaved ||
          turn.recordUserTimelapse === false
            ? []
            : [
                {
                  projectId,
                  sessionId: turn.sessionId,
                  messageId: userMessage.id,
                  role: "user",
                  text: content,
                  createdAt: userMessage.createdAt,
                },
              ]),
          ...(turn.assistantMessage && turn.recordAssistantTimelapse !== false
            ? [
                {
                  projectId,
                  sessionId: turn.sessionId,
                  messageId: turn.assistantMessage.id,
                  role: turn.assistantMessage.role,
                  text: turn.assistantMessage.content,
                  model: turn.assistantMessage.model,
                  createdAt: turn.assistantMessage.createdAt,
                },
              ]
            : []),
        ]);
        return {
          onPersisted: reservation.commit,
          onDiscarded: () => {
            try {
              reservation.discard();
            } finally {
              // 保存の再試行を打ち切った時だけ閉じる。
              if (mastraRun && !mastraEnded) {
                mastraEnded = true;
                void mastraRun.closed("record_failed").catch(() => {});
              }
            }
          },
        };
      },
      retry: async () => {
        // A completed turn can predate a later retrying lifecycle. Emit both
        // durability boundaries in whichever transition drains the retained payload.
        advanceActiveLifecycleTransition("old-stream-completed");
        if (!mastraRun && agentRun && terminalWord) {
          try {
            await agentRun.finalizing(terminalWord);
          } catch {
            // The notification must not prevent saving the turn.
          }
        }
        try {
          await turn.retry();
        } catch (error) {
          throw error instanceof ChatTurnPersistenceError
            ? error
            : new ChatTurnPersistenceError(error);
        }
        advanceActiveLifecycleTransition("old-scope-persisted");
        const hooks = mastraRun ?? agentRun;
        if (hooks && !mastraEnded && (terminalWord || closedWord)) {
          mastraEnded = !!mastraRun;
          try {
            if (closedWord) await hooks.closed(closedWord);
            else {
              if (mastraRun && terminalWord)
                await mastraRun.finalizing(terminalWord);
              await hooks.finalized();
            }
          } catch {
            // The saved turn must not be retried because of a notification.
          }
        }
      },
    });
  };

  const sessionStore = input.sessionStore ?? input;
  const hasManualSessionTitleInStore = (sessionId: string): boolean => {
    const session = sessionStore
      .get()
      .sessions.find((candidate) => candidate.id === sessionId);
    return Boolean(session && session.titleManual !== 0);
  };
  const hasManualSessionTitle = async (
    sessionId: string,
    sessionProjectId: string,
  ): Promise<boolean> => {
    if (hasManualSessionTitleInStore(sessionId)) return true;
    const session = await chatApi.getSessionForProject(
      sessionId,
      sessionProjectId,
    );
    return (
      hasManualSessionTitleInStore(sessionId) ||
      Boolean(session && session.titleManual !== 0)
    );
  };

  const writable = () =>
    input.isCapturedWorkspaceCurrent() &&
    input.isCapturedProjectCurrent() &&
    !input.isAiFeatureBlockedByPolicy("chat") &&
    !input.isWriteRestrictedByLicense();
  const canPreserve = () =>
    input.transportStarted() &&
    !input.isAborted() &&
    input.isCurrentTurn() &&
    writable() &&
    canScheduleQuiescenceMutation();

  // pending は保存待ちの通知済み。送信失敗の通知と重ねない。
  const preserveFailedTurn = async (
    error: unknown,
    failure: string,
    agent?: FailedAgent,
  ): Promise<FailedTurnResult> => {
    const sessionId = input.getSessionId();
    const rows = input.control?.rows;
    if (error instanceof ChatTurnPersistenceError) return "skipped";
    if (
      !sessionId ||
      !canPreserve() ||
      (agent && failureWord(error) === "abandoned") ||
      parseMetadataRecord(rows?.user.metadata).runtime_error ===
        CLI_INPUT_RETURNED
    ) {
      // 保存に進まない回も、予約済みの行を確定して閉じる。再開は呼び手が閉じる。
      if (agent && !agent.resume)
        await agent.assistantRow.finalizeAfterFailure(
          error,
          failure,
          agent.model,
          agentRun,
        );
      return "skipped";
    }

    const userMetadata =
      userMessage.metadata ?? mentionedScenesMetadata(input.options);
    const reply = rows?.assistant ?? input.assistantMessage;
    const text = agent ? reply.content : input.getObservedResponseText();
    const reserved = agent?.assistantRow.reserved;
    const regeneration = reserved ? null : input.regeneration;
    const failedAssistant =
      text || reserved || agent?.resume?.hasToolCalls
        ? {
            ...reply,
            sessionId,
            content: text,
            model: agent?.model ?? input.routeModel ?? input.model ?? null,
            metadata: JSON.stringify({
              ...parseMetadataRecord(reply.metadata),
              runtime_error: failure,
            }),
            createdAt: regeneration
              ? (regeneration.keptCreatedAt ?? new Date().toISOString())
              : reply.createdAt,
          }
        : undefined;
    if (input.control)
      runtime.coordinator.transition(input.control, "persisting");
    if (failedAssistant && rows) {
      rows.assistant = failedAssistant;
      input.set((state) => {
        const messages = state.messages.map((row) =>
          row.id === reply.id ? failedAssistant : row,
        );
        return {
          messages: regeneration
            ? settleReplyRow(messages, reply.id, failedAssistant.createdAt)
            : messages,
        };
      });
    }
    // 登録済みの保存は、完了した回と同じく静止時や設定の変更後にも流す。
    // 書込み先の作品と作業場は、各行の直前に照合する。
    const assertSameTarget = () => {
      if (
        !input.isCapturedWorkspaceCurrent() ||
        !input.isCapturedProjectCurrent() ||
        !canScheduleQuiescenceMutation({ preexistingDraft: true })
      )
        throw new Error(
          input.i18next.t("chat.pendingCompletedTurnPersistence"),
        );
    };
    const retry = createRetryableCompletedTurnPersistence({
      persistUser: async () => {
        // 再開は DB の行を確かめ済み。作り直しは chatApi が行の有無を確かめる。
        if (agent?.resume && input.userMessageAlreadySaved) return;
        assertSameTarget();
        await chatApi.addMessage(sessionId, "user", content, {
          id: userMessage.id,
          createdAt: userMessage.createdAt,
          recordTimelapse: false,
          ...(userMetadata ? { metadata: userMetadata } : {}),
        });
      },
      persistAssistant: async () => {
        if (!failedAssistant) return;
        assertSameTarget();
        const extra = {
          model: failedAssistant.model || undefined,
          metadata: failedAssistant.metadata,
        };
        if (agent) {
          // 予約の確定も同じ再試行に含め、書込みの失敗を呼び手へ返す。
          const saved = await agent.assistantRow.persist(sessionId, text, {
            ...extra,
            ...(regeneration ? { settledAt: failedAssistant.createdAt } : {}),
          });
          agent.resume?.onSaved(saved);
        } else {
          await chatApi.addMessage(sessionId, "assistant", text, {
            ...extra,
            id: failedAssistant.id,
            createdAt: failedAssistant.createdAt,
            recordTimelapse: false,
          });
        }
      },
    });
    try {
      await persistCompletedTurn({
        retry,
        sessionId,
        ...(userMetadata ? { userMetadata } : {}),
        ...(failedAssistant ? { assistantMessage: failedAssistant } : {}),
        ...(text ? {} : { recordAssistantTimelapse: false as const }),
        // 再開印は、返答の書込みが完了してから閉じる通知で外す。
        ...(agent ? { closedWord: failureWord(error) } : {}),
      });
      return "saved";
    } catch (persistenceError) {
      input.debugLog.error(
        "ChatStore",
        "preserve failed turn",
        input.errorDetail(persistenceError),
      );
      input.toast.error(
        input.i18next.t("chat.pendingCompletedTurnPersistence"),
      );
      return "pending";
    }
  };

  const preserveFailedAnchoredTurn = async (
    error: unknown,
    current = get(),
  ): Promise<boolean> => {
    const anchoredScope =
      input.chatScope === "folder" ||
      input.chatScope === "codex" ||
      input.chatScope === "snippet";
    if (
      input.isAgentPath ||
      input.transport !== "http" ||
      !input.getSessionId() ||
      !anchoredScope ||
      !input.scopeAnchorId ||
      current.chatScope !== input.chatScope ||
      current.scopeAnchorId === null ||
      current.scopeAnchorId === input.scopeAnchorId ||
      current.activeProjectId !== projectId ||
      !canPreserve()
    )
      return false;

    if (error instanceof ChatTurnPersistenceError) {
      input.toast.error(
        input.i18next.t("chat.pendingCompletedTurnPersistence"),
      );
      return true;
    }
    const { kind, msg, fixed } = input.chatFailure(error);
    const failureMessage = fixed ?? msg;
    if ((await preserveFailedTurn(error, failureMessage)) === "pending")
      return true;

    if (fixed || kind === "context") {
      input.toast.error(failureMessage);
    } else if (kind === "auth") {
      input.toast.error(input.i18next.t("chat.invalidApiKey"));
    } else if (kind === "rate_limit") {
      input.toast.warning(input.i18next.t("chat.rateLimited"));
    } else if (kind === "network") {
      input.toast.error(input.i18next.t("chat.networkError"));
    } else {
      input.toast.error(
        input.aiFailureToastText("chat.sendFailed", failureMessage),
      );
    }
    return true;
  };

  // 次の送信が中断されて結果がない場合も、成功した書込みがあれば完了の列を使う。
  // 予約も本文も無い新しい行は、成功した提案と画面の操作を外した列にする。
  function metadataForPersistence(
    metadata: string,
    content: string | undefined,
    reserved: boolean,
  ): string {
    if (content) return metadata;
    const calls = reserved
      ? input.authorStop?.getAuthorStoppedTools()
      : input.authorStop?.getNewRowAuthorStoppedTools();
    if (!calls) return metadata;
    const parsed = parseMetadataRecord(metadata);
    if (
      !input.authorStop?.hasAuthorStoppedWrite() &&
      (!Array.isArray(parsed.tool_calls) || !parsed.tool_calls.length)
    )
      return metadata;
    return JSON.stringify({ ...parsed, tool_calls: calls });
  }

  const finalizeStoppedAgentTurnAfterTransport = async (args: {
    canFinalize: () => boolean;
    set: ChatStoreActionPorts["set"];
    assistantMessageId: string;
    getSessionId: () => string | null;
    options?: { mentionedSceneIds?: string[] };
    userMessage: ChatMessage;
    content: string;
    getPromptSnapshot: () => string;
    getSystemPrompt: () => string;
    getLayers: () => LayerBreakdown[];
    getTokenCount: () => number | null;
    getModel: () => string;
    route: ResolvedChatTurnRoute | null;
    chatApi: Pick<ChatApi, "addMessage" | "saveMessagePrompt">;
    assistantRow: AssistantRowReservation;
    agentRun?: AgentRunTurnHooks;
    getStopCause?: () => ChatStopCause | undefined;
    persistCompletedTurn: (input: CompletedTurn) => Promise<void>;
    commitAssistantReplacement: () => Promise<void>;
    turnCoordinator: {
      transition: (control: TurnControl, state: "persisting") => boolean;
    };
    sendControl: TurnControl;
    debugLog: {
      warn: (scope: string, operation: string, detail: string) => void;
    };
    errorDetail: (error: unknown) => string;
  }): Promise<boolean> => {
    if (!args.canFinalize()) return false;
    const word = args.agentRun && terminalWordForStop(args.getStopCause?.());
    if (
      word &&
      word !== "author_stop" &&
      word !== "abandoned" &&
      args.agentRun?.recorded()
    ) {
      try {
        await args.agentRun.closed(word);
      } catch {
        // 通知が失敗しても、記録済みの切替では行を保存しない。
      }
      return true;
    }
    const sessionId = args.getSessionId();
    const rows = args.sendControl.rows;
    const latestAssistant = rows?.assistant ?? input.assistantMessage;
    const approvalTimedOut = args.sendControl.stopReason === "approval_timeout";
    const stoppedMetadata = stoppedAgentMetadata(
      latestAssistant.metadata,
      approvalTimedOut,
    );
    const userMetadata =
      args.options?.mentionedSceneIds &&
      args.options.mentionedSceneIds.length > 0
        ? JSON.stringify({
            mentioned_scene_ids: args.options.mentionedSceneIds,
          })
        : undefined;
    const promptSnapshot = args.getPromptSnapshot() || args.getSystemPrompt();
    const persistedMetadata = metadataForPersistence(
      stoppedMetadata,
      latestAssistant.content,
      args.assistantRow.reserved,
    );
    const hasReplacement =
      Boolean(latestAssistant.content) || args.assistantRow.reserved;
    const writeOnly =
      !latestAssistant.content && input.authorStop?.hasAuthorStoppedWrite();
    const stopped = { ...latestAssistant, metadata: persistedMetadata };
    if (rows) rows.assistant = stopped;
    args.set((state) => ({
      messages: state.messages.map((message) =>
        message.id === args.assistantMessageId ? stopped : message,
      ),
    }));
    const recoverableStoppedAssistant =
      latestAssistant.role === "assistant" &&
      (latestAssistant.content || approvalTimedOut || writeOnly) &&
      sessionId
        ? {
            ...latestAssistant,
            sessionId,
            model: args.getModel() || null,
            metadata: persistedMetadata,
          }
        : undefined;
    args.turnCoordinator.transition(args.sendControl, "persisting");
    // 置き換えの判定は replacesOriginalReply（途中切れ・停止・上限で同じ）。
    // 時刻は保存の再試行で変えないよう、再試行の外で一度だけ決める。
    const replacesOriginal = replacesOriginalReply({
      reserved: args.assistantRow.reserved,
      normalEnd: false,
      hasBody: Boolean(latestAssistant.content),
      approvalTimedOut,
    });
    const settledAt = replacesOriginal
      ? undefined
      : args.assistantRow.keptCreatedAt();
    const retry = createRetryableCompletedTurnPersistence({
      persistUser: async () => {
        if (!sessionId) return;
        await args.chatApi.addMessage(sessionId, "user", args.content, {
          id: args.userMessage.id,
          createdAt: args.userMessage.createdAt,
          recordTimelapse: false,
          ...(userMetadata ? { metadata: userMetadata } : {}),
        });
        if (promptSnapshot) {
          void args.chatApi
            .saveMessagePrompt(args.userMessage.id, {
              systemPrompt: promptSnapshot,
              layers: args.getLayers(),
              totalTokens: args.getTokenCount(),
              model: args.getModel() || null,
              provider: args.route?.provider ?? null,
              contextWindow: args.route?.contextWindow ?? null,
            })
            .catch((error) =>
              args.debugLog.warn(
                "ChatStore",
                "saveMessagePrompt",
                args.errorDetail(error),
              ),
            );
        }
      },
      ...(sessionId &&
      (hasReplacement || approvalTimedOut || recoverableStoppedAssistant)
        ? {
            persistAssistant: async () => {
              await args.assistantRow.persist(
                sessionId,
                latestAssistant.content,
                {
                  model: args.getModel() || undefined,
                  metadata: persistedMetadata,
                  ...(settledAt ? { settledAt } : {}),
                },
              );
              if (replacesOriginal) await args.commitAssistantReplacement();
            },
          }
        : {}),
    });
    await persistStoppedAgentTurn(args, {
      retry,
      sessionId: sessionId!,
      ...(word === "author_stop"
        ? { terminalWord: word }
        : { closedWord: word }),
      ...(userMetadata ? { userMetadata } : {}),
      ...(writeOnly ? { recordAssistantTimelapse: false } : {}),
      ...(recoverableStoppedAssistant
        ? { assistantMessage: recoverableStoppedAssistant }
        : {}),
    });
    return true;
  };

  return {
    async persistApprovalTimedOutReply({
      assistantRow,
      canPersist,
      showReply,
    }) {
      const metadata = stoppedAgentMetadata(
        input.assistantMessage.metadata,
        true,
      );
      const assistantMessage = {
        ...input.assistantMessage,
        content: input.getObservedResponseText(),
        model: input.routeModel,
        metadata,
      };
      const { sessionId } = assistantMessage;
      try {
        showReply(assistantMessage);
        await persistStoppedAgentTurn(
          {
            persistCompletedTurn,
            debugLog: input.debugLog,
            errorDetail: input.errorDetail,
          },
          {
            sessionId,
            assistantMessage,
            recordUserTimelapse: false,
            retry: async () => {
              if (!canPersist())
                throw new Error("再開した回の権限が変わりました");
              await assistantRow.persist(sessionId, assistantMessage.content, {
                model: assistantMessage.model,
                metadata,
              });
            },
          },
        );
      } finally {
        // 保存を再試行する場合にも終了通知は最初の一度に限る。
        await agentRun?.closed("abandoned").catch(() => {});
      }
    },
    persistAgentTurn(turn) {
      const metadata = metadataForPersistence(
        turn.metadata,
        turn.lastMessage?.content,
        turn.assistantRow.reserved,
      );
      const writeOnly =
        !turn.lastMessage?.content && input.authorStop?.hasAuthorStoppedWrite();
      // 予約も本文も無い新しい行は、画面の行も保存と同じ列にする（開き直しても中身が変わらないように）。
      if (
        !turn.lastMessage?.content &&
        !turn.assistantRow.reserved &&
        metadata !== turn.metadata
      ) {
        const id = turn.lastMessage?.id;
        input.set((s) => ({
          messages: s.messages.map((message) =>
            message.id === id ? { ...message, metadata } : message,
          ),
        }));
      }
      // 再生成の元の返答の置き換えは replacesOriginalReply で決める（書き込み tool の出典行がある回は終わり方によらず置き換える）。
      const replacesAssistant = replacesOriginalReply({
        reserved: turn.assistantRow.reserved,
        normalEnd: turn.completedNormally,
        hasBody:
          Boolean(turn.lastMessage?.content) || Boolean(turn.hasToolCalls),
      });
      // 作り直しの元の返答を残す行（途中で切れた・停止した）は、予約の時の並びで決めた時刻にする。
      // 作り直しでない回は予約の側で元の時刻のまま保存する（regeneratesReply）。
      const settledAt = replacesAssistant
        ? undefined
        : turn.assistantRow.keptCreatedAt();
      const savesAssistant =
        turn.sessionId &&
        turn.lastMessage?.role === "assistant" &&
        (turn.lastMessage?.content ||
          turn.assistantRow.reserved ||
          turn.hasToolCalls ||
          turn.outputTruncated ||
          turn.hasMastraToolCalls ||
          writeOnly);
      const persistRows = shouldPersistChatTurnInRenderer(turn.memorySaved);
      const retry = createRetryableCompletedTurnPersistence({
        persistUser: async () => {
          if (!persistRows || !turn.sessionId) return;
          await chatApi.addMessage(turn.sessionId, "user", content, {
            id: userMessage.id,
            createdAt: userMessage.createdAt,
            recordTimelapse: false,
            ...(turn.userMetadata ? { metadata: turn.userMetadata } : {}),
          });
          if (turn.promptSnapshot) {
            // Cache/plain のうち最後の Agent iteration が実際に送った
            // system representation を、user行の確定後に保存する。
            void chatApi
              .saveMessagePrompt(userMessage.id, {
                systemPrompt: turn.promptSnapshot,
                layers: turn.layers,
                totalTokens: turn.totalTokens,
                model: turn.model || null,
                provider: turn.route?.provider ?? null,
                contextWindow: turn.route?.contextWindow ?? null,
              })
              .catch((error) =>
                input.debugLog.warn(
                  "ChatStore",
                  "saveMessagePrompt",
                  input.errorDetail(error),
                ),
              );
          }
        },
        ...(persistRows && savesAssistant
          ? {
              persistAssistant: async () => {
                await turn.assistantRow.persist(
                  turn.sessionId,
                  turn.lastMessage?.content ?? "",
                  {
                    model: turn.agentModel,
                    tokensIn: turn.agentTokensIn ?? undefined,
                    tokensOut: turn.agentTokensOut ?? undefined,
                    metadata,
                    ...(settledAt ? { settledAt } : {}),
                  },
                );
              },
            }
          : {}),
        finalize: async () => {
          if (savesAssistant && replacesAssistant)
            await turn.commitAssistantReplacement();
          await turn.finalize();
        },
      });
      const assistantMessage =
        turn.lastMessage?.role === "assistant" &&
        (turn.lastMessage.content || turn.outputTruncated || writeOnly) &&
        turn.sessionId
          ? {
              ...turn.lastMessage,
              sessionId: turn.sessionId,
              model: turn.agentModel ?? null,
              tokensIn: turn.agentTokensIn ?? null,
              tokensOut: turn.agentTokensOut ?? null,
              metadata,
            }
          : undefined;
      const word = turn.mastraWord ?? turn.terminalWord;
      return persistCompletedTurn({
        retry,
        sessionId: turn.sessionId,
        mastra: !!turn.mastraWord,
        ...(word &&
        isFinalizingWord(word) &&
        (savesAssistant || (!turn.mastraWord && word === "author_stop"))
          ? { terminalWord: word }
          : { closedWord: word }),
        ...(turn.userMetadata ? { userMetadata: turn.userMetadata } : {}),
        ...(writeOnly ? { recordAssistantTimelapse: false } : {}),
        ...(assistantMessage ? { assistantMessage } : {}),
      });
    },

    finalizeAgentTurn(turn) {
      if (
        !turn.sessionId ||
        turn.lastMessage?.role !== "assistant" ||
        !turn.lastMessage.content
      ) {
        return;
      }
      // N4: エージェントターンの usage を台帳にも記録
      // (cost は OpenRouter 実値)。
      void recordAiUsage({
        surface: "agent",
        model: turn.model,
        provider: turn.provider,
        projectId,
        tokensIn: turn.tokensIn,
        tokensOut: turn.tokensOut,
        cacheReadTokens: turn.cacheTotals.cacheReadTokens,
        cacheWriteTokens: turn.cacheTotals.cacheWriteTokens,
        costUsd: turn.cost,
        traceId: turn.messageId,
        refId: turn.messageId,
        metadata: turn.usageRoute
          ? buildInputTokenDriftMetadata({
              scope: "agent-parent",
              projectId,
              route: turn.usageRoute,
              estimatorFamily: turn.estimatorFamily,
              language: turn.language,
              contextPlanDigest: turn.contextPlanDigest,
              totals: turn.cacheTotals,
            })
          : null,
      });

      const firstAgentResponse =
        turn.previousMessages.filter((message) => message.role === "assistant")
          .length === 0;
      const currentSession = get().sessions.find(
        (session) => session.id === turn.sessionId,
      );
      // Mastra の回が裏で完了した時は、題名を付けない（master と同じ。AI への送信を増やさない）。
      if (
        turn.generateTitle === false ||
        input.mastraInBackground?.() ||
        !firstAgentResponse ||
        currentSession?.titleManual !== 0 ||
        hasManualSessionTitleInStore(turn.sessionId)
      ) {
        return;
      }
      const titleGeneration = chatApi
        .generateSessionTitle(
          content,
          turn.lastMessage.content,
          input.titleRoute ?? null,
          turn.titleLanguage,
          projectId,
        )
        .then(async (title) => {
          if (!title) title = content.slice(0, 30);
          const updated = await chatApi.updateSessionTitleIfAutomatic(
            turn.sessionId!,
            title,
          );
          if (!updated) return;
          if (
            (await hasManualSessionTitle(turn.sessionId!, projectId)) ||
            hasManualSessionTitleInStore(turn.sessionId!)
          ) {
            return;
          }
          if (
            !input.isCapturedWorkspaceCurrent() ||
            !input.isCapturedProjectCurrent()
          )
            return;
          sessionStore.set((state) => ({
            sessions: state.sessions.map((session) =>
              session.id === turn.sessionId && session.projectId === projectId
                ? { ...session, title }
                : session,
            ),
          }));
        })
        .catch((error) => {
          const detail = input.errorDetail(error);
          const log = /IPC_\w+_CANCELLED/.test(detail)
            ? input.debugLog.warn // a lifecycle switch cancelled it
            : input.debugLog.error;
          log("ChatStore", "agent title generation", detail);
        });
      void runtime.trackTurn(titleGeneration);
    },

    persistCompletedTurn,
    preserveFailedTurn,
    preserveFailedAnchoredTurn,
    hasManualSessionTitleInStore,
    hasManualSessionTitle,
    finalizeStoppedAgentTurnAfterTransport,
  };
}
