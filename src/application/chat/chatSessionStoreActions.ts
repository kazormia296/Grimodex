import type { ChatStoreActionPorts } from "./chatStoreActionPorts";
import type { ChatState } from "./chatStoreTypes";
import {
  captureSessionMutationAuthority,
  clearedSessionScopeState,
  enqueueSessionMutation,
  invalidateSessionScopeAuthority,
  isCapturedWorkspaceCurrent,
  isSameCapturedSession,
  isSessionListLoadAuthorityCurrent,
  isSessionMutationAuthorityCurrent,
  isSessionSelectionGenerationCurrent,
  isSessionTargetForAuthority,
  nextSessionListGeneration,
  nextSessionSelectionGeneration,
  requestedSessionListScopeKey,
  type SessionListLoadAuthority,
} from "./chatSessionAuthority";
import { trackDeletionsDuringLoad } from "./chatPendingEditDeletion";
import { restoreSummarizedRows } from "./chatSummaryRestore";
import { splitStaleSummaries } from "@/features/chat/conversationHistory";
import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import { acquireQuiescenceLeaseAfterTimelapseGenesis } from "@/features/timelapse/genesisQuiescence";
import type {
  ChatMessage,
  ChatSession,
  ChatSummary,
} from "@/features/chat/chatTypes";
import { scopeSessionKeysEqual } from "@/features/chat/chatScope";
import { purgeChatInputDrafts } from "@/features/chat/chatInputDraftPurge";
import { isIpcLifecycleCancellation } from "@/lib/tauri";
import { isTreeNavigationLeaseActive } from "@/lib/chatNavigationGuard";
import { streamBlocksChatSelection } from "./chatScopeStoreActions";
import { overlayAgentRows } from "./chatTurnUserRow";
import type { TurnCoordinator } from "@/features/chat/turn/turnCoordinator";
import { PROFILE_ACTIVATION_UI_ENABLED } from "@/features/profile-egress/profileActivationAvailability";
import { useAiSettingsStore } from "@/features/chat/store";

interface ChatSessionRepository {
  listSessions: (
    projectId: string,
    nodeId?: string | null,
    codexAnchorId?: string | null,
    snippetAnchorId?: string | null,
  ) => Promise<ChatSession[]>;
  getSessionForProject: (
    sessionId: string,
    projectId: string,
  ) => Promise<ChatSession | null>;
  createSession: (
    projectId: string,
    title: string,
    nodeId?: string,
    codexAnchorId?: string,
    snippetAnchorId?: string,
  ) => Promise<ChatSession>;
  deleteSession: (sessionId: string) => Promise<void>;
  listMessages: (sessionId: string) => Promise<ChatMessage[]>;
  listSummaries: (sessionId: string) => Promise<ChatSummary[]>;
  addSystemMessage: (
    sessionId: string,
    content: string,
  ) => Promise<ChatMessage>;
  archiveSessionThread: (input: {
    projectId: string;
    sessionId: string;
    expectedWorkspacePath: string;
  }) => Promise<void>;
  clearProjectChatHistory: (projectId: string) => Promise<void>;
}

interface ChatSessionActionRuntime {
  activeTurn?: TurnCoordinator["current"];
  snapshotAgentTools: () => ChatState["sessionAgentToolsSnapshot"];
  resetRecallPromote: () => void;
  hasPendingCompletedTurnPersistence: () => boolean;
  translate: (key: string, options?: Record<string, unknown>) => string;
  notifyError: (message: string) => void;
  reportError: (operation: string, error: unknown) => void;
  reportWarning: (operation: string, error: unknown) => void;
}

type ChatSessionActions = Pick<
  ChatState,
  | "createLinkedSession"
  | "loadSessions"
  | "selectSession"
  | "createNewSession"
  | "ensureSession"
  | "deleteSession"
  | "clearProjectChatHistory"
>;

