import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useTabStore, type TabEntry } from "@/features/editor/tabStore";

interface CodexWideBodyInCenterNoticeProps {
  tab: TabEntry | undefined;
}

export function CodexWideBodyInCenterNotice({
  tab,
}: CodexWideBodyInCenterNoticeProps) {
  const { t } = useTranslation();

  return (
    <div
      className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center"
      data-testid="codex-wide-in-center-notice"
    >
      <p role="status" className="text-xs text-muted-foreground">
        {t("codex.wide.inCenterTab")}
      </p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={!tab}
        data-testid="codex-wide-bring-to-front"
        onClick={() => {
          if (tab)
            useTabStore
              .getState()
              .openCodexTab(tab.nodeId, tab.overridePhaseId);
        }}
      >
        {t("codex.wide.bringToFront")}
      </Button>
    </div>
  );
}
