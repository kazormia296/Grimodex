import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  getLoadedProjectId,
  getProjectRevision,
  subscribeCurrentProjectChange,
} from "@/application/project/currentProjectAuthority";
import {
  getWorkspaceBindingRevision,
  subscribeCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { PlotReviewSession } from "./PlotReviewSession";

type ExtractionStatus =
  | "running"
  | "settings"
  | "truncated"
  | "changed"
  | "no-candidates"
  | "all-dropped"
  | "limit"
  | "blocked";

export interface PlotThreadExtractionDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly status?: ExtractionStatus;
}

export function PlotThreadExtractionDialog({
  open,
  onOpenChange,
  status,
}: PlotThreadExtractionDialogProps) {
  const { t } = useTranslation();
  const project = useSyncExternalStore(
    subscribeCurrentProjectChange,
    getProjectRevision,
  );
  const workspace = useSyncExternalStore(
    subscribeCurrentWorkspaceIdentity,
    getWorkspaceBindingRevision,
  );
  const projectId = getLoadedProjectId();
  const close = () => onOpenChange(false);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90vh] max-w-xl flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>{t("plotThread.reviewExtract.button")}</DialogTitle>
          <DialogDescription>
            {t("plotThread.reviewExtract.hint")}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-3 overflow-auto text-sm">
          {status && (
            <p role="status">
              {t(`plotThread.reviewExtract.status.${status}`)}
            </p>
          )}
          {open && projectId && (
            <PlotReviewSession
              key={`${project}:${workspace}`}
              projectId={projectId}
              close={close}
            />
          )}
        </div>
        <DialogFooter>
          <button
            type="button"
            onClick={close}
            className="rounded px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent"
          >
            {t("common.close", "閉じる")}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
