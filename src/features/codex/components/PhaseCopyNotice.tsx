import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog";

interface PhaseCopyNoticeProps {
  onChoose: (choice: "copy" | "empty" | "cancel") => void | (() => void);
}

export function PhaseCopyHint({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      className="block w-full shrink-0 truncate px-3 py-1 text-left text-xs text-muted-foreground underline hover:text-foreground"
      onClick={onClick}
    >
      {t("phase.copyNotice")}
    </button>
  );
}

export function PhaseCopyNotice({ onChoose }: PhaseCopyNoticeProps) {
  const { t } = useTranslation();
  const focusAfterClose = useRef<void | (() => void)>(undefined);
  const choose = (choice: "copy" | "empty") => {
    focusAfterClose.current = onChoose(choice);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onChoose("cancel");
      }}
    >
      <DialogContent
        showClose={false}
        aria-describedby={undefined}
        onEscapeKeyDown={(event) => event.stopPropagation()}
        onOpenAutoFocus={() => {
          const origin = document.activeElement;
          if (origin instanceof HTMLElement)
            focusAfterClose.current = () => origin.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          focusAfterClose.current?.();
        }}
      >
        <DialogTitle>{t("phase.copyNotice")}</DialogTitle>
        <DialogFooter className="flex-wrap">
          <Button
            type="button"
            variant="ghost"
            onClick={() => onChoose("cancel")}
          >
            {t("phase.cancelAction")}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => choose("empty")}
          >
            {t("phase.emptyAction")}
          </Button>
          <Button type="button" onClick={() => choose("copy")}>
            {t("phase.copyAction")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
