import { Suspense, lazy, useId, useMemo } from "react";
import { atom, useAtom } from "jotai";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { ensureAgentRunInterruptTranslations } from "@/application/chat/agentRunInterruptTranslations";
import {
  useAgentRunInterruptionStore,
  type InterruptedConversation,
} from "@/application/chat/agentRunInterruptionStore";
import { useLicenseWriteRestricted } from "@/features/license/gate";
import { canDiscardUnreadableRun } from "@/lib/agentRunResumeApi";
import { useInterruptedRun } from "../useInterruptedRun";
import { checkAgentRunEntry } from "@/application/chat/agentRunInterruptionEntry";
import { useChatStore } from "../chatStore";

const InterruptedRunPreview = lazy(() => import("./InterruptedRunPreview"));
ensureAgentRunInterruptTranslations();

interface SelectedRun {
  selection: InterruptedConversation;
  runId: string;
  version: number;
}

export default function InterruptedRunBar() {
  const { t } = useTranslation();
  const interruption = useInterruptedRun(true);
  const saving = useAgentRunInterruptionStore((state) => state.saving);
  const resume = useAgentRunInterruptionStore((state) => state.resume);
  const retrySave = useAgentRunInterruptionStore((state) => state.retrySave);
  const licenseRestricted = useLicenseWriteRestricted();
  const licenseReasonId = useId();
  const headingId = useId();
  const previewId = useId();
  const [opened, setOpened] = useAtom(
    useMemo(() => atom<SelectedRun | null>(null), []),
  );
  const [resumeUnavailable, setResumeUnavailable] = useAtom(
    useMemo(() => atom<SelectedRun | null>(null), []),
  );
  // 制限で保存を拒まれた回。会話と回の組で覚え、別の回には持ち越さない。
  const [restricted, setRestricted] = useAtom(
    useMemo(() => atom<string | null>(null), []),
  );
  if (!interruption) return null;
  const { run, selection, isResuming } = interruption;
  if (!("phase" in run)) {
    const discardable = canDiscardUnreadableRun(run);
    return (
      <section
        role="region"
        className="min-w-0 shrink-0 border-t border-border bg-muted/30 px-4 py-2 text-sm"
      >
        <h3 className="font-medium">
          {t(
            discardable
              ? "agentRunInterrupt.title"
              : "agentRunInterrupt.previousRunUnverified",
          )}
        </h3>
        <p className="text-muted-foreground">
          {t(
            discardable
              ? "agentRunInterrupt.unreadableDiscard"
              : "agentRunInterrupt.stateUnavailable",
          )}
        </p>
        {!discardable && (
          <p className="text-muted-foreground">
            {t("agentRunInterrupt.checkAgainHint")}
          </p>
        )}
        <button
          type="button"
          disabled={saving}
          className="mt-1 text-xs underline disabled:opacity-50"
          onClick={() => {
            if (!discardable) {
              void useAgentRunInterruptionStore.getState().refresh();
              return;
            }
            void checkAgentRunEntry("discard", useChatStore.getState, () => {
              const state = useAgentRunInterruptionStore.getState();
              const current = state.byConversation.get(selection.key);
              return (
                state.selection === selection &&
                canDiscardUnreadableRun(current) &&
                current.runId === run.runId &&
                current.version === run.version
              );
            });
          }}
        >
          {t(
            discardable
              ? "agentRunInterrupt.discard"
              : "agentRunInterrupt.checkAgain",
          )}
        </button>
      </section>
    );
  }
  const canResume = run.phase === "resumable";
  const restrictedKey = JSON.stringify([selection.key, run.runId]);
  const waitingForSave = run.phase === "waiting_for_save_replay";
  const waitingForRecovery = run.phase === "waiting_for_recovery";
  const expanded =
    opened?.selection === selection &&
    opened.runId === run.runId &&
    opened.version === run.version;
  let message;
  if (isResuming) {
    message = "agentRunInterrupt.resuming";
  } else if (waitingForRecovery) {
    message =
      run.userMessageComplete || run.runStatus === "finalizing"
        ? "agentRunInterrupt.recoveryHint"
        : "agentRunInterrupt.discardUnsavedRequest";
  } else if (saving && waitingForSave) {
    message = "agentRunInterrupt.savingStoppedTurn";
  } else if (run.phase === "blocked" || run.phase === "not_resumable") {
    message =
      run.reason?.kind === "blocked" || run.reason?.kind === "not_resumable"
        ? `agentRunInterrupt.reason.${run.reason.code}`
        : "agentRunInterrupt.stateUnavailable";
  } else {
    message = `agentRunInterrupt.${run.phase}`;
  }

  return (
    <section
      role="region"
      aria-labelledby={headingId}
      aria-busy={isResuming || saving}
      className="min-w-0 shrink-0 border-t border-border bg-muted/30 px-4 py-2 text-sm"
    >
      <h3 id={headingId} className="font-medium">
        {t(
          waitingForRecovery
            ? "agentRunInterrupt.previousRunUnverified"
            : "agentRunInterrupt.title",
        )}
      </h3>
      <p className="text-muted-foreground">{t(message)}</p>
      {run.phase === "not_resumable" &&
        run.reason?.kind === "not_resumable" &&
        run.reason.code === "route_unsupported" && (
          <p className="text-muted-foreground">
            {t(
              run.originRoute === "mastra" && run.userMessageComplete === false
                ? "agentRunInterrupt.discardUnsavedRequest"
                : "agentRunInterrupt.rewriteUnavailable",
            )}
          </p>
        )}
      {canResume && licenseRestricted && (
        <p id={licenseReasonId} className="text-muted-foreground">
          {t("agentRunInterrupt.reason.license_restricted")}
        </p>
      )}
      {canResume &&
        resumeUnavailable?.selection === selection &&
        resumeUnavailable.runId === run.runId &&
        resumeUnavailable.version === run.version && (
          <p role="status" className="text-muted-foreground">
            {t("agentRunInterrupt.resumeRouteUnsupported")}
          </p>
        )}
      {restricted === restrictedKey && (
        <p role="status" className="text-muted-foreground">
          {t("agentRunInterrupt.saveReplayProfileRestricted")}
        </p>
      )}
      {waitingForSave && !isResuming && (
        <button
          type="button"
          disabled={saving}
          aria-busy={saving}
          className="mt-1 text-xs underline disabled:opacity-50"
          onClick={() => {
            setRestricted(null);
            void retrySave(selection, run).then((result) => {
              if (result === "profile_restricted") setRestricted(restrictedKey);
              else if (result === false)
                toast.error(t("agentRunInterrupt.saveReplayFailed"));
            });
          }}
        >
          {t("agentRunInterrupt.retrySave")}
        </button>
      )}
      {canResume && (
        <button
          type="button"
          disabled={saving || isResuming || licenseRestricted}
          aria-describedby={licenseRestricted ? licenseReasonId : undefined}
          className="me-2 mt-1 text-xs underline disabled:opacity-50"
          onClick={() => {
            setResumeUnavailable(null);
            void resume(selection, run)
              .then((result) => {
                if (result === "route_unsupported") {
                  setResumeUnavailable({
                    selection,
                    runId: run.runId,
                    version: run.version,
                  });
                }
              })
              .catch(() => toast.error(t("agentRunInterrupt.resumeFailed")));
          }}
        >
          {t("agentRunInterrupt.resume")}
        </button>
      )}
      {!waitingForSave && (!waitingForRecovery || run.canDiscardUnfinished) && (
        <button
          type="button"
          disabled={saving || isResuming}
          className="mt-1 text-xs underline disabled:opacity-50"
          onClick={() => {
            void checkAgentRunEntry("discard", useChatStore.getState, () => {
              const state = useAgentRunInterruptionStore.getState();
              const current = state.byConversation.get(selection.key);
              return (
                state.selection === selection &&
                typeof current === "object" &&
                "runId" in current &&
                "version" in current &&
                (!waitingForRecovery ||
                  (current.status === "found" &&
                    current.canDiscardUnfinished === true)) &&
                current.runId === run.runId &&
                current.version === run.version
              );
            });
          }}
        >
          {t("agentRunInterrupt.discard")}
        </button>
      )}
      {!waitingForRecovery && run.contentAvailable && !isResuming && (
        <>
          <button
            type="button"
            className="mt-1 text-xs underline"
            aria-expanded={expanded}
            aria-controls={previewId}
            onClick={() =>
              setOpened(
                expanded
                  ? null
                  : {
                      selection,
                      runId: run.runId,
                      version: run.version,
                    },
              )
            }
          >
            {t(
              expanded
                ? "agentRunInterrupt.hideRequest"
                : "agentRunInterrupt.showRequest",
            )}
          </button>
          <div id={previewId} hidden={!expanded}>
            {expanded && (
              <Suspense
                fallback={
                  <p role="status">{t("agentRunInterrupt.loadingRequest")}</p>
                }
              >
                <InterruptedRunPreview
                  selection={selection}
                  runId={run.runId}
                  version={run.version}
                />
              </Suspense>
            )}
          </div>
        </>
      )}
    </section>
  );
}
