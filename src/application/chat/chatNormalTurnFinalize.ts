// 通常経路（非 Agent）の回を保存した後の処理：Codex App Server の履歴の版と、
// 最初の応答のあとの題の自動生成。
import type * as chatApi from "@/features/chat/chatApi";
import type { ChatMessage } from "@/features/chat/chatTypes";
import {
  buildCodexBootstrapHistory,
  computeChatHistoryRevision,
} from "@/features/chat/historyRevision";
import type { codexAppApi } from "@/features/chat/lazyRuntimeApi";
import type { SessionTitleRoute } from "@/features/chat/chatContentGeneration";
import type { TurnTransport } from "@/features/chat/turn/turnCoordinator";
import type { ImeWorkspaceIdentity } from "@/features/ime/workspaceScope";
import type { debugLog, errorDetail } from "@/lib/debugLog";
import { sendableHistory } from "./chatAssistantRowReservation";
import type { ChatTurnStorePorts } from "./chatStoreActionPorts";
import type { fetchRequiredProjectContext } from "./chatStoreSupport";
import type { createTurnRecovery } from "./chatTurnRecovery";
import type { ChatTurnRuntime } from "./chatTurnRuntime";

export { buildCodexBootstrapHistory, computeChatHistoryRevision };

/**
 * この回が 2 通とも保存できたら進める Codex の履歴の版。対象外の回は null。
 * 次の版の計算はこの呼び出しの時点の本文で始める。
 */
export function createCompletedCodexBinding({
  transport,
  stopReason,
  codexHistoryRevision,
  codexThreadId,
  codexTurnId,
  get,
  priorHistoryMessages,
  userMsg,
  assistantMsg,
}: {
  transport: TurnTransport;
  stopReason: string;
  codexHistoryRevision: string | null;
  codexThreadId: string | undefined;
  codexTurnId: string | undefined;
  get: ChatTurnStorePorts["get"];
  priorHistoryMessages: ChatMessage[];
  userMsg: ChatMessage;
  assistantMsg: ChatMessage;
}) {
  // A binding stores the history that existed before this turn. Once
  // both messages are durable, advance it to the exact active-history
  // projection that the next turn will hash. Synthetic local Stop and
  // exec fallback deliberately leave the old revision in place, which
  // forces a safe new thread on the next send.
  return transport === "codex-app-server" &&
    stopReason !== "stopped" &&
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
              get().messages.find((message) => message.id === assistantMsg.id)
                ?.content ?? "",
          },
        ]),
      }
    : null;
}

type TurnRecovery = ReturnType<typeof createTurnRecovery>;

interface NormalTurnFinalizeInput {
  sessionIdForPersist: string | null;
  completedCodexBinding: ReturnType<typeof createCompletedCodexBinding>;
  get: ChatTurnStorePorts["get"];
  set: ChatTurnStorePorts["set"];
  chatApi: typeof chatApi;
  codexAppApi: typeof codexAppApi;
  turnRuntime: ChatTurnRuntime;
  turnProjectId: string;
  sendTurnId: string;
  titleEligibleAtTurnStart: boolean;
  mastraInBackground: () => boolean;
  isFirstResponse: boolean;
  lastMsg: ChatMessage;
  content: string;
  titleRoute: SessionTitleRoute | null;
  projectCtx: Awaited<ReturnType<typeof fetchRequiredProjectContext>>;
  isCodexAppServer: boolean;
  turnWorkspaceIdentity: ImeWorkspaceIdentity | null;
  hasManualSessionTitle: TurnRecovery["hasManualSessionTitle"];
  hasManualSessionTitleInStore: TurnRecovery["hasManualSessionTitleInStore"];
  debugLog: typeof debugLog;
  errorDetail: typeof errorDetail;
}

/** 表示は開始時と比べるが、Mastra の採否は従来経路への切替が済んだ保存後に読む。 */
export function createMastraBackgroundCheck(
  admitted: () => boolean,
  readMessages: () => ChatMessage[],
  sessionId: string | null,
): () => boolean {
  const atStart = readMessages();
  return () => {
    if (!admitted()) return false;
    const now = readMessages();
    return (
      now !== atStart &&
      now.some(
        (message) => !!message.sessionId && message.sessionId !== sessionId,
      )
    );
  };
}

export function createNormalTurnFinalize(
  input: NormalTurnFinalizeInput,
): () => Promise<void> {
  const {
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
  } = input;
  return async () => {
    if (!sessionIdForPersist) return;
    if (completedCodexBinding) {
      try {
        const nextHistoryRevision =
          await completedCodexBinding.nextHistoryRevision;
        const liveHistoryRevision = await computeChatHistoryRevision(
          // 次の送信の版と同じ絞りを掛ける。
          sendableHistory(get().messages).map((message) => ({ ...message })),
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
    // Mastra の回が裏で完了した時は、題名を付けない（master と同じ。AI への送信を増やさない）。
    if (
      isFirstResponse &&
      titleEligible &&
      !mastraInBackground() &&
      lastMsg?.role === "assistant" &&
      lastMsg.content
    ) {
      const titleGeneration = chatApi
        .generateSessionTitle(
          content,
          lastMsg.content,
          titleRoute,
          projectCtx?.language ?? "ja",
          turnProjectId,
        )
        .then(async (title) => {
          if (!title) {
            title = content.slice(0, 30);
          }
          if (sessionIdForPersist) {
            const updated = await chatApi.updateSessionTitleIfAutomatic(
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
                  expectedWorkspacePath: turnWorkspaceIdentity.path,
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
                s.id === sessionIdForPersist ? { ...s, title } : s,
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
  };
}
