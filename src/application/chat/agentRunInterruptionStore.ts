import { create } from "zustand";
import type {
  AgentRunInterruptedStatus,
  AgentRunResumeRequests,
} from "@/../electron/shared/agentRunResumeWire";
import {
  isQuiescenceLeaseActive,
  isRendererTeardownStarted,
  subscribeQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import type { ChatTurnStorePorts } from "./chatStoreActionPorts";
import { useWorkspaceStore } from "@/features/workspace/store";
import { invokeAgentRunInterruptedStatus } from "@/lib/agentRunResumeApi";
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
}

export const useAgentRunInterruptionStore = create<AgentRunInterruptionState>(
  () => ({ selection: null, byConversation: new Map() }),
);

export function observeInterruptedRuns({
  get,
  subscribe,
}: Pick<ChatTurnStorePorts, "get" | "subscribe">) {
  let workspace = getCurrentWorkspaceIdentity();
  let inFlight: Promise<void> | null = null;

  function refresh(): Promise<void> | undefined {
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
      },
    );
    inFlight = read;
    return read;
  }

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
