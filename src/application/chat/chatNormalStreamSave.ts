import type * as chatApi from "@/features/chat/chatApi";
import type { codexAppApi } from "@/features/chat/lazyRuntimeApi";
import type { CodexAppItem } from "@/features/chat/codexAppApi";
import type { ChatMessage } from "@/features/chat/chatTypes";
import type {
  LayerBreakdown,
  ProjectContext,
} from "@/features/chat/contextBuilder";
import type { ResolvedChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import type {
  TurnControl,
  TurnCoordinator,
} from "@/features/chat/turn/turnCoordinator";
import type { StreamCompletion } from "@/features/chat/transportExecutionHandle";
import type { WorkspaceIdentity } from "@/runtime/workspaceIdentity";
import type { debugLog, errorDetail } from "@/lib/debugLog";
import type { ChatState } from "./chatStoreTypes";
import type { ChatStoreSet } from "./chatStoreActionPorts";
import { replacesOriginalReply } from "./chatAssistantRowReservation";
import { settleReplyRow } from "./chatTurnUserRow";
import type { ChatTurnPreflightResult } from "./chatTurnPreflight";
import type { ChatTurnRuntime } from "./chatTurnRuntime";
import type { captureSessionTitleRole } from "./chatTurnRouting";
import type {
  classifyStreamEnd,
  createRetryableCompletedTurnPersistence,
  isTruncatedStopReason,
  mentionedScenesMetadata,
  streamAssistantMetadata,
} from "./chatStoreSupport";
import type {
  createCompletedCodexBinding,
  createNormalTurnFinalize,
} from "./chatNormalTurnFinalize";

/** 通常の返答の保存に使う、送信の場の値（呼び手の値をそのまま渡す）。 */
export type NormalStreamSaveInput = {
  assistantMsg: ChatMessage;
  chatApi: typeof chatApi;
  chatDurationMs: number;
  chatModel: string;
  classifyStreamEnd: typeof classifyStreamEnd;
  codexAppApi: typeof codexAppApi;
  codexHistoryRevision: string | null;
  codexItems: Map<string, CodexAppItem>;
  codexThreadId: string | undefined;
  codexTurnId: string | undefined;
  codexWarnings: string[];
  commitAssistantReplacement: (
    mayReplace?: (() => boolean) | undefined,
  ) => Promise<void>;
  content: string;
  createCompletedCodexBinding: typeof createCompletedCodexBinding;
  createNormalTurnFinalize: typeof createNormalTurnFinalize;
  createRetryableCompletedTurnPersistence: typeof createRetryableCompletedTurnPersistence;
  debugLog: typeof debugLog;
  errorDetail: typeof errorDetail;
  finalizeStreamingDraft: (metadata?: string | undefined) => void;
  get: () => ChatState;
  hasManualSessionTitle: (
    sessionId: string,
    projectId: string,
  ) => Promise<boolean>;
  hasManualSessionTitleInStore: (sessionId: string) => boolean;
  info: StreamCompletion;
  isCodexAppServer: boolean;
  isFirstResponse: boolean;
  isTruncatedStopReason: typeof isTruncatedStopReason;
  mastraInBackground: () => boolean;
  memorySaved: boolean | undefined;
  mentionedScenesMetadata: typeof mentionedScenesMetadata;
  observedResponseText: string;
  options: Parameters<ChatState["sendMessage"]>[2];
  preflight: ChatTurnPreflightResult;
  priorHistoryMessages: ChatMessage[];
  projectCtx: ProjectContext;
  rowApi: typeof chatApi;
  sendControl: TurnControl;
  sendTurnId: string;
  sentContextLayers: LayerBreakdown[];
  sentContextTokenCount: number | null;
  sentSystemPrompt: string;
  sessionIdForPersist: string | null;
  set: ChatStoreSet;
  streamAssistantMetadata: typeof streamAssistantMetadata;
  thinkingAccumulator: string;
  titleEligibleAtTurnStart: boolean;
  titleRoute: ReturnType<ReturnType<typeof captureSessionTitleRole>>;
  turnCoordinator: TurnCoordinator;
  turnProjectId: string;
  turnRoute: ResolvedChatTurnRoute | null;
  turnRuntime: ChatTurnRuntime;
  turnWorkspaceIdentity: WorkspaceIdentity | null;
  userMsg: ChatMessage;
};

/**
 * 通常ストリームの完了時の保存の組み立て。本体の行は、もとの chatTurnStoreActions.ts の
 * 同じ場所から移したもの（名前も動きも変えていない）。
 */
// prettier-ignore
export function persistNormalStreamReply(input: NormalStreamSaveInput) {
  const {
    assistantMsg,
    chatApi,
    chatDurationMs,
    chatModel,
    classifyStreamEnd,
    codexAppApi,
    codexHistoryRevision,
    codexItems,
    codexThreadId,
    codexTurnId,
    codexWarnings,
    commitAssistantReplacement,
    content,
    createCompletedCodexBinding,
    createNormalTurnFinalize,
    createRetryableCompletedTurnPersistence,
    debugLog,
    errorDetail,
    finalizeStreamingDraft,
    get,
    hasManualSessionTitle,
    hasManualSessionTitleInStore,
    info,
    isCodexAppServer,
    isFirstResponse,
    isTruncatedStopReason,
    mastraInBackground,
    memorySaved,
    mentionedScenesMetadata,
    observedResponseText,
    options,
    preflight,
    priorHistoryMessages,
    projectCtx,
    rowApi,
    sendControl,
    sendTurnId,
    sentContextLayers,
    sentContextTokenCount,
    sentSystemPrompt,
    sessionIdForPersist,
    set,
    streamAssistantMetadata,
    thinkingAccumulator,
    titleEligibleAtTurnStart,
    titleRoute,
    turnCoordinator,
    turnProjectId,
    turnRoute,
    turnRuntime,
    turnWorkspaceIdentity,
    userMsg,
  } = input;
  const outputTruncated = isTruncatedStopReason(info.stopReason);
  const chatMetadata = streamAssistantMetadata({
    stopReason: info.stopReason,
    regenerating: !!preflight.replacementAssistantMessageId,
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

  finalizeStreamingDraft(chatMetadata);

  const completedCodexBinding = createCompletedCodexBinding({
    transport: sendControl.transport,
    stopReason: info.stopReason,
    codexHistoryRevision,
    codexThreadId,
    codexTurnId,
    get,
    priorHistoryMessages,
    userMsg,
    assistantMsg,
  });

  const lastMsg = get().messages.find(
    (message) => message.id === assistantMsg.id,
  ) ?? {
    ...assistantMsg,
    content: observedResponseText,
  };
  const userMetadata = mentionedScenesMetadata(options);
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
  // 時刻は保存の再試行で変えないよう、再試行の外で一度だけ決める（作り直しの元の返答を残す回だけ、予約の時の並びで決めた時刻）。
  const { replacesOriginal, settles, createdAt } = normalStreamReplyTime({
    regenerates: !!preflight.replacementAssistantMessageId,
    normalEnd: classifyStreamEnd(info.stopReason) === "normal",
    hasBody: Boolean(lastMsg.content),
    createdAt: assistantMsg.createdAt,
    // 記憶を保存した回は、main が行を保存して時刻も決めるので、仕上げの時刻にする。
    keptCreatedAt: memorySaved
      ? null
      : (preflight.regeneration?.keptCreatedAt ?? null),
  });
  const persistToDb = createRetryableCompletedTurnPersistence({
    persistUser: async () => {
      if (!sessionIdForPersist || memorySaved) return;
      await rowApi.addMessage(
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
    if (settles) settleReplyInStore(set, assistantMsg.id, createdAt);
            if (!memorySaved)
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
                  ...(chatMetadata
                    ? { metadata: chatMetadata }
                    : {}),
                  createdAt,
                  recordTimelapse: false,
                },
              );
            if (replacesOriginal)
              await commitAssistantReplacement();
          },
        }
      : {}),
    finalize: createNormalTurnFinalize({
      sessionIdForPersist,
      completedCodexBinding,
      get,
      set,
      chatApi,
      codexAppApi,
      turnRuntime,
      turnProjectId,
      sendTurnId,
      titleEligibleAtTurnStart,
      mastraInBackground,
      isFirstResponse,
      lastMsg,
      content,
      titleRoute,
      projectCtx,
      isCodexAppServer,
      turnWorkspaceIdentity,
      hasManualSessionTitle,
      hasManualSessionTitleInStore,
      debugLog,
      errorDetail,
    }),
  });
  return { persistToDb, recoverableAssistant, userMetadata };
}

