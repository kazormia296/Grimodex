import { useTranslation } from "react-i18next";
import type { ChronicleBatchApplyResult } from "./chronicleBatchApply";
import {
  chronicleActionResultText,
  chronicleBatchApplyResultText,
} from "./chronicleActionResultText";

export type ChronicleBatchStatus =
  | { kind: "approving" | "checking" | "scanStopped" | "scanFailed" }
  | { kind: "progress"; index: number; total: number }
  | {
      kind: "done";
      result: ChronicleBatchApplyResult;
      remaining?: number;
    };

interface ChronicleBatchApplyStatusProps {
  readonly status: ChronicleBatchStatus | null;
  readonly stopping: boolean;
  readonly onStop: () => void;
  readonly sceneTitleOf?: (id: string) => string | null;
}

const PREFIX = "chronicle.actionResult.batch";

export function ChronicleBatchApplyStatus({
  status,
  stopping,
  onStop,
  sceneTitleOf,
}: ChronicleBatchApplyStatusProps) {
  const { t } = useTranslation();
  const canStop = status?.kind === "checking" || status?.kind === "progress";
  const summary =
    status?.kind === "done"
      ? chronicleBatchApplyResultText(t, status.result) || t(`${PREFIX}.empty`)
      : status?.kind === "progress"
        ? t(`${PREFIX}.progress`, { index: status.index, total: status.total })
        : status
          ? t(`${PREFIX}.${status.kind}`)
          : "";

  return (
    <div
      className={
        status
          ? "min-w-0 space-y-1 text-xs text-muted-foreground [overflow-wrap:anywhere]"
          : "sr-only"
      }
    >
      <div aria-live="polite" aria-atomic="true">
        {status && (
          <p data-testid="chronicle-batch-status">
            {canStop && stopping ? t(`${PREFIX}.stopping`) : summary}
            {status.kind === "done" && (status.remaining ?? 0) > 0 && (
              <> {t(`${PREFIX}.remaining`, { count: status.remaining })}</>
            )}
          </p>
        )}
      </div>
      {canStop && (
        <button
          type="button"
          aria-disabled={stopping}
          onClick={onStop}
          className="max-w-full whitespace-normal rounded border border-border px-1.5 py-0.5 text-left [overflow-wrap:anywhere] hover:bg-muted aria-disabled:opacity-50"
        >
          {t(`${PREFIX}.stop`)}
        </button>
      )}
      {status?.kind === "done" && status.result.counts.failed > 0 && (
        <ul className="max-h-28 space-y-1 overflow-y-auto">
          {status.result.items.map(({ ref, result }) =>
            result.kind === "failed" ? (
              <li key={ref.proposalId}>
                {chronicleActionResultText(
                  t,
                  result,
                  result.changedSceneIds.flatMap(
                    (id) => sceneTitleOf?.(id) || [],
                  ),
                )}
              </li>
            ) : null,
          )}
        </ul>
      )}
    </div>
  );
}
