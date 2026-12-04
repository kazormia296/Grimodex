import { create } from "zustand";
import type {
  AgentRunInterruptedStatus,
  AgentRunResumeRequests,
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
import type { AgentRunHistoryCut } from "./agentRunInterruptionEntry";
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

type InterruptionStatus = "unknown" | "none" | AgentRunInterruptedStatus;

export interface InterruptedConversation {
  key: string;
  workspace: WorkspaceIdentity;
  request: AgentRunResumeRequests["agent_run_interrupted_status"];
}

interface AgentRunInterruptionState {
  selection: InterruptedConversation | null;
  byConversation: ReadonlyMap<string, InterruptionStatus>;
  saving: boolean;
  refresh: () => Promise<InterruptionStatus | undefined> | undefined;
  isIdle: () => boolean;
  retrySave: (
    selection: InterruptedConversation,
    run: AgentRunInterruptedStatus,
    targetIsCurrent?: () => boolean,
    cut?: AgentRunHistoryCut,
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
    refresh: () => undefined,
    isIdle: () => false,
    retrySave: async () => undefined,
  }),
);

export function observeInterruptedRuns({
  get,
  set,
  subscribe,
  turnRuntime,
}: ChatTurnStorePorts & { turnRuntime: ChatTurnRuntime }) {
  let workspace = getCurrentWorkspaceIdentity();
  let inFlight: Promise<InterruptionStatus | undefined> | null = null;
  let stopReplay: (() => void) | undefined;

  function refresh(): Promise<InterruptionStatus | undefined> | undefined {
    const { selection } = useAgentRunInterruptionStore.getState();
    if (
      !selection ||
      getLoadedProjectId() !== selection.request.projectId ||
      get().isStreaming ||
      isQuiescenceLeaseActive() ||
      isRendererTeardownStarted()
    )
      return;
    if (inFlight) return inFlight;
    const read = invokeAgentRunInterruptedStatus(selection.request).then(
      (result) => {
        if (inFlight !== read) return;
        inFlight = null;
        if (getLoadedProjectId() !== selection.request.projectId) return;
        const status =
          result === "none" || typeof result === "object" ? result : "unknown";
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
    !turnRuntime.hasPendingTurns() && !turnRuntime.coordinator.current();

  useAgentRunInterruptionStore.setState({
    refresh,
    isIdle,
    async retrySave(selection, run, targetIsCurrent, cut) {
      const isCurrent = () =>
        useAgentRunInterruptionStore.getState().selection === selection &&
        isCurrentWorkspaceIdentity(selection.workspace) &&
        getLoadedProjectId() === selection.request.projectId &&
        get().activeSessionId === selection.request.chatSessionId &&
        !get().isLoadingMessages;
      let stopped = false;
      const getCurrentRun = () => {
        if (
          stopped ||
          !isCurrent() ||
          !canScheduleQuiescenceMutation() ||
          get().isStreaming ||
          turnRuntime.coordinator.current() ||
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
          current.runId === run.runId &&
          current.version === run.version
        )
          return current;
      };
      const canWrite = () => {
        const current = getCurrentRun();
        return (
          current?.phase === run.phase &&
          current.contentAvailable === run.contentAvailable &&
          (!cut || current.userMessageComplete === run.userMessageComplete) &&
          (targetIsCurrent?.() ?? true) &&
          !isChatSceneTransitionBlocked() &&
          !isTreeNavigationLeaseActive() &&
          !hasPendingSessionMutations()
        );
      };
      if (
        useAgentRunInterruptionStore.getState().saving ||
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
            canWrite,
            canConfirmSavedUser: () => getCurrentRun() !== undefined,
            refresh: refreshCurrent,
            showMessages: (storedMessages, saved) => {
              // この操作が保存した行だけを、確認した削除範囲に追加する。
              const persisted = cut ? saved : (storedMessages ?? saved);
              if (!storedMessages && saved.length === 0) return;
              const storedIds = new Set(persisted.map(({ id }) => id));
              const messages = [
                ...persisted,
                ...get().messages.filter(({ id }) => !storedIds.has(id)),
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
    useAgentRunInterruptionStore.setState({
      selection: null,
      byConversation: new Map(),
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
    current.runId === runId &&
    current.version === version &&
    current.contentAvailable &&
    current.phase !== "waiting_for_recovery"
  );
}