/**
 * 通常の保存の置き換えと時刻。作り直しの元の返答を残す回は、元の返答の後ろに行があれば
 * 後ろの行との間の時刻（予約の時の並びで決めた値）、無ければ仕上げの時刻にし、店の行も移す
 * （時刻は保存の再試行で変えないよう、呼び手が再試行の外で一度だけ使う）。
 */
export function normalStreamReplyTime(turn: {
  regenerates: boolean;
  normalEnd: boolean;
  hasBody: boolean;
  createdAt: string;
  keptCreatedAt: string | null;
}): { replacesOriginal: boolean; settles: boolean; createdAt: string } {
  const replacesOriginal = replacesOriginalReply({
    reserved: false,
    normalEnd: turn.normalEnd,
    hasBody: turn.hasBody,
  });
  const settles = turn.regenerates && !replacesOriginal;
  return {
    replacesOriginal,
    settles,
    createdAt: settles
      ? (turn.keptCreatedAt ?? new Date().toISOString())
      : turn.createdAt,
  };
}

/** 店の行を、返答の新しい時刻に合わせて時刻の順の位置へ移す。 */
export function settleReplyInStore(
  set: ChatStoreSet,
  replyId: string,
  createdAt: string,
): void {
  set((s) => ({ messages: settleReplyRow(s.messages, replyId, createdAt) }));
}
