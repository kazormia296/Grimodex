import { useTranslation } from "react-i18next";
import {
  describeBulkApprovalOutcomeReason,
  describeCandidateEventsCount,
} from "./chronicleBulkApprovalReasons";
import type { ChronicleBulkApproveOutcome } from "./chronicleExtractionApi";

/** Reasons to name in the result line (the most frequent ones). */
const OUTCOME_REASON_LIMIT = 2;

export interface ChronicleBulkApproveOutcomeNoteProps {
  readonly outcome: ChronicleBulkApproveOutcome;
}

/**
 * The result of one "bulk approve" press (BAO/1, B9): how many were approved,
 * how many were skipped and the main reasons, and how many are left to decide
 * one by one.
 */
export function ChronicleBulkApproveOutcomeNote({
  outcome,
}: ChronicleBulkApproveOutcomeNoteProps) {
  const { t } = useTranslation();
  const reasonCounts = new Map<string, number>();
  for (const item of outcome.skipped) {
    for (const code of new Set(item.reasons)) {
      // The count line below names these proposals: no second sentence here.
      if (code === "candidate-events") continue;
      const text = describeBulkApprovalOutcomeReason(code, (key, fallback) =>
        t(key, fallback),
      );
      reasonCounts.set(text, (reasonCounts.get(text) ?? 0) + 1);
    }
  }
  const mainReasons = [...reasonCounts.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, OUTCOME_REASON_LIMIT)
    .map(([text]) => text);
  const candidateLine = describeCandidateEventsCount(
    outcome.candidateEvents,
    (key, fallback, options) => t(key, fallback, options),
  );
  return (
    <div
      className="flex flex-col gap-0.5 text-[10px] leading-snug text-foreground"
      role="status"
      data-testid="chronicle-bulk-approve-result"
    >
      <p>
        {t(
          "chronicle.extract.bulkResultApproved",
          "{{count}} 件を承認しました。",
          { count: outcome.approved },
        )}
      </p>
      {outcome.skipped.length > 0 && (
        <p>
          {t("chronicle.actionResult.batch.approvalSkipped", {
            count: outcome.skipped.length,
          })}
          {mainReasons.length > 0 && ` (${mainReasons.join(", ")})`}
        </p>
      )}
      {candidateLine !== null && <p>{candidateLine}</p>}
      {outcome.failed.length > 0 && (
        <p>
          {t("chronicle.actionResult.batch.approvalFailed", {
            count: outcome.failed.length,
          })}
        </p>
      )}
      <p>
        {t(
          "chronicle.extract.bulkResultRemaining",
          "個別に決める提案が {{count}} 件残っています。",
          { count: outcome.remaining },
        )}
      </p>
      {outcome.notSent > 0 && (
        <p>
          {t(
            "chronicle.extract.bulkResultNotSent",
            "一度に処理できる件数を超えたため、{{count}} 件は送っていません。もう一度押してください。",
            { count: outcome.notSent },
          )}
        </p>
      )}
      {outcome.stopped && (
        <p className="text-amber-700 dark:text-amber-400">
          {t(
            "chronicle.extract.bulkResultStopped",
            "途中で止まりました（終了または workspace の切り替え）。残りは処理していません。",
          )}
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
