import { create } from "zustand";
import type {
  AgentRunInterruptedStatus,
  AgentRunResumeRequests,
  InterruptedUnavailableStatus,
  InterruptedSaveScope,
} from "@/../electron/shared/agentRunResumeWire";
import {
  canScheduleQuiescenceMutation,
  isQuiescenceLeaseActive,
  isRendererTeardownStarted,
  subscribeQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import {
  isChatSceneTransitionBlocked,
  isTreeNavigationLeaseActive,
} from "@/lib/chatNavigationGuard";
import { hasPendingSessionMutations } from "./chatSessionAuthority";
import type { ChatTurnStorePorts } from "./chatStoreActionPorts";
import type { ChatTurnRuntime } from "./chatTurnRuntime";
import type { ChatUserQuestionRuntime } from "./chatUserQuestionRuntime";
import type { AgentRunHistoryCut } from "./agentRunInterruptionEntry";
import { listMessages } from "@/features/chat/chatApi";
import { isWriteRestrictedByLicense } from "@/features/license/gate";
import { useWorkspaceStore } from "@/features/workspace/store";
import { invokeAgentRunInterruptedStatus } from "@/lib/agentRunResumeApi";
import { isD2aEgressDenied } from "@/lib/tauri";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
  subscribeCurrentWorkspaceIdentity,
  type WorkspaceIdentity,
} from "@/runtime/workspaceIdentity";

type InterruptionStatus =
  | "unknown"
  | "none"
  | "mastra_active"
  | InterruptedUnavailableStatus
  | AgentRunInterruptedStatus;

export interface InterruptedConversation {
  key: string;
  workspace: WorkspaceIdentity;
  request: AgentRunResumeRequests["agent_run_interrupted_status"];
}

interface ResumingRun {
  rechecking?: boolean;
  selection: InterruptedConversation;
  run: AgentRunInterruptedStatus;
}

interface AgentRunInterruptionState {
  selection: InterruptedConversation | null;
  byConversation: ReadonlyMap<string, InterruptionStatus>;
  saving: boolean;
  resuming: ReadonlyMap<string, ResumingRun>;
  refresh: (
    afterDiscard?: InterruptedConversation,
  ) => Promise<InterruptionStatus | undefined> | undefined;
  hasPendingDiscard: (key: string) => boolean;
  isIdle: () => boolean;
  resume: (
    selection: InterruptedConversation,
    run: AgentRunInterruptedStatus,
  ) => Promise<"route_unsupported" | undefined>;
  retrySave: (
    selection: InterruptedConversation,
    run: AgentRunInterruptedStatus,
    targetIsCurrent?: () => boolean,
    cut?: AgentRunHistoryCut,
    confirmedScope?: InterruptedSaveScope,
  ) => Promise<
    | boolean
    | "profile_restricted"
    | "cut_not_allowed"
    | "cut_conflict"
    | undefined
  >;
}

export const useAgentRunInterruptionStore = create<AgentRunInterruptionState>(
  () => ({
    selection: null,
    byConversation: new Map(),
    saving: false,
    resuming: new Map(),
    refresh: () => undefined,
    hasPendingDiscard: () => false,
    isIdle: () => false,
    resume: async () => {},
    retrySave: async () => undefined,
  }),
);

export function isInterruptedRunBusy(
  state: AgentRunInterruptionState,
  selection: InterruptedConversation | null,
): boolean {
  return (
    state.saving || (selection !== null && state.resuming.has(selection.key))
  );
}

