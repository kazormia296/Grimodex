import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ensureAgentRunInterruptTranslations } from "@/application/chat/agentRunInterruptTranslations";
import type { AgentRunDiscardConfirmRequest } from "@/application/chat/agentRunDiscardConfirm";

ensureAgentRunInterruptTranslations();

export default function AgentRunDiscardConfirmDialog({
  entry,
  unfinished,
  savingStoppedTurn,
  savesRequest,
  keepsReply,
  losesResume,
  losesRequest,
  answer,
}: AgentRunDiscardConfirmRequest) {
  const { t } = useTranslation();
  const discard = entry === "discard" && !savingStoppedTurn;
  return (
    <Dialog open onOpenChange={(open) => !open && answer(false)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t(
              unfinished
                ? "agentRunInterrupt.discardUnfinishedTitle"
                : discard
                  ? "agentRunInterrupt.discardTitle"
                  : "agentRunInterrupt.confirmTitle",
            )}
          </DialogTitle>
          <DialogDescription>
            {unfinished ? (
              t("agentRunInterrupt.discardUnfinishedNotice")
            ) : (
              <>
                {losesRequest !== undefined
                  ? t(
                      losesRequest
                        ? "agentRunInterrupt.historyCutWithRequest"
                        : "agentRunInterrupt.historyCut",
                    )
                  : (!discard || losesResume) &&
                    t(
                      `agentRunInterrupt.${savingStoppedTurn ? "confirmReplay" : "confirmDiscard"}.${entry}`,
                    )}
                {!savingStoppedTurn &&
                  losesRequest === undefined &&
                  savesRequest && (
                    <>
                      {" "}
                      {t(
                        keepsReply
                          ? "agentRunInterrupt.keepsReply"
                          : "agentRunInterrupt.keepsRequest",
                      )}
                    </>
                  )}
                {discard && <> {t("agentRunInterrupt.discardNotice")}</>}
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-2 sm:justify-end">
          <button
            type="button"
            data-testid="agent-run-discard-cancel"
            onClick={() => answer(false)}
            className="rounded-md border border-input px-3 py-1.5 text-sm hover:bg-muted"
          >
            {t(discard ? "agentRunInterrupt.discardCancel" : "common.cancel")}
          </button>
          <button
            type="button"
            data-testid="agent-run-discard-accept"
            onClick={() => answer(true)}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            {t(discard ? "agentRunInterrupt.discardAccept" : "common.confirm")}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
