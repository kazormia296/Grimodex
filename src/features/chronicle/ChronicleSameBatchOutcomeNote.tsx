import { useTranslation } from "react-i18next";
import { SAME_BATCH_TEXT } from "./chronicleSameBatch";

/**
 * What one "前と同じ扱いにする" press did. The three counts add up to the number of
 * targets pressed: written, changed since loading (not written), failed.
 */
export interface SameBatchOutcome {
  readonly runId: string;
  readonly written: number;
  readonly stale: number;
  readonly failed: number;
  readonly refreshed: boolean;
}

export interface ChronicleSameBatchOutcomeNoteProps {
  readonly outcome: SameBatchOutcome;
}

/** The result line of one press: the new written and failed lines, and the existing ones. */
export function ChronicleSameBatchOutcomeNote({
  outcome,
}: ChronicleSameBatchOutcomeNoteProps) {
  const { t } = useTranslation();
  return (
    <div
      className="flex flex-col gap-0.5 text-[10px] leading-snug text-foreground"
      role="status"
      data-testid="chronicle-same-batch-result"
    >
      {outcome.written > 0 && (
        <p>
          {t("chronicle.extract.sameBatch.written", SAME_BATCH_TEXT.written, {
            count: outcome.written,
          })}
        </p>
      )}
      {outcome.stale > 0 && (
        <p>
          {t(
            "chronicle.actionResult.batch.stale",
            "{{count}} 件は提案の状態が変化",
            {
              count: outcome.stale,
            },
          )}
        </p>
      )}
      {outcome.failed > 0 && (
        <p>
          {t("chronicle.extract.sameBatch.failed", SAME_BATCH_TEXT.failed, {
            count: outcome.failed,
          })}
        </p>
      )}
      {!outcome.refreshed && (
        <p className="text-amber-700 dark:text-amber-400">
          {t(
            "chronicle.extract.bulkResultNotRefreshed",
            "一覧を読み直せませんでした。表示が古い可能性があります。年表を開き直してください。",
          )}
        </p>
      )}
    </div>
  );
}
