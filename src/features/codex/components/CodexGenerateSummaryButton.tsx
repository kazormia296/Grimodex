import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Wand2 } from "lucide-react";
import { toast } from "sonner";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { generateSynopsisFromContent } from "@/features/chat/chatApi";
import { blockIfUnlicensed } from "@/features/license/gate";
import type { CodexEntry } from "../api";
import { listCodexIdsHiddenFromAi } from "../context/codexHiddenFromAi";
import { isCodexContextModeHiddenFromAi } from "../context/codexVisibilityPolicy";
import type { CodexEntryPhase } from "../phaseApi";
import { extractPlainText } from "../prosemirrorTextExtractor";

interface CodexGenerateSummaryButtonProps {
  entry: CodexEntry;
  phases: CodexEntryPhase[] | undefined;
  emptyBaseSummaryWithBody: boolean;
  onSummaryChange: (value: string) => void;
}

async function canSendBase(id: string, projectId: string): Promise<boolean> {
  try {
    const hidden = await listCodexIdsHiddenFromAi({
      entryIds: [id],
      projectId,
    });
    return !hidden.has(id);
  } catch {
    return false;
  }
}

export function CodexGenerateSummaryButton({
  entry,
  phases,
  emptyBaseSummaryWithBody,
  onSummaryChange,
}: CodexGenerateSummaryButtonProps) {
  const { t } = useTranslation();
  const { id, projectId, version, contextMode } = entry;
  const eligible =
    emptyBaseSummaryWithBody && !isCodexContextModeHiddenFromAi(contextMode);
  const [approval, setApproval] = useState<AbortSignal | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const busy = useRef(false);

  // 同じ項目に戻った場合も、切替前の表示・クリックの判定結果は使わない。
  useLayoutEffect(() => {
    setApproval(null);
    if (!eligible) return;
    const owner = new AbortController();
    void canSendBase(id, projectId).then((visible) => {
      if (visible && !owner.signal.aborted) setApproval(owner.signal);
    });
    return () => owner.abort();
  }, [eligible, id, projectId, contextMode, version, phases]);

  if (!eligible || !approval || approval.aborted) return null;
  return (
    <button
      type="button"
      data-testid="codex-generate-summary"
      disabled={isGenerating}
      onClick={async () => {
        if (
          busy.current ||
          blockIfPolicyOff("bodyWrite") ||
          blockIfUnlicensed()
        )
          return;
        busy.current = true;
        setIsGenerating(true);
        try {
          const visible = await canSendBase(id, projectId);
          if (approval.aborted) return;
          if (!visible) {
            setApproval(null);
            return;
          }
          const generated = await generateSynopsisFromContent(
            entry.name,
            extractPlainText(entry.content ?? "{}"),
            projectId,
          );
          onSummaryChange(generated);
        } catch {
          toast.error(t("codex.detail.aiSummaryFailed"));
        } finally {
          busy.current = false;
          setIsGenerating(false);
        }
      }}
      className="mt-1 flex items-center gap-1 rounded px-2 py-1 text-[11px] text-muted-foreground hover:bg-accent disabled:opacity-50"
    >
      <Wand2 className="h-3 w-3" />
      {isGenerating
        ? t("codex.detail.generating")
        : t("codex.detail.generateAiSummary")}
    </button>
  );
}
