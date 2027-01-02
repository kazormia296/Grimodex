import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import {
  isChatSceneTransitionBlocked,
  isTreeNavigationLeaseActive,
} from "@/lib/chatNavigationGuard";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { AGENT_RUN_NOTIFY_ENABLED } from "./agentRunNotifyAvailability";
import {
  captureSessionMutationAuthority,
  hasPendingSessionMutations,
  isSessionMutationAuthorityCurrent,
} from "./chatSessionAuthority";
import type { ChatState } from "./chatStoreTypes";
import type { ChatMessage } from "@/features/chat/chatTypes";

export type AgentRunEntry =
  | "send"
  | "regenerate"
  | "continue"
  | "deleteReply"
  | "historyCut"
  | "adopt"
  | "discard";

export type AgentRunSendOptions = NonNullable<
  Parameters<ChatState["sendMessage"]>[2]
> & {
  interruptedContinuation?: () => boolean;
  beforeAdmittedSend?: () => Promise<boolean>;
};

export function captureAgentRunEntryAuthority(get: () => ChatState) {
  const state = get();
  const authority = captureSessionMutationAuthority(state);
  const workspace = getCurrentWorkspaceIdentity();
  const projectId = getLoadedProjectId();
  const sessionId = state.activeSessionId;
  const isConversationCurrent = () =>
    getLoadedProjectId() === projectId &&
    (workspace
      ? isCurrentWorkspaceIdentity(workspace)
      : getCurrentWorkspaceIdentity() === null) &&
    isSessionMutationAuthorityCurrent(authority, get()) &&
    sessionId === get().activeSessionId;
  return {
    projectId,
    workspace,
    sessionId,
    isConversationCurrent,
    isCurrent: () =>
      isConversationCurrent() &&
      canScheduleQuiescenceMutation() &&
      !isTreeNavigationLeaseActive() &&
      !isChatSceneTransitionBlocked() &&
      !hasPendingSessionMutations() &&
      !get().isStreaming &&
      !get().isLoadingSessions &&
      !get().isLoadingMessages,
  };
}

export type AgentRunEntryAuthority = ReturnType<
  typeof captureAgentRunEntryAuthority
>;

export interface AgentRunHistoryCut {
  messageId: string;
  isCurrent: () => boolean;
  canEdit?: () => Promise<boolean>;
  prepareDraft?: () => boolean;
  onReplayMessages: (messages: ChatMessage[]) => void;
  proceed: () => Promise<void>;
}

let gate: typeof import("./agentRunInterruptionGate") | undefined;
let loadingGate: Promise<NonNullable<typeof gate>> | undefined;

export function loadAgentRunInterruptionGate() {
  return (loadingGate ??= import("./agentRunInterruptionGate").then(
    (module) => (gate = module),
    (error: unknown) => {
      loadingGate = undefined;
      throw error;
    },
  ));
}

export function checkAgentRunEntry(
  entry: AgentRunEntry,
  get: () => ChatState,
  targetIsCurrent: () => boolean = () => true,
  requireMastra?: () => void,
): true | Promise<boolean> {
  if (AGENT_RUN_NOTIFY_ENABLED) {
    const authority = captureAgentRunEntryAuthority(get);
    const check = (module: NonNullable<typeof gate>) =>
      module.checkSelectedRun(
        entry,
        authority,
        targetIsCurrent,
        undefined,
        requireMastra,
      );
    if (gate) return check(gate);
    return loadAgentRunInterruptionGate().then(check, () => false);
  }
  return true;
}

export function checkAgentRunDeletion(
  authority: AgentRunEntryAuthority,
  projectId: string,
  sessionId?: string,
): "" | Promise<string | null> {
  if (AGENT_RUN_NOTIFY_ENABLED) {
    return loadAgentRunInterruptionGate()
      .then((module) =>
        module.interruptedDeletionNote(authority, projectId, sessionId),
      )
      .catch(() => null);
  }
  return "";
}

export async function runAgentRunHistoryCut(
  authority: AgentRunEntryAuthority,
  cut: AgentRunHistoryCut,
): Promise<void> {
  const module =
    gate ?? (await loadAgentRunInterruptionGate().catch(() => null));
  await module?.checkSelectedRun("historyCut", authority, cut.isCurrent, cut);
}