export function createChatSessionStoreActions(
  ports: ChatStoreActionPorts & {
    repository: ChatSessionRepository;
    runtime: ChatSessionActionRuntime;
  },
): ChatSessionActions {
  const { get, set, repository, runtime } = ports;
  const blockSessionMutation = (): boolean => {
    if (!canScheduleQuiescenceMutation() || isTreeNavigationLeaseActive()) {
      return true;
    }
    if (!runtime.hasPendingCompletedTurnPersistence()) return false;
    runtime.notifyError(
      runtime.translate("chat.pendingCompletedTurnPersistence"),
    );
    return true;
  };
  /**
   * DA-2b の PUB-G 前の必須 3 の C（DR-DA2B-R22）：外部送信の制限で AI の入口が閉じている
   * 間は、会話を作らない（`createSession` は汎用の INSERT で、Main の gate が拒否する）。
   * 理由を示して true を返す。定数が false の間は呼出しごと消える。
   */
  const refuseNewConversation = (): boolean => {
    if (useAiSettingsStore.getState().profileEgressClosed !== true) {
      return false;
    }
    runtime.notifyError(
      runtime.translate("profileEgress.chat.newConversationClosed"),
    );
    return true;
  };

  return {
    clearProjectChatHistory: (projectId: string) => {
      const { activeSessionId } = get();
      const hasOtherTurn = () => {
        const { streamingSessionIds, pendingUserQuestionBySession } = get();
        for (const id of streamingSessionIds) {
          if (id !== activeSessionId) return true;
        }
        for (const pending of pendingUserQuestionBySession.values()) {
          if (
            pending.projectId === projectId &&
            pending.sessionId !== activeSessionId
          )
            return true;
        }
        return false;
      };
      if (hasOtherTurn()) {
        return Promise.reject(
          new Error("Chat history clear authority changed"),
        );
      }
      // Admission must close synchronously with the confirmed user action.
      // Otherwise a new turn can start before the first await and recreate a
      // session that the destructive DELETE is about to remove.
      const quiescenceLeasePromise =
        acquireQuiescenceLeaseAfterTimelapseGenesis("data-delete");
      // The serialized session queue may not invoke our callback until a later
      // turn. Mark an immediate genesis rejection handled while preserving the
      // original promise for operation-level propagation below.
      void quiescenceLeasePromise.catch(() => {});
      const authority = captureSessionMutationAuthority(get());
      const failStaleAuthority = (): never => {
        throw new Error("Chat history clear authority changed");
      };

      const operation = enqueueSessionMutation(async () => {
        const quiescenceLease = await quiescenceLeasePromise;
        try {
          if (
            authority.projectId !== projectId ||
            hasOtherTurn() ||
            !isSessionMutationAuthorityCurrent(authority, get())
          ) {
            failStaleAuthority();
          }

          // 終了を待つ対象に回答待ちの回自身も含まれるため、先に解決する。
          if (
            get().pendingUserQuestionBySession.get(activeSessionId)
              ?.projectId === projectId
          )
            get()._cancelPendingUserQuestion(activeSessionId);
          await flushStrictQuiescence(undefined, {
            transition: quiescenceLease.transition,
          });

          if (!isSessionMutationAuthorityCurrent(authority, get())) {
            failStaleAuthority();
          }

          // Strict quiescence has drained old work. Keep reads sealed across
          // the destructive statement and the in-memory authority reset.
          quiescenceLease.sealReadsForAuthorityCommit();
          await repository.clearProjectChatHistory(projectId);
          // 全 session と一緒に、チャット入力の書きかけも消す。
          purgeChatInputDrafts(
            authority.workspaceIdentity?.path ?? null,
            projectId,
          );

          if (!isSessionMutationAuthorityCurrent(authority, get())) {
            failStaleAuthority();
          }

          invalidateSessionScopeAuthority();
          runtime.resetRecallPromote();
          set({
            ...clearedSessionScopeState(),
            error: null,
          });
        } catch (error) {
          runtime.reportError("clearProjectChatHistory", error);
          throw error;
        } finally {
          quiescenceLease.release();
        }
      });

      // The lease belongs to this operation even if the session queue itself
      // unexpectedly rejects before invoking it.
      return operation.catch(async (error: unknown) => {
        const quiescenceLease = await quiescenceLeasePromise.catch(() => null);
        quiescenceLease?.release();
        throw error;
      });
    },

    createLinkedSession: async () => {
      if (blockSessionMutation()) return;
      if (PROFILE_ACTIVATION_UI_ENABLED && refuseNewConversation()) return;
      const invocationState = get();
      if (streamBlocksChatSelection(invocationState)) return;
      const authority = captureSessionMutationAuthority(invocationState);
      const ref = invocationState.sessions.find(
        (session) => session.id === invocationState.activeSessionId,
      );
      if (ref && !isSessionTargetForAuthority(ref, authority)) return;
      return enqueueSessionMutation(async () => {
        const queuedState = get();
        if (
          streamBlocksChatSelection(queuedState) ||
          !isSessionMutationAuthorityCurrent(authority, queuedState) ||
          queuedState.activeSessionId !== (ref?.id ?? null)
        ) {
          return;
        }
        const { projectId, scopeKey } = authority;
        try {
          const session = await repository.createSession(
            projectId,
            ref ? `Linked: ${ref.title}` : "New session",
            scopeKey.nodeId === null ? undefined : scopeKey.nodeId,
            scopeKey.codexAnchorId,
            scopeKey.snippetAnchorId,
          );
          if (
            streamBlocksChatSelection(get()) ||
            session.projectId !== projectId ||
            !isSessionTargetForAuthority(session, authority) ||
            !isSessionMutationAuthorityCurrent(authority, get()) ||
            get().activeSessionId !== (ref?.id ?? null)
          ) {
            return;
          }
          set((state) => ({
            sessions: [session, ...state.sessions],
            activeSessionId: session.id,
            messages: [],
            summaryCount: 0,
            maxSummaryGeneration: 0,
            sessionStableCodexIds: [],
            sessionStableContextInitialized: false,
            sessionAgentToolsSnapshot: runtime.snapshotAgentTools(),
            cacheInvalidatedReason: null,
            excludedAutoEntryIds: [],
            threadFocusOverride: null,
          }));
          if (ref) {
            if (
              !isSessionMutationAuthorityCurrent(authority, get()) ||
              get().activeSessionId !== session.id
            ) {
              return;
            }
            const linkMessage = await repository.addSystemMessage(
              session.id,
              runtime.translate("chat.linkedSessionReference", {
                title: ref.title,
                sessionId: ref.id,
              }),
            );
            if (
              isSessionMutationAuthorityCurrent(authority, get()) &&
              get().activeSessionId === session.id
            ) {
              set({ messages: [linkMessage] });
            }
          }
        } catch (error) {
          runtime.notifyError(runtime.translate("chat.createSessionFailed"));
          runtime.reportError("createLinkedSession", error);
        }
      });
    },

    loadSessions: async (
      nodeId?: string | null,
      codexAnchorId?: string | null,
      snippetAnchorId?: string | null,
    ) => {
      // Scope history loading is read-only. It may follow an already-published
      // Tree creation lease and may inspect the new scope while an old
      // completed turn remains recoverable. Project/Workspace lifecycle still
      // closes it until the target authority is fully committed.
      if (!canScheduleQuiescenceMutation()) return false;
      const invocationState = get();
      if (streamBlocksChatSelection(invocationState)) return false;
      const capturedActiveSessionId = invocationState.activeSessionId;
      const sessionAuthority = captureSessionMutationAuthority(invocationState);
      const requestedScopeKey = requestedSessionListScopeKey(
        nodeId,
        codexAnchorId,
        snippetAnchorId,
      );
      if (
        !scopeSessionKeysEqual(requestedScopeKey, sessionAuthority.scopeKey)
      ) {
        return false;
      }
      const authority: SessionListLoadAuthority = {
        generation: nextSessionListGeneration(),
        session: sessionAuthority,
      };
      const { projectId } = sessionAuthority;
      set({ isLoadingSessions: true });
      try {
        const sessions = await repository.listSessions(
          projectId,
          nodeId,
          codexAnchorId,
          snippetAnchorId,
        );
        if (!isSessionListLoadAuthorityCurrent(authority, get())) {
          return false;
        }
        const currentBeforePublish = get();
        if (
          streamBlocksChatSelection(currentBeforePublish) ||
          currentBeforePublish.activeSessionId !== capturedActiveSessionId
        ) {
          set({ isLoadingSessions: false });
          return false;
        }
        if (
          sessions.some(
            (session) =>
              !isSessionTargetForAuthority(session, sessionAuthority),
          )
        ) {
          throw new Error("chat session scope mismatch");
        }
        const current = get();
        const activeSessionStillExists =
          current.activeSessionId === null ||
          sessions.some((session) => session.id === current.activeSessionId);
        if (activeSessionStillExists) {
          set({ sessions, isLoadingSessions: false });
        } else {
          set({
            ...clearedSessionScopeState(),
            sessions,
            isLoadingSessions: false,
          });
        }
        return true;
      } catch (error) {
        if (!isSessionListLoadAuthorityCurrent(authority, get())) {
          return false;
        }
        const currentBeforeFailure = get();
        if (
          streamBlocksChatSelection(currentBeforeFailure) ||
          currentBeforeFailure.activeSessionId !== capturedActiveSessionId
        ) {
          set({ isLoadingSessions: false });
          return false;
        }
        set({ isLoadingSessions: false });
        // The history is an own-data-read (O-2): a D2a refusal is shown as
        // the load failure, never as an empty history (K3/2 "D の扱い";
        // DR-DA2B-R5).
        if (isIpcLifecycleCancellation(error)) return false;
        runtime.notifyError(runtime.translate("chat.loadSessionsFailed"));
        runtime.reportError("loadSessions", error);
        return false;
      }
    },

    selectSession: async (sessionId: string | null) => {
      if (blockSessionMutation()) return;
      const invocationState = get();
      if (streamBlocksChatSelection(invocationState)) return;
      const authority = captureSessionMutationAuthority(invocationState);
      const capturedSession =
        sessionId === null
          ? undefined
          : invocationState.sessions.find(
              (session) => session.id === sessionId,
            );
      if (
        capturedSession &&
        !isSessionTargetForAuthority(capturedSession, authority)
      ) {
        return;
      }
      const { projectId } = authority;
      const loadedProjectId = getLoadedProjectId();
      return enqueueSessionMutation(async () => {
        const generation = nextSessionSelectionGeneration();
        if (getLoadedProjectId() !== loadedProjectId) return;
        if (!isSessionMutationAuthorityCurrent(authority, get())) return;
        if (streamBlocksChatSelection(get())) return;
        runtime.resetRecallPromote();
        if (sessionId === null) {
          set({
            activeSessionId: null,
            messages: [],
            isLoadingMessages: false,
            summaryCount: 0,
            maxSummaryGeneration: 0,
            sessionStableCodexIds: [],
            sessionStableContextInitialized: false,
            sessionAgentToolsSnapshot: null,
            excludedAutoEntryIds: [],
            threadFocusOverride: null,
            chatRecallPromoteSuggestion: null,
            agentContinuation: null,
            subAgentProgress: null,
          });
          return;
        }
        // 読込み中に作者停止の保存が終わると、回の枠は解放される。
        const turn = runtime.activeTurn?.(sessionId);
        set({
          isLoadingMessages: true,
          activeSessionId: sessionId,
          messages: [],
          chatRecallPromoteSuggestion: null,
          agentContinuation: null,
          subAgentProgress: null,
        });
        const ownsSelection = () =>
          isSessionSelectionGenerationCurrent(generation) &&
          isSessionMutationAuthorityCurrent(authority, get()) &&
          get().activeSessionId === sessionId;
        const isCurrent = () =>
          ownsSelection() && getLoadedProjectId() === loadedProjectId;
        const deletions = trackDeletionsDuringLoad(get, isCurrent);
        try {
          if (!isCurrent()) return;
          const session = await repository.getSessionForProject(
            sessionId,
            projectId,
          );
          if (!isCurrent()) return;
          if (
            !session ||
            !isSessionTargetForAuthority(session, authority) ||
            (capturedSession &&
              !isSameCapturedSession(session, capturedSession))
          ) {
            throw new Error("chat session scope mismatch");
          }
          const [saved, savedSummaries] = await Promise.all([
            repository.listMessages(sessionId),
            repository.listSummaries(sessionId),
          ]);
          if (!isCurrent()) return;
          // 元の行が削除された要約は使わず、残った行を要約前の表示にする。
          const usable = splitStaleSummaries(savedSummaries);
          const { kept: summaries } = usable;
          const messages = restoreSummarizedRows(saved, usable, saved);
          const rows =
            turn?.request.projectId === projectId &&
            turn.sessionId === sessionId &&
            (!turn.aborted || turn.stopCause === "author_stop") &&
            isCapturedWorkspaceCurrent(turn.request.workspace)
              ? turn.rows
              : undefined;
          set({
            activeSessionId: sessionId,
            messages: deletions.apply(
              rows ? overlayAgentRows(messages, rows) : messages,
            ),
            isLoadingMessages: false,
            summaryCount: summaries.length,
            maxSummaryGeneration:
              summaries.length > 0
                ? Math.max(...summaries.map((summary) => summary.generation))
                : 0,
            sessionStableCodexIds: [],
            sessionStableContextInitialized: false,
            sessionAgentToolsSnapshot: runtime.snapshotAgentTools(),
            cacheInvalidatedReason: null,
            excludedAutoEntryIds: [],
            threadFocusOverride: null,
          });
        } catch (error) {
          if (!isCurrent()) return;
          set({
            activeSessionId: null,
            messages: [],
            isLoadingMessages: false,
          });
          if (isIpcLifecycleCancellation(error)) return;
          runtime.notifyError(runtime.translate("chat.loadMessagesFailed"));
          runtime.reportError("selectSession", error);
        } finally {
          deletions.release();
          // 読込み済みの作品だけが替わった場合も、履歴に触れずに待機を終える。
          if (get().isLoadingMessages && ownsSelection()) {
            set({ isLoadingMessages: false });
          }
        }
      });
    },

    createNewSession: async (
      projectId: string,
      title: string,
      nodeId?: string,
      codexAnchorId?: string,
      snippetAnchorId?: string,
    ) => {
      if (blockSessionMutation()) return;
      if (PROFILE_ACTIVATION_UI_ENABLED && refuseNewConversation()) return;
      const invocationState = get();
      if (streamBlocksChatSelection(invocationState)) return;
      const authority = captureSessionMutationAuthority(invocationState);
      if (
        !isSessionTargetForAuthority(
          {
            projectId,
            nodeId: nodeId ?? null,
            codexAnchorId: codexAnchorId ?? null,
            snippetAnchorId: snippetAnchorId ?? null,
          },
          authority,
        )
      ) {
        return;
      }
      return enqueueSessionMutation(async () => {
        if (
          streamBlocksChatSelection(get()) ||
          !isSessionMutationAuthorityCurrent(authority, get())
        ) {
          return;
        }
        try {
          const session = await repository.createSession(
            projectId,
            title,
            nodeId,
            codexAnchorId,
            snippetAnchorId,
          );
          if (
            streamBlocksChatSelection(get()) ||
            !isSessionTargetForAuthority(session, authority) ||
            !isSessionMutationAuthorityCurrent(authority, get())
          ) {
            return;
          }
          set((state) => ({
            sessions: [session, ...state.sessions],
            activeSessionId: session.id,
            messages: [],
            summaryCount: 0,
            maxSummaryGeneration: 0,
            sessionStableCodexIds: [],
            sessionStableContextInitialized: false,
            sessionAgentToolsSnapshot: runtime.snapshotAgentTools(),
            cacheInvalidatedReason: null,
            excludedAutoEntryIds: [],
            threadFocusOverride: null,
          }));
        } catch (error) {
          runtime.reportError("createNewSession", error);
          if (isSessionMutationAuthorityCurrent(authority, get())) {
            runtime.notifyError(runtime.translate("chat.createSessionFailed"));
          }
        }
      });
    },

    ensureSession: async () => {
      if (blockSessionMutation()) return null;
      const invocationState = get();
      if (invocationState.isLoadingSessions) return null;
      const authority = captureSessionMutationAuthority(invocationState);
      const capturedSessionId = invocationState.activeSessionId;
      const capturedSession = capturedSessionId
        ? invocationState.sessions.find(
            (session) => session.id === capturedSessionId,
          )
        : undefined;
      if (
        capturedSessionId &&
        (!capturedSession ||
          !isSessionTargetForAuthority(capturedSession, authority))
      ) {
        return null;
      }
      return enqueueSessionMutation(async () => {
        const queuedState = get();
        if (
          queuedState.isLoadingSessions ||
          queuedState.isStreaming ||
          !isSessionMutationAuthorityCurrent(authority, queuedState) ||
          queuedState.activeSessionId !== capturedSessionId
        ) {
          return null;
        }
        if (capturedSessionId) return capturedSessionId;
        if (PROFILE_ACTIVATION_UI_ENABLED && refuseNewConversation()) {
          return null;
        }
        const { projectId, scopeKey } = authority;
        try {
          const session = await repository.createSession(
            projectId,
            "New session",
            scopeKey.nodeId === null ? undefined : scopeKey.nodeId,
            scopeKey.codexAnchorId,
            scopeKey.snippetAnchorId,
          );
          if (
            get().isLoadingSessions ||
            get().isStreaming ||
            !isSessionTargetForAuthority(session, authority) ||
            !isSessionMutationAuthorityCurrent(authority, get()) ||
            get().activeSessionId !== capturedSessionId
          ) {
            return null;
          }
          set((state) => ({
            sessions: [session, ...state.sessions],
            activeSessionId: session.id,
          }));
          return session.id;
        } catch (error) {
          runtime.reportError("ensureSession", error);
          return null;
        }
      });
    },

    deleteSession: async (sessionId: string) => {
      if (blockSessionMutation()) return;
      const invocationState = get();
      const busy = () => {
        const state = get();
        return (
          state.isStreaming ||
          state.streamingSessionIds.has(sessionId) ||
          state.pendingUserQuestionBySession.has(sessionId) ||
          !!runtime.activeTurn?.(sessionId)
        );
      };
      if (busy()) return;
      const authority = captureSessionMutationAuthority(invocationState);
      const capturedSession = invocationState.sessions.find(
        (session) => session.id === sessionId,
      );
      if (
        !capturedSession ||
        !isSessionTargetForAuthority(capturedSession, authority)
      ) {
        return;
      }
      return enqueueSessionMutation(async () => {
        if (busy() || !isSessionMutationAuthorityCurrent(authority, get())) {
          return;
        }
        try {
          const { projectId, workspaceIdentity } = authority;
          const ownedSession = await repository.getSessionForProject(
            sessionId,
            projectId,
          );
          if (
            busy() ||
            !ownedSession ||
            !isSameCapturedSession(ownedSession, capturedSession) ||
            !isSessionTargetForAuthority(ownedSession, authority) ||
            !isSessionMutationAuthorityCurrent(authority, get())
          ) {
            return;
          }
          if (workspaceIdentity) {
            await repository
              .archiveSessionThread({
                projectId,
                sessionId,
                expectedWorkspacePath: workspaceIdentity.path,
              })
              .catch((error: unknown) =>
                runtime.reportWarning("archive Codex session thread", error),
              );
          }
          if (
            busy() ||
            !isSessionMutationAuthorityCurrent(authority, get()) ||
            blockSessionMutation()
          ) {
            return;
          }
          await repository.deleteSession(sessionId);
          purgeChatInputDrafts(
            workspaceIdentity?.path ?? null,
            projectId,
            sessionId,
          );
          if (!isSessionMutationAuthorityCurrent(authority, get())) return;
          const { activeSessionId } = get();
          set((state) => ({
            sessions: state.sessions.filter(
              (session) => session.id !== sessionId,
            ),
            ...(activeSessionId === sessionId
              ? {
                  activeSessionId: null,
                  messages: [],
                  excludedAutoEntryIds: [],
                  threadFocusOverride: null,
                }
              : {}),
          }));
        } catch (error) {
          runtime.reportError("deleteSession", error);
          if (isSessionMutationAuthorityCurrent(authority, get())) {
            runtime.notifyError(runtime.translate("chat.deleteSessionFailed"));
          }
        }
      });
    },
  };
}
