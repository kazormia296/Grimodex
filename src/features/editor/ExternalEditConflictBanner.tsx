import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import {
  completeConflictChoice,
  type ExternalEditConflict,
  externalDocumentStateKey,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import { guardInlineAiPending } from "@/features/editor/inlineAi/pendingGuard";
import {
  type DocumentKey,
  type EditorInstanceId,
} from "@/features/editor/document/documentKey";
import { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";
import { rootCause } from "@/lib/debugLog";

interface Props {
  nodeId: string;
  documentKey?: DocumentKey | null;
  editorInstanceId?: EditorInstanceId;
  onKeepMine?: (pressed: ExternalEditConflict) => void | Promise<void>;
  onReload?: (pressed: ExternalEditConflict) => void | Promise<void>;
}

export function ExternalEditConflictBanner({
  nodeId,
  documentKey,
  onKeepMine,
  onReload,
}: Props) {
  const { t } = useTranslation();
  const [resolving, setResolving] = useState(false);
  const document = documentKey ?? nodeId;
  const stateKey = externalDocumentStateKey(document);
  const conflict = useExternalWriteStore((s) =>
    s.conflicts.find(
      (candidate) =>
        externalDocumentStateKey(candidate.documentKey ?? candidate.sceneId) ===
        stateKey,
    ),
  );

  if (!conflict) return null;

  // store が通知済みの保存失敗（AlreadyNotifiedSaveError。quarantine なら sticky
  // の案内が出ている）は toast を重ねない。`rootCause` は cause をたどるので、
  // 重ねると包む側の固定文面が Core の error 文面に変わってしまう。
  const notifyResolveFailure = (error: unknown) => {
    if (error instanceof AlreadyNotifiedSaveError) return;
    toast.error(t("autoSave.failed", { reason: rootCause(error) }));
  };

  const handleChoice = async (choice: "keep" | "reload") => {
    if (
      guardInlineAiPending() ||
      !useExternalWriteStore.getState().conflicts.includes(conflict)
    )
      return;
    setResolving(true);
    try {
      if (choice === "keep") await onKeepMine?.(conflict);
      else await onReload?.(conflict);
      // 再読込では要求だけを出す。読んだ内容を適用して帯を解除するのは各文書面。
      completeConflictChoice(conflict, choice);
    } catch (error) {
      notifyResolveFailure(error);
    } finally {
      setResolving(false);
    }
  };

  return (
    <div
      role="alert"
      data-testid="external-edit-conflict"
      className="flex items-center gap-3 border-b border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
    >
      <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" aria-hidden />
      <p className="flex-1 text-amber-950 dark:text-amber-100">
        {t("externalWrite.conflictBody")}
      </p>
      <div className="flex shrink-0 gap-2">
        <button
          type="button"
          data-testid="external-edit-keep"
          className="rounded border border-border px-2 py-1 text-xs hover:bg-accent"
          onClick={() => void handleChoice("keep")}
          disabled={resolving}
        >
          {t("externalWrite.keepMine")}
        </button>
        <button
          type="button"
          data-testid="external-edit-reload"
          className="rounded bg-primary px-2 py-1 text-xs text-primary-foreground"
          onClick={() => void handleChoice("reload")}
          disabled={resolving}
        >
          {t("externalWrite.reload")}
        </button>
      </div>
    </div>
  );
}
