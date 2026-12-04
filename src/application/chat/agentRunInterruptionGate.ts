import { toast } from "sonner";
import { subscribeQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { listSessions } from "@/features/chat/chatApi";
import { invokeAgentRunInterruptedStatus } from "@/lib/agentRunResumeApi";
import i18next from "@/lib/i18n";
import {
  confirmAgentRunDiscard,
  getAgentRunDiscardConfirmStore,
} from "./agentRunDiscardConfirm";
import { ensureAgentRunInterruptTranslations } from "./agentRunInterruptTranslations";
import type {
  AgentRunEntry,
  AgentRunEntryAuthority,
} from "./agentRunInterruptionEntry";
import { useAgentRunInterruptionStore } from "./agentRunInterruptionStore";
export { observeInterruptedRuns } from "./agentRunInterruptionStore";

let checking = false;
let checkingDeletion = false;

export function checkSelectedRun(
  entry: AgentRunEntry,
  { isCurrent, projectId, sessionId, workspace }: AgentRunEntryAuthority,
  targetIsCurrent: () => boolean,
): true | Promise<boolean> {
  const store = useAgentRunInterruptionStore;
  const { selection, byConversation, saving, isIdle } = store.getState();
  const canProceed = () => isCurrent() && targetIsCurrent();
  if (checking || saving || !canProceed()) return Promise.resolve(false);
  if (!workspace || !projectId || !sessionId) {
    return entry === "discard" ? Promise.resolve(false) : true;
  }
  if (
    !selection ||
    selection.request.projectId !== projectId ||
    selection.request.chatSessionId !== sessionId
  ) {
    return Promise.resolve(false);
  }
  const cached = byConversation.get(selection.key);
  if (
    cached === "none" ||
    (typeof cached === "object" && cached.phase === "waiting_for_recovery")
  ) {
    return entry === "discard" ? Promise.resolve(false) : true;
  }

  const sameSelection = () =>
    store.getState().selection === selection && canProceed();
  checking = true;
  return (async () => {
    const run =
      typeof cached === "object" ? cached : await store.getState().refresh();
    if (!canProceed() || store.getState().selection?.key !== selection.key)
      return false;
    if (run === undefined && !sameSelection()) return false;
    if (typeof run !== "object" || run.phase === "waiting_for_recovery")
      return entry !== "discard";
    if (!sameSelection() || !isIdle() || store.getState().saving) return false;

    const matchesRun = () => {
      const current = store.getState().byConversation.get(selection.key);
      return (
        sameSelection() &&
        typeof current === "object" &&
        current.runId === run.runId &&
        current.version === run.version &&
        current.phase === run.phase &&
        current.contentAvailable === run.contentAvailable
      );
    };
    const savingStoppedTurn = run.phase === "waiting_for_save_replay";
    const confirm = confirmAgentRunDiscard({
      entry,
      savingStoppedTurn,
      savesRequest: run.contentAvailable,
    });
    const { request } = getAgentRunDiscardConfirmStore().getState();
    const cancelIfStale = () => {
      if (!matchesRun() || !isIdle()) request?.answer(false);
    };
    const unsubscribeStore = store.subscribe(cancelIfStale);
    const unsubscribeLease = subscribeQuiescenceLease(({ active }) => {
      if (active) request?.answer(false);
    });
    try {
      if (!(await confirm) || !matchesRun()) return false;
    } finally {
      unsubscribeStore();
      unsubscribeLease();
    }

    const result = await store.getState().retrySave(selection, run, canProceed);
    if (result === "profile_restricted" || result === false) {
      ensureAgentRunInterruptTranslations();
      toast.error(
        i18next.t(
          result === "profile_restricted"
            ? "agentRunInterrupt.saveReplayProfileRestricted"
            : savingStoppedTurn
              ? "agentRunInterrupt.saveReplayFailed"
              : "agentRunInterrupt.discardFailed",
        ),
      );
    }
    return result === true && canProceed();
  })().finally(() => {
    checking = false;
  });
}

export async function interruptedDeletionNote(
  { projectId, workspace, isCurrent }: AgentRunEntryAuthority,
  expectedProjectId: string,
  sessionId?: string,
): Promise<string | null> {
  if (checkingDeletion || !isCurrent() || projectId !== expectedProjectId)
    return null;
  if (!workspace) return "";
  checkingDeletion = true;
  try {
    // 全履歴の削除対象には、表示中のスコープ以外の会話も含まれる。
    const sessions = sessionId
      ? [{ id: sessionId }]
      : await listSessions(projectId).catch(() => undefined);
    let note = sessions ? "" : "deleteNoticeUnverified";
    for (const { id } of sessions ?? []) {
      if (!isCurrent()) return null;
      const status = await invokeAgentRunInterruptedStatus({
        projectId,
        chatSessionId: id,
        expectedWorkspacePath: workspace.path,
      });
      if (!isCurrent()) return null;
      if (
        typeof status === "object" &&
        status.phase !== "waiting_for_recovery"
      ) {
        note = "deleteNotice";
        break;
      }
      if (typeof status !== "object" && status !== "none")
        note = "deleteNoticeUnverified";
    }
    if (!isCurrent()) return null;
    if (!note) return "";
    ensureAgentRunInterruptTranslations();
    return i18next.t(`agentRunInterrupt.${note}`);
  } finally {
    checkingDeletion = false;
  }
}
