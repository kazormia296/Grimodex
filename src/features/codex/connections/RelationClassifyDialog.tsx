import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAiGate } from "@/features/ai-policy/useAiGate";
import { getProviderLabel } from "@/features/chat/providerLabels";
import { RelationNames } from "./RelationNames";
import { RelationClassifyResult } from "./RelationClassifyResult";
import { useRelationClassify } from "./useRelationClassify";

interface RelationClassifyDialogProps {
  projectId: string;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}

export function RelationClassifyDialog({
  projectId,
  onClose,
  onCloseAutoFocus,
}: RelationClassifyDialogProps) {
  const { t } = useTranslation();
  const gate = useAiGate("knowledgeWrite");
  const {
    state,
    sending,
    omitNames,
    omitCategories,
    change,
    send,
    close,
    refresh,
  } = useRelationClassify(projectId);
  const preview = state.kind === "preview" ? state.preview : null;
  const canSend = preview?.relationNames.some((name) => !omitNames.has(name));
  const label = "codex.connections.classify.";
  const requestClose = () => {
    close();
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) requestClose();
      }}
    >
      <DialogContent
        showClose={false}
        className="flex max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-xl flex-col gap-3 text-sm"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle className="text-base">{t(label + "title")}</DialogTitle>
          <DialogDescription>{t(label + "description")}</DialogDescription>
          {preview && (
            <p className="break-words font-medium">
              {t(label + "destination", {
                provider: getProviderLabel(preview.route.provider, t),
                model: preview.route.model,
              })}
            </p>
          )}
        </DialogHeader>
        {state.kind === "preview" && state.notices.length > 0 && (
          <div role="alert">
            {state.notices.map((key) => (
              <p key={key}>{t(label + key)}</p>
            ))}
          </div>
        )}
        {preview && (
          <>
            <div className="min-h-0 space-y-3 overflow-y-auto p-1">
              {!preview.relationNames.length && (
                <p role="status">{t(label + "empty")}</p>
              )}
              <RelationNames
                title={t(label + "names")}
                names={preview.relationNames}
                omitted={omitNames}
                disabled={sending}
                onChange={(name, omit) => change("names", name, omit)}
              />
              <RelationNames
                title={t(label + "existing")}
                names={preview.existingCategories}
                omitted={omitCategories}
                disabled={sending}
                onChange={(name, omit) => change("categories", name, omit)}
              />
              {preview.excluded > 0 && (
                <p>{t(label + "excluded", { count: preview.excluded })}</p>
              )}
              {preview.deferred > 0 && (
                <p>
                  {t(label + "deferred", { count: preview.deferred, max: 100 })}
                </p>
              )}
            </div>
            {canSend && (
              <p className="rounded-md bg-muted p-2 text-xs leading-5">
                {t(label + "notice")}
              </p>
            )}
          </>
        )}
        {state.kind === "result" && (
          <RelationClassifyResult projectId={projectId} result={state} />
        )}
        {(state.kind === "failed" || state.kind === "confirmationFailed") && (
          <p role="alert">{t(label + state.kind)}</p>
        )}
        <DialogFooter className="flex-wrap gap-2">
          {gate.tooltip && (
            <span className="mr-auto text-xs text-muted-foreground">
              {gate.tooltip}
            </span>
          )}
          <Button size="sm" variant="outline" onClick={requestClose}>
            {t("common.close")}
          </Button>
          {gate.presentation !== "hidden" &&
            (canSend ? (
              <Button
                size="sm"
                disabled={sending || gate.presentation !== "enabled"}
                onClick={() => void send()}
              >
                {t(label + (sending ? "sending" : "send"))}
              </Button>
            ) : (
              !preview &&
              state.kind !== "loading" && (
                <Button
                  size="sm"
                  disabled={gate.presentation !== "enabled"}
                  onClick={refresh}
                >
                  {t(label + "title")}
                </Button>
              )
            ))}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
