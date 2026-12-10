import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Wand2 } from "lucide-react";
import { toast } from "sonner";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { generateSynopsisFromContent } from "@/features/chat/chatApi";
import { blockIfUnlicensed } from "@/features/license/gate";
import { getCodexEntry, type CodexEntry } from "../api";
import { useCodexStore } from "../codexStore";
import {
  listCodexIdsHiddenFromAi,
  listCodexIdsHiddenFromAiWithEvidence,
} from "../context/codexHiddenFromAi";
import { isCodexContextModeHiddenFromAi } from "../context/codexVisibilityPolicy";
import type { CodexEntryPhase } from "../phaseApi";
import { extractPlainText } from "../prosemirrorTextExtractor";

interface CodexGenerateSummaryButtonProps {
  entry: CodexEntry;
  phases: CodexEntryPhase[] | undefined;
  emptyBaseSummaryWithBody: boolean;
  onSummaryChange: (value: string) => void;
}

async function canShowButton(id: string, projectId: string): Promise<boolean> {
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

async function isSavedBaseVisible(
  id: string,
  projectId: string,
): Promise<boolean> {
  const { hidden, evidence } = await listCodexIdsHiddenFromAiWithEvidence({
    entryIds: [id],
    projectId,
  });
  if (hidden.has(id)) return false;
  // Phase の読み取り中に別窓が Base を保存していないか照合する。
  const row = await getCodexEntry(projectId, id);
  if (!row || isCodexContextModeHiddenFromAi(row.contextMode)) return false;
  const checkedVersion = evidence?.rows.find((r) => r.id === id)?.version;
  if (checkedVersion === undefined || row.version !== checkedVersion)
    throw new Error("Codex visibility version changed");
  return true;
}

function writeBlocked() {
  return blockIfPolicyOff("bodyWrite") || blockIfUnlicensed();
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
  // 競合時、詳細欄は下書きの版を保つが、一覧には外部の保存が届く。
  const saved = useCodexStore((s) =>
    s.entries.find((e) => e.id === id && e.projectId === projectId),
  );
  const [approval, setApproval] = useState<AbortSignal | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const busy = useRef(false);

  // 同じ項目に戻った場合も、切替前の表示・クリックの判定結果は使わない。
  useLayoutEffect(() => {
    setApproval(null);
    if (!eligible) return;
    const owner = new AbortController();
    void canShowButton(id, projectId).then((visible) => {
      if (visible && !owner.signal.aborted) setApproval(owner.signal);
    });
    return () => owner.abort();
  }, [
    eligible,
    id,
    projectId,
    contextMode,
    version,
    saved?.version,
    saved?.contextMode,
    phases,
  ]);

  if (!eligible || !approval || approval.aborted) return null;
  return (
    <button
      type="button"
      data-testid="codex-generate-summary"
      disabled={isGenerating}
      onClick={async () => {
        if (busy.current || writeBlocked()) return;
        busy.current = true;
        setIsGenerating(true);
        try {
          const generated = await generateSynopsisFromContent(
            entry.name,
            extractPlainText(entry.content ?? "{}"),
            projectId,
            {
              checkSaved: async () => {
                if (approval.aborted) return false;
                const visible = await isSavedBaseVisible(id, projectId);
                if (!visible && !approval.aborted) setApproval(null);
                return visible;
              },
              canSendNow: () =>
                !approval.aborted &&
                getCurrentProjectId() === projectId &&
                !writeBlocked(),
            },
          );
          if (generated !== null) onSummaryChange(generated);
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
