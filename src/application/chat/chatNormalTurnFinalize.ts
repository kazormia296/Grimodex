// 送信履歴の組み立てと、通常経路の保存後の処理（Codex の履歴の版、題の自動生成）。
import type * as chatApi from "@/features/chat/chatApi";
import type { ChatMessage } from "@/features/chat/chatTypes";
import {
  isCompletedAnswer,
  regenerationSourceUser,
} from "@/features/chat/chatMessageRows";
import {
  buildCodexBootstrapHistory,
  computeChatHistoryRevision,
} from "@/features/chat/historyRevision";
import type { codexAppApi } from "@/features/chat/lazyRuntimeApi";
import type { SessionTitleRoute } from "@/features/chat/chatContentGeneration";
import type { TurnTransport } from "@/features/chat/turn/turnCoordinator";
import type { ImeWorkspaceIdentity } from "@/features/ime/workspaceScope";
import type { debugLog, errorDetail } from "@/lib/debugLog";
import type { ChatTurnStorePorts } from "./chatStoreActionPorts";
import {
  type fetchRequiredProjectContext,
  classifyStreamEnd,
  parseMetadataRecord,
  sendableHistory,
  streamAssistantMetadata,
} from "./chatStoreSupport";
import type { ChatTurnPreflightResult } from "./chatTurnPreflight";
import type { createTurnRecovery } from "./chatTurnRecovery";
import type { ChatTurnRuntime } from "./chatTurnRuntime";

export { buildCodexBootstrapHistory, computeChatHistoryRevision };

/** 再生成する依頼は末尾に一度だけ渡す。その回の回答と道具の記録は要約にも渡さない。 */
export function prepareTurnHistory(
  turn: ChatTurnPreflightResult,
  reusesUserRow: boolean,
) {
  const {
    capturedMessages,
    userMsg,
    replacementAssistantMessageId: target,
  } = turn;
  let sourceId = userMsg.id;
  if (target) {
    // 再生成の受付から送信までに、回答と依頼の対応が変わることがある。
    const source = regenerationSourceUser(capturedMessages, target);
    if (
      !source ||
      (reusesUserRow && source.id !== userMsg.id) ||
      source.content !== userMsg.content
    )
      return null;
    sourceId = source.id;
  }
  const sendHistory: ChatMessage[] = [];
  if (turn.publicWebSearchPath) return sendHistory;
  let sameRequest = false;
  // 依頼の境界と完成回答が残っているうちに途中回答を絞る。
  for (const row of sendableHistory(capturedMessages)) {
    if (row.role === "user") sameRequest = !!target && row.id === sourceId;
    if (row.id === sourceId) continue;
    if (
      sameRequest &&
      row.role === "assistant" &&
      !("summary_id" in parseMetadataRecord(row.metadata))
    )
      continue;
    sendHistory.push(row);
  }
  return sendHistory;
}

/** CLI・HTTP でも、停止や上限とは別の異常終了を開き直した後に判別できるようにする。 */
export function normalTurnResult(
  input: Parameters<typeof streamAssistantMetadata>[0],
) {
  const { stopReason } = input;
  const end = classifyStreamEnd(stopReason);
  const metadata = streamAssistantMetadata(input);
  if (end === "normal" || input.codex || input.regenerating)
    return { completed: end === "normal", metadata };
  const flags = parseMetadataRecord(metadata);
  if (flags.stopped || flags.output_truncated || flags.missing_terminal)
    return { completed: false, metadata };
  // 提供元の未知の文字列は、再生成と同じく保存しない。
  return {
    completed: false,
    metadata: JSON.stringify({
      ...flags,
      stop_reason: end === "unknown" ? "other" : stopReason,
    }),
  };
}

/**
 * この回が 2 通とも保存できたら進める Codex の履歴の版。対象外の回は null。
 * 次の版の計算はこの呼び出しの時点の本文で始める。
 */
export function createCompletedCodexBinding({
  transport,
  completed,
  codexHistoryRevision,
  codexThreadId,
  codexTurnId,
  get,
  priorHistoryMessages,
  userMsg,
  assistantMsg,
}: {
  transport: TurnTransport;
  completed: boolean;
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
    completed &&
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
  previousMessages: ChatMessage[];
  completed: boolean;
  stopVersion: () => number;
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

// 題名の要求中に完成した回答も、要求が停止したら次回の初回判定に数えない。
const titleAttempts = new Map<
  string,
  { version: number; answerIds: Set<string> }
>();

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
    previousMessages,
    completed,
    stopVersion,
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
  const titleVersion = stopVersion();
  return async () => {
    if (!sessionIdForPersist) return;
    if (completedCodexBinding) {
      try {
        const nextHistoryRevision =
          await completedCodexBinding.nextHistoryRevision;
        const liveHistoryRevision = await computeChatHistoryRevision(
          sendableHistory(get().messages),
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
    const prior = titleAttempts.get(sessionIdForPersist);
    if (
      completed &&
      titleEligible &&
      !mastraInBackground() &&
      !previousMessages.some(
        (message) =>
          isCompletedAnswer(message) && !prior?.answerIds.has(message.id),
      )
    ) {
      const answerIds = prior?.answerIds ?? new Set<string>();
      const pending =
        prior?.version === titleVersion &&
        previousMessages.some((message) => answerIds.has(message.id));
      answerIds.add(lastMsg.id);
      if (pending) return;
      const attempt = { version: titleVersion, answerIds };
      titleAttempts.set(sessionIdForPersist, attempt);
      const canGenerateTitle = () =>
        stopVersion() === titleVersion &&
        titleAttempts.get(sessionIdForPersist) === attempt;
      if (!canGenerateTitle()) return;
      const titleGeneration = chatApi
        .generateSessionTitle(
          content,
          lastMsg.content,
          titleRoute,
          projectCtx?.language ?? "ja",
          turnProjectId,
          canGenerateTitle,
        )
        .then(async (title) => {
          if (!canGenerateTitle()) return;
          titleAttempts.delete(sessionIdForPersist);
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
