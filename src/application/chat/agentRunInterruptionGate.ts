import { toast } from "sonner";
import { subscribeQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { isWriteRestrictedByLicense } from "@/features/license/gate";
import { listSessions } from "@/features/chat/chatApi";
import type {
  AgentRunInterruptedStatus,
  InterruptedSaveScope,
} from "@/../electron/shared/agentRunResumeWire";
import {
  canDiscardUnreadableRun,
  invokeAgentRunCloseAfterPreserve,
  invokeAgentRunInterruptedContent,
  invokeAgentRunInterruptedStatus,
} from "@/lib/agentRunResumeApi";
import i18next from "@/lib/i18n";
import {
  confirmAgentRunDiscard,
  getAgentRunDiscardConfirmStore,
} from "./agentRunDiscardConfirm";
import { ensureAgentRunInterruptTranslations } from "./agentRunInterruptTranslations";
import type {
  AgentRunEntry,
  AgentRunEntryAuthority,
  AgentRunHistoryCut,
} from "./agentRunInterruptionEntry";
import {
  isInterruptedRunBusy,
  useAgentRunInterruptionStore,
} from "./agentRunInterruptionStore";
export { canDiscardUnreadableRun };
export { observeInterruptedRuns } from "./agentRunInterruptionStore";

let checking = false;
let checkingDeletion = false;

export function checkSelectedRun(
  entry: AgentRunEntry,
  { isCurrent, projectId, sessionId, workspace }: AgentRunEntryAuthority,
  targetIsCurrent: () => boolean,
  cut?: AgentRunHistoryCut,
  requireMastra?: () => void,
): true | Promise<boolean> {
  const store = useAgentRunInterruptionStore;
  const { selection, byConversation, isIdle } = store.getState();
  const isBusy = () => isInterruptedRunBusy(store.getState(), selection);
  // 再開の読込中はまだ control がない。別会話からの送信もここで止める。
  const startsTurn =
    entry === "send" || entry === "continue" || entry === "regenerate";
  const canProceed = () =>
    (!startsTurn ||
      [...store.getState().resuming.values()].every((op) => op.rechecking)) &&
    isCurrent() &&
    targetIsCurrent();
  if (checking || isBusy() || !canProceed()) return Promise.resolve(false);
  const pass = (statusIsCurrent = () => true) => {
    if (!cut) return entry === "discard" ? Promise.resolve(false) : true;
    checking = true;
    return (async () => {
      if (cut.canEdit && !(await cut.canEdit())) return false;
      if (!canProceed() || !isIdle() || isBusy() || !statusIsCurrent())
        return false;
      await cut.proceed();
      return true;
    })().finally(() => {
      checking = false;
    });
  };
  if (!workspace || !projectId || !sessionId) return pass();
  if (
    !selection ||
    selection.request.projectId !== projectId ||
    selection.request.chatSessionId !== sessionId
  ) {
    return Promise.resolve(false);
  }
  const cached = store.getState().hasPendingDiscard(selection.key)
    ? undefined
    : byConversation.get(selection.key);
  const passKnownStatus = (status: typeof cached) => {
    const selected = store.getState().selection;
    return pass(
      () =>
        store.getState().selection === selected &&
        store.getState().byConversation.get(selection.key) === status,
    );
  };
  const waitingForRecovery =
    typeof cached === "object" &&
    "phase" in cached &&
    cached.phase === "waiting_for_recovery";
  if (
    (cached === "none" && !requireMastra) ||
    (waitingForRecovery &&
      entry !== "discard" &&
      cached.originRoute !== "mastra" &&
      !cut &&
      !requireMastra)
  )
    return passKnownStatus(cached);

  const sameSelection = () =>
    store.getState().selection === selection && canProceed();
  checking = true;
  return (async () => {
    const run =
      typeof cached === "object" &&
      (!waitingForRecovery || entry === "discard") &&
      !(cut && cached.status === "mastra_active")
        ? cached
        : await store.getState().refresh();
    if (!canProceed() || store.getState().selection?.key !== selection.key)
      return false;
    if (run === undefined && !sameSelection()) return false;
    const unfinished =
      typeof run === "object" &&
      run.status === "found" &&
      run.phase === "waiting_for_recovery" &&
      run.canDiscardUnfinished === true;
    if (entry === "discard" && (unfinished || canDiscardUnreadableRun(run))) {
      if (!sameSelection() || !isIdle() || isBusy()) return false;
      // 制限中は書けないので、回収待ちの破棄も止める（通常の中断の破棄と同じ検査）。
      if (unfinished && isWriteRestrictedByLicense()) return false;
      const confirm = confirmAgentRunDiscard({
        entry,
        unfinished,
        savingStoppedTurn: false,
        savesRequest: true,
        keepsReply: false,
        losesResume: true,
      });
      // 確認の間に制限されても、閉じる要求は送らない（確認の後にもう一度見る）。
      if (
        !(await confirm) ||
        !sameSelection() ||
        !isIdle() ||
        isBusy() ||
        (unfinished && isWriteRestrictedByLicense())
      )
        return false;
      const result = await invokeAgentRunCloseAfterPreserve({
        ...selection.request,
        runId: run.runId,
        expectedVersion: run.version,
        operationId: crypto.randomUUID(),
      });
      // none の再読込では selection が作り直されるが、同じ選択の request は保たれる。
      const refreshed = await store.getState().refresh(selection);
      if (
        result !== "discarded" &&
        (unfinished || result !== "discarded_unreadable")
      ) {
        // 回収待ちの破棄は、同じ回が回収待ちのまま残って断られた時も知らせる（版が変わっていても）。
        const stillWaiting =
          typeof refreshed === "object" &&
          refreshed.status === "found" &&
          refreshed.runId === run.runId &&
          refreshed.phase === "waiting_for_recovery";
        if (
          store.getState().selection?.request === selection.request &&
          ((unfinished && stillWaiting) ||
            refreshed === undefined ||
            refreshed === "unknown" ||
            (typeof refreshed === "object" &&
              refreshed.status === "unavailable"))
        ) {
          ensureAgentRunInterruptTranslations();
          toast.error(i18next.t("agentRunInterrupt.discardFailed"));
        }
        return false;
      }
      return (
        canProceed() &&
        store.getState().selection?.request === selection.request
      );
    }
    if (
      typeof run !== "object" ||
      !("phase" in run) ||
      run.phase === "waiting_for_recovery"
    ) {
      const unavailable =
        typeof run === "object" && run.status === "unavailable";
      const unverified = typeof run !== "object" || unavailable;
      if (
        !cut &&
        run !== "none" &&
        (unverified ||
          ("originRoute" in run && run.originRoute === "mastra")) &&
        requireMastra &&
        startsTurn
      ) {
        requireMastra();
        return true;
      }
      if (!cut) return !unavailable && entry !== "discard";
      const mastraRecovery =
        typeof run === "object" &&
        run.status === "found" &&
        run.originRoute === "mastra" &&
        run.phase === "waiting_for_recovery";
      if (
        (run !== "none" && unverified) ||
        (typeof run === "object" && run.status === "mastra_active") ||
        mastraRecovery
      ) {
        ensureAgentRunInterruptTranslations();
        toast.error(i18next.t("agentRunInterrupt.historyCutUnverified"));
        return false;
      }
      return await passKnownStatus(run);
    }
    const interruptedRun = run as AgentRunInterruptedStatus;
    if (!sameSelection() || !isIdle() || isBusy()) return false;

    const matchesRun = () => {
      const current = store.getState().byConversation.get(selection.key);
      return (
        sameSelection() &&
        typeof current === "object" &&
        "runId" in current &&
        "version" in current &&
        current.runId === interruptedRun.runId &&
        current.version === interruptedRun.version &&
        "phase" in current &&
        current.phase === interruptedRun.phase &&
        current.originRoute === interruptedRun.originRoute &&
        current.contentAvailable === interruptedRun.contentAvailable &&
        (!cut ||
          current.userMessageComplete === interruptedRun.userMessageComplete)
      );
    };
    // 追記では中断行を閉じない。送信の可否と記憶の切り離しは main が判定する。
    if (
      requireMastra &&
      interruptedRun.originRoute === "mastra" &&
      startsTurn
    ) {
      if (!matchesRun()) return false;
      requireMastra();
      return true;
    }
    const savingStoppedTurn =
      interruptedRun.phase === "waiting_for_save_replay";
    let confirmedScope: InterruptedSaveScope | undefined;
    let keepsReply = false;
    if (!cut && !savingStoppedTurn) {
      const plan = await invokeAgentRunInterruptedContent({
        ...selection.request,
        runId: interruptedRun.runId,
        expectedVersion: interruptedRun.version,
      });
      if (!matchesRun() || !isIdle() || isBusy()) return false;
      if (
        typeof plan !== "object" ||
        plan.status !== "found" ||
        plan.next !== "discard" ||
        (plan.scope !== "none") !== interruptedRun.contentAvailable
      ) {
        ensureAgentRunInterruptTranslations();
        toast.error(i18next.t("agentRunInterrupt.requestUnavailable"));
        return false;
      }
      confirmedScope = plan.scope;
      keepsReply =
        plan.scope === "user_and_assistant" ||
        interruptedRun.savedPendingDiscard ||
        plan.assistantMessage !== null;
    }
    const confirm = confirmAgentRunDiscard({
      entry,
      savingStoppedTurn,
      savesRequest: interruptedRun.contentAvailable,
      keepsReply,
      losesResume:
        interruptedRun.resumable || interruptedRun.phase === "blocked",
      ...(cut && !savingStoppedTurn
        ? { losesRequest: interruptedRun.userMessageComplete !== true }
        : {}),
    });
    const { request } = getAgentRunDiscardConfirmStore().getState();
    const cancelIfStale = () => {
      if (!matchesRun() || !isIdle() || isBusy()) request?.answer(false);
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

    if (cut && (!matchesRun() || !isIdle())) return false;
    const result = await store
      .getState()
      .retrySave(selection, interruptedRun, canProceed, cut, confirmedScope);
    if (
      result === "profile_restricted" ||
      result === false ||
      result === "cut_not_allowed" ||
      result === "cut_conflict"
    ) {
      ensureAgentRunInterruptTranslations();
      toast.error(
        i18next.t(
          result === "profile_restricted"
            ? "agentRunInterrupt.saveReplayProfileRestricted"
            : result === "cut_not_allowed"
              ? "agentRunInterrupt.historyCutNotAllowed"
              : result === "cut_conflict"
                ? "agentRunInterrupt.historyCutConflict"
                : savingStoppedTurn
                  ? "agentRunInterrupt.saveReplayFailed"
                  : cut
                    ? "agentRunInterrupt.historyCutUnverified"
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
        ((status.status === "unavailable" &&
          !canDiscardUnreadableRun(status)) ||
          (status.status === "found" &&
            status.originRoute === "mastra" &&
            status.phase === "waiting_for_recovery"))
      ) {
        note = "deleteNoticeUnverified";
        continue;
      }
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
