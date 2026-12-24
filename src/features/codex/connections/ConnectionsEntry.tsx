import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { isPanelWindow } from "@/features/layout/multiwindow/panelWindow";
import { useViewportProfile } from "@/runtime/useViewportProfile";
import type { CodexEntry } from "../api";
import { CODEX_CONNECTIONS_UI_ENABLED } from "./connectionsAvailability";
import { ensureConnectionsTranslations } from "./connectionsTranslations";
import { ConnectionsDialog } from "./ConnectionsDialog";

ensureConnectionsTranslations();

export function ConnectionsEntry({ entry }: { entry: CodexEntry }) {
  const { t } = useTranslation();
  const { profile } = useViewportProfile({ observeNode: false });
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const hidden = profile === "phone" || isPanelWindow();

  useEffect(() => {
    if (hidden) setOpen(false);
  }, [hidden]);

  if (!CODEX_CONNECTIONS_UI_ENABLED || hidden) return null;
  return (
    <div className="space-y-2 border-b border-border pb-4">
      <Button ref={triggerRef} size="sm" onClick={() => setOpen(true)}>
        {t("codex.connections.title")}
      </Button>
      <p className="text-xs leading-5 text-muted-foreground">
        {t("codex.connections.entryHint")}
      </p>
      {open && (
        <ConnectionsDialog
          entry={entry}
          open
          onOpenChange={(next) => setOpen(next)}
          onCloseAutoFocus={(event) => {
            if (triggerRef.current?.isConnected) {
              event.preventDefault();
              triggerRef.current.focus({ preventScroll: true });
            }
          }}
        />
      )}
    </div>
  );
}
