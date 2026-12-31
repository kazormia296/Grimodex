import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAiGate } from "@/features/ai-policy/useAiGate";
import { Button } from "@/components/ui/button";
import { isPanelWindow } from "@/features/layout/multiwindow/panelWindow";
import { useViewportProfile } from "@/runtime/useViewportProfile";
import type { CodexEntry } from "../api";
import { CODEX_CONNECTIONS_UI_ENABLED } from "./connectionsAvailability";
import { ensureConnectionsTranslations } from "./connectionsTranslations";
import { ConnectionsDialog } from "./ConnectionsDialog";

ensureConnectionsTranslations();

const RelationClassifyDialog = lazy(() =>
  import("./RelationClassifyDialog").then((m) => ({
    default: m.RelationClassifyDialog,
  })),
);

export function ConnectionsEntry({ entry }: { entry: CodexEntry }) {
  const { t } = useTranslation();
  const { profile } = useViewportProfile({ observeNode: false });
  const [open, setOpen] = useState(false);
  const [classify, setClassify] = useState(false);
  const classifyRef = useRef<HTMLButtonElement>(null);
  const gate = useAiGate("knowledgeWrite");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const hidden = profile === "phone" || isPanelWindow();

  useEffect(() => {
    if (hidden) {
      setOpen(false);
      setClassify(false);
    }
  }, [hidden]);

  if (!CODEX_CONNECTIONS_UI_ENABLED || hidden) return null;
  return (
    <div className="space-y-2 border-b border-border pb-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button ref={triggerRef} size="sm" onClick={() => setOpen(true)}>
          {t("codex.connections.title")}
        </Button>
        {gate.presentation !== "hidden" && (
          <>
            <Button
              ref={classifyRef}
              size="sm"
              variant="outline"
              disabled={gate.presentation !== "enabled"}
              title={gate.tooltip ?? undefined}
              onClick={() => setClassify(true)}
            >
              {t("codex.connections.classify.title")}
            </Button>
            {gate.tooltip && (
              <p className="text-xs text-muted-foreground">{gate.tooltip}</p>
            )}
          </>
        )}
      </div>
      {classify && (
        <Suspense fallback={null}>
          <RelationClassifyDialog
            key={entry.projectId}
            projectId={entry.projectId}
            onClose={() => setClassify(false)}
            onCloseAutoFocus={(event) => {
              if (classifyRef.current?.isConnected) {
                event.preventDefault();
                classifyRef.current.focus({ preventScroll: true });
              }
            }}
          />
        </Suspense>
      )}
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