export function observeInterruptedRuns(
  {
    get,
    set,
    subscribe,
    turnRuntime,
  }: ChatTurnStorePorts & { turnRuntime: ChatTurnRuntime },
  resumePorts?: {
    userQuestionRuntime: ChatUserQuestionRuntime;
    dependencies: import("./chatAgentResumeStoreActions").ChatAgentResumeDependencies;
    load: () => Promise<typeof import("./chatAgentResumeStoreActions")>;
    admit: <T>(
      run: (accepted: () => void) => Promise<T>,
    ) => Promise<T | undefined>;
  },
) {
  let workspace = getCurrentWorkspaceIdentity();
  let inFlight: Promise<InterruptionStatus | undefined> | null = null;
  let stopReplay: (() => void) | undefined;
  const pendingDiscards = new Map<string, { runId: string; replyId: string }>();

  function refresh(afterDiscard?: InterruptedConversation) {
    const { selection } = useAgentRunInterruptionStore.getState();
    if (
      !selection ||
      (afterDiscard && selection.request !== afterDiscard.request) ||
      getLoadedProjectId() !== selection.request.projectId ||
      get().isStreaming ||
      isQuiescenceLeaseActive() ||
      isRendererTeardownStarted()
    )
      return;
    if (inFlight && !afterDiscard) return inFlight;
    const displayed = afterDiscard && get().messages;
    const read = invokeAgentRunInterruptedStatus(selection.request).then(
      async (result) => {
        if (inFlight !== read) return;
        const status =
          result === "none" ||
          result === "mastra_active" ||
          typeof result === "object"
            ? result
            : "unknown";
        const pending = pendingDiscards.get(selection.key);
        // 会話に未終了の回は一つ。別の回が見えた場合も、元の回はもうない。
        const reconcilePending =
          pending &&
          (status === "none" ||
            (typeof status === "object" && status.runId !== pending.runId));
        const stored =
          (afterDiscard || reconcilePending) && isSameConversation(selection)
            ? await listMessages(selection.request.chatSessionId).catch(
                () => undefined,
              )
            : undefined;
        if (inFlight !== read) return;
        inFlight = null;
        if (!isSameConversation(selection)) return;
        // 控えを読めない回には返答の番号がないため、同じ表示の間だけ一覧を反映する。
        if (stored && displayed === get().messages) set({ messages: stored });
        if (
          reconcilePending &&
          stored &&
          pendingDiscards.get(selection.key) === pending
        ) {
          pendingDiscards.delete(selection.key);
          // 待っている間に保存されていれば、その行だけを DB の内容に戻す。
          const saved = stored.find(({ id }) => id === pending.replyId);
          const { messages } = get();
          if (messages.some(({ id }) => id === pending.replyId)) {
            set({
              messages: messages.flatMap((row) =>
                row.id === pending.replyId ? (saved ?? []) : row,
              ),
            });
          }
        }
        useAgentRunInterruptionStore.setState(({ byConversation }) => ({
          // 同じ回が再び見つかっても、前に開いた依頼文は開き直さない。
          selection: typeof status === "object" ? selection : { ...selection },
          byConversation: new Map(byConversation).set(selection.key, status),
        }));
        return status;
      },
    );
    inFlight = read;
    return read;
  }

  const isIdle = () =>
    !turnRuntime.hasPendingTurns() && !turnRuntime.coordinator.any();

  const isSameConversation = (selection: InterruptedConversation) =>
    isCurrentWorkspaceIdentity(selection.workspace) &&
    getLoadedProjectId() === selection.request.projectId &&
    get().activeSessionId === selection.request.chatSessionId &&
    !get().isLoadingMessages;

  useAgentRunInterruptionStore.setState({
    refresh,
    hasPendingDiscard: (key) => pendingDiscards.has(key),
    isIdle,
    async resume(selection, run) {
      if (!resumePorts) return;
      const sameConversation = () => isSameConversation(selection);
      const canClaim = () =>
        sameConversation() &&
        !isWriteRestrictedByLicense() &&
        canScheduleQuiescenceMutation() &&
        !get().isStreaming &&
        !turnRuntime.coordinator.any() &&
        !hasPendingSessionMutations() &&
        run.phase === "resumable" &&
        isSelectedInterruptedRun(selection, run.runId, run.version);
      if (
        isInterruptedRunBusy(
          useAgentRunInterruptionStore.getState(),
          selection,
        ) ||
        !isIdle() ||
        !canClaim()
      )
        return;

      // 読込中の Stop も既存の送信準備の取消で拾う。
      const preflight = turnRuntime.claimSendPreflight(
        selection.key,
        selection.request.chatSessionId,
      );
      if (!preflight) return;
      // 送信開始で状態のキャッシュを消しても、再開中の帯は元の回を表示する。
      let operation: ResumingRun = { selection, run };
      useAgentRunInterruptionStore.setState(({ resuming }) => ({
        resuming: new Map(resuming).set(selection.key, operation),
      }));
      const refreshCurrent = () => {
        if (!sameConversation()) return;
        // 再開の終了後は、状態の再照会が済むまで元の会話だけを保護する。
        useAgentRunInterruptionStore.setState(({ resuming }) => {
          if (resuming.get(selection.key) !== operation) return {};
          operation = { ...operation, rechecking: true };
          return { resuming: new Map(resuming).set(selection.key, operation) };
        });
        inFlight = null;
        return refresh();
      };
      let attempted = false;
      try {
        const result = await resumePorts.admit(async (accepted) => {
          // 読み込み失敗は書き込みを始めていないので、追跡には完了として返す。
          const loaded = await resumePorts
            .load()
            .catch((error: unknown) => ({ error }));
          if ("error" in loaded) return loaded;
          if (!turnRuntime.isSendPreflightCurrent(preflight) || !canClaim())
            return;
          attempted = true;
          return loaded.resumeAgentRun(
            {
              get,
              set,
              subscribe,
              turnRuntime,
              userQuestionRuntime: resumePorts.userQuestionRuntime,
              dependencies: resumePorts.dependencies,
            },
            selection,
            run,
            sameConversation,
            accepted,
          );
        });
        if (typeof result === "object") throw result.error;
        if (attempted && sameConversation()) {
          const status = await refreshCurrent();
          if (
            result === "resume_unknown" &&
            (typeof status !== "object" ||
              !("phase" in status) ||
              status.phase === "waiting_for_recovery")
          ) {
            // main の引き渡し期限が過ぎた後に、同じ選択を一度だけ読み直す。
            await new Promise((resolve) => setTimeout(resolve, 15_001));
            await refreshCurrent();
          }
        }
        return result === "route_unsupported" ? result : undefined;
      } catch (error) {
        if (attempted) await refreshCurrent();
        throw error;
      } finally {
        turnRuntime.releaseSendPreflight(preflight);
        useAgentRunInterruptionStore.setState((state) => {
          if (state.resuming.get(selection.key) !== operation) return state;
          const resuming = new Map(state.resuming);
          resuming.delete(selection.key);
          return { resuming };
        });
      }
    },
    async retrySave(selection, run, targetIsCurrent, cut, confirmedScope) {
      const isCurrent = () =>
        useAgentRunInterruptionStore.getState().selection === selection &&
        isSameConversation(selection);
      let stopped = false;
      const getCurrentRun = () => {
        if (
          stopped ||
          !isCurrent() ||
          !canScheduleQuiescenceMutation() ||
          get().isStreaming ||
          turnRuntime.coordinator.any() ||
          turnRuntime.hasPendingCompletedTurnPersistence({
            kind: "session-id",
            sessionId: selection.request.chatSessionId,
          }) ||
          isWriteRestrictedByLicense()
        )
          return;

        const current = useAgentRunInterruptionStore
          .getState()
          .byConversation.get(selection.key);
        if (
          typeof current === "object" &&
          "runId" in current &&
          current.runId === run.runId &&
          current.version === run.version
        )
          return current;
      };
      const canWrite = () => {
        const current = getCurrentRun();
        return (
          current !== undefined &&
          "phase" in current &&
          current.phase === run.phase &&
          current.contentAvailable === run.contentAvailable &&
          (!cut || current.userMessageComplete === run.userMessageComplete) &&
          (targetIsCurrent?.() ?? true) &&
          !isChatSceneTransitionBlocked() &&
          !isTreeNavigationLeaseActive() &&
          !hasPendingSessionMutations()
        );
      };
      if (
        isInterruptedRunBusy(
          useAgentRunInterruptionStore.getState(),
          selection,
        ) ||
        run.phase === "waiting_for_recovery" ||
        !isIdle() ||
        !canWrite()
      )
        return;

      stopReplay = () => {
        stopped = true;
      };
      useAgentRunInterruptionStore.setState({ saving: true });
      const replay = async () => {
        const refreshCurrent = async () => {
          if (!isCurrent()) return;
          inFlight = null;
          return refresh();
        };
        try {
          const preservation = await import("./agentRunPreservation").catch(
            () => null,
          );
          if (!preservation) {
            await refreshCurrent();
            return false;
          }
          if (!canWrite()) return;
          const historyCut = cut && run.phase !== "waiting_for_save_replay";
          const result = await preservation.preserveInterruptedRun({
            request: selection.request,
            run,
            ...(historyCut ? { historyCutMessageId: cut.messageId } : {}),
            canEdit: cut?.canEdit,
            prepareDraft: cut?.prepareDraft,
            confirmed: targetIsCurrent !== undefined,
            confirmedScope,
            canWrite,
            canConfirmSavedUser: () => getCurrentRun() !== undefined,
            refresh: refreshCurrent,
            showMessages: (storedMessages, saved, userOnly) => {
              if (!isSameConversation(selection)) return;
              // この操作が保存した行だけを、確認した削除範囲に追加する。
              const persisted = cut ? saved : (storedMessages ?? saved);
              if (!storedMessages && saved.length === 0) return;
              const replacedIds = new Set(persisted.map(({ id }) => id));
              const displayed = get().messages;
              if (userOnly) {
                const reply = displayed.find(
                  ({ role }, index) =>
                    role === "assistant" &&
                    displayed[index - 1]?.id === userOnly.id,
                );
                if (userOnly.discarded) {
                  pendingDiscards.delete(selection.key);
                  if (reply) replacedIds.add(reply.id);
                } else if (reply && !replacedIds.has(reply.id)) {
                  pendingDiscards.set(selection.key, {
                    runId: run.runId,
                    replyId: reply.id,
                  });
                }
              }
              const messages = [
                ...persisted,
                ...displayed.filter(({ id }) => !replacedIds.has(id)),
              ].sort((left, right) =>
                left.createdAt < right.createdAt
                  ? -1
                  : left.createdAt > right.createdAt
                    ? 1
                    : 0,
              );
              cut?.onReplayMessages(messages);
              set({ messages });
            },
          });
          if (cut && result === true) {
            if (
              cut.canEdit &&
              (stopped || !targetIsCurrent?.() || !(await cut.canEdit()))
            )
              return;
            if (!stopped && targetIsCurrent?.()) await cut.proceed();
          }
          return result;
        } catch (error) {
          return isD2aEgressDenied(error) ? "profile_restricted" : false;
        } finally {
          stopReplay = undefined;
          useAgentRunInterruptionStore.setState({ saving: false });
        }
      };
      // 書き込みの終了は drain で待つ。中断時の保存の再試行には登録しない。
      return turnRuntime.trackTurn(replay());
    },
  });

  function observeSelection(): void {
    const { activeWorkspacePath, workspaceOpenRevision, workspaceHydrated } =
      useWorkspaceStore.getState();
    const { activeSessionId, isLoadingMessages } = get();
    const projectId = getLoadedProjectId();
    const selection =
      workspace &&
      workspaceHydrated &&
      workspace.path === activeWorkspacePath &&
      workspace.openRevision === workspaceOpenRevision &&
      projectId &&
      activeSessionId &&
      !isLoadingMessages
        ? {
            key: JSON.stringify([projectId, activeSessionId]),
            workspace,
            request: {
              projectId,
              chatSessionId: activeSessionId,
              expectedWorkspacePath: workspace.path,
            },
          }
        : null;
    if (
      useAgentRunInterruptionStore.getState().selection?.key === selection?.key
    )
      return;
    inFlight = null;
    useAgentRunInterruptionStore.setState(({ byConversation }) => ({
      selection,
      byConversation: selection
        ? new Map(byConversation).set(selection.key, "unknown")
        : byConversation,
    }));
    void refresh();
  }

  subscribeCurrentWorkspaceIdentity((next) => {
    if (
      workspace?.path === next?.path &&
      workspace?.openRevision === next?.openRevision
    )
      return;
    workspace = next;
    inFlight = null;
    pendingDiscards.clear();
    useAgentRunInterruptionStore.setState({
      selection: null,
      byConversation: new Map(),
      resuming: new Map(),
    });
    observeSelection();
  });
  useWorkspaceStore.subscribe(observeSelection);
  subscribeQuiescenceLease((change) => {
    if (change.active) {
      inFlight = null;
      stopReplay?.();
    } else if (change.releaseDisposition !== "renderer-teardown") {
      void refresh();
    }
  });
  subscribe((state, previous) => {
    if (state.isStreaming && !previous.isStreaming) {
      inFlight = null;
      const { selection, byConversation } =
        useAgentRunInterruptionStore.getState();
      if (selection) {
        useAgentRunInterruptionStore.setState({
          selection: { ...selection },
          byConversation: new Map(byConversation).set(selection.key, "unknown"),
        });
      }
    }
    if (
      state.activeSessionId !== previous.activeSessionId ||
      state.isLoadingMessages !== previous.isLoadingMessages
    ) {
      observeSelection();
    }
  });
  observeSelection();
  return refresh;
}

export function isSelectedInterruptedRun(
  selection: InterruptedConversation,
  runId: string,
  version: number,
): boolean {
  const state = useAgentRunInterruptionStore.getState();
  const current = state.byConversation.get(selection.key);
  return (
    state.selection === selection &&
    isCurrentWorkspaceIdentity(selection.workspace) &&
    getLoadedProjectId() === selection.request.projectId &&
    typeof current === "object" &&
    "phase" in current &&
    current.runId === runId &&
    current.version === version &&
    current.contentAvailable &&
    current.phase !== "waiting_for_recovery"
  );
}
