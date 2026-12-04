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
  savingStoppedTurn,
  savesRequest,
  losesRequest,
  answer,
}: AgentRunDiscardConfirmRequest) {
  const { t } = useTranslation();
  return (
    <Dialog open onOpenChange={(open) => !open && answer(false)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("agentRunInterrupt.confirmTitle")}</DialogTitle>
          <DialogDescription>
            {losesRequest !== undefined
              ? t(
                  losesRequest
                    ? "agentRunInterrupt.historyCutWithRequest"
                    : "agentRunInterrupt.historyCut",
                )
              : t(
                  `agentRunInterrupt.${savingStoppedTurn ? "confirmReplay" : "confirmDiscard"}.${entry}`,
                )}
            {!savingStoppedTurn &&
              losesRequest === undefined &&
              savesRequest && <> {t("agentRunInterrupt.keepsRequest")}</>}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-2 sm:justify-end">
          <button
            type="button"
            data-testid="agent-run-discard-cancel"
            onClick={() => answer(false)}
            className="rounded-md border border-input px-3 py-1.5 text-sm hover:bg-muted"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            data-testid="agent-run-discard-accept"
            onClick={() => answer(true)}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            {entry === "discard" && !savingStoppedTurn
              ? t("agentRunInterrupt.discard")
              : t("common.confirm")}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
