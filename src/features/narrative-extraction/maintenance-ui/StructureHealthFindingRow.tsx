import { useTranslation } from "react-i18next";
import type { SnoozeChoice } from "@/application/narrative-extraction/structureHealthDecision";
import type { StructureHealthDecision } from "@/lib/structureHealth";
import type { StructureHealthRow } from "./structureHealthRows";

/** 判断のボタンの状態と操作。注意の ID は含めない（呼び出しの側だけが持つ）。 */
export interface RowDecisionControls {
  /** 制限中、またはこの行の判断を送信中の時 true。ボタンは押せない。 */
  readonly disabled: boolean;
  /** 「あとで確認」の期限の選びを出している時 true。 */
  readonly snoozeOpen: boolean;
  readonly onToggleSnooze: () => void;
  readonly onDecide: (
    decision: StructureHealthDecision,
    snoozeChoice?: SnoozeChoice,
  ) => void;
}

interface Props {
  readonly row: StructureHealthRow;
  readonly locale: string;
  readonly t: ReturnType<typeof useTranslation>["t"];
  /** 一覧が一部しか読めていない時だけ true（relatedComplete が false）。 */
  readonly incomplete: boolean;
  readonly decision: RowDecisionControls;
}

const BUTTON_CLASS =
  "rounded border border-border px-2 py-1 disabled:cursor-not-allowed disabled:opacity-50";

export function StructureHealthFindingRow({
  row,
  locale,
  t,
  incomplete,
  decision,
}: Props) {
  const date =
    row.disposition === "snoozed" && row.snoozedUntilMs !== null
      ? new Date(row.snoozedUntilMs)
      : null;
  const snoozedDate =
    date && Number.isFinite(date.getTime())
      ? new Intl.DateTimeFormat(locale, {
          year: "numeric",
          month: "long",
          day: "numeric",
        }).format(date)
      : null;
  const status =
    row.disposition === "snoozed" && snoozedDate !== null
      ? t("narrativeMaintenance.health.stateSnoozed", {
          date: snoozedDate,
        })
      : row.disposition === "confirmed"
        ? t("narrativeMaintenance.health.stateConfirmed")
        : row.disposition === "dismissed"
          ? t("narrativeMaintenance.health.stateDismissed")
          : null;

  return (
    <li
      className="rounded border border-border/60 px-3 py-2"
      data-testid="structure-health-finding-row"
    >
      {/* 件数 0 の行には件数の文を出さない。一覧が一部しか読めていない時（関係する項目が 2 件未満にしか読めなかった時）だけ、読めない項目がある注記を出す。一覧が全部読めている時は、注記は出さない（読めない項目はないため）。 */}
      {row.count === 0 ? (
        incomplete && (
          <p className="text-muted-foreground">
            {t("narrativeMaintenance.health.incompleteNote")}
          </p>
        )
      ) : (
        <>
          <p>
            {row.heading === null
              ? t("narrativeMaintenance.health.rowCount", { count: row.count })
              : t("narrativeMaintenance.health.rowTitle", {
                  name: row.heading,
                  count: row.count,
                })}
          </p>
          {row.heading === null && (
            <p className="text-muted-foreground">
              {t("narrativeMaintenance.health.rowCountOnlyNote")}
            </p>
          )}
        </>
      )}
      {status !== null && (
        <p data-testid="structure-health-finding-status">{status}</p>
      )}
      <p className="text-muted-foreground">
        {t("narrativeMaintenance.health.rowSupplement")}
      </p>
      {/* 判断のボタン。判断済みの行には「もう一度確認する」だけを出す。 */}
      <div className="mt-2 flex flex-wrap gap-2">
        {row.disposition === null ? (
          <>
            <button
              type="button"
              className={BUTTON_CLASS}
              disabled={decision.disabled}
              aria-expanded={decision.snoozeOpen}
              onClick={decision.onToggleSnooze}
            >
              {t("narrativeMaintenance.health.snoozeButton")}
            </button>
            <button
              type="button"
              className={BUTTON_CLASS}
              disabled={decision.disabled}
              onClick={() => decision.onDecide("confirm")}
            >
              {t("narrativeMaintenance.health.confirmButton")}
            </button>
            <button
              type="button"
              className={BUTTON_CLASS}
              disabled={decision.disabled}
              onClick={() => decision.onDecide("dismiss")}
            >
              {t("narrativeMaintenance.health.dismissButton")}
            </button>
          </>
        ) : (
          <button
            type="button"
            className={BUTTON_CLASS}
            disabled={decision.disabled}
            onClick={() => decision.onDecide("reopen")}
          >
            {t("narrativeMaintenance.health.reopenButton")}
          </button>
        )}
      </div>
      {row.disposition === null && decision.snoozeOpen && (
        <div className="mt-2 flex flex-wrap gap-2">
          <button
            type="button"
            className={BUTTON_CLASS}
            disabled={decision.disabled}
            onClick={() => decision.onDecide("snooze", "week")}
          >
            {t("narrativeMaintenance.health.snoozeWeek")}
          </button>
          <button
            type="button"
            className={BUTTON_CLASS}
            disabled={decision.disabled}
            onClick={() => decision.onDecide("snooze", "month")}
          >
            {t("narrativeMaintenance.health.snoozeMonth")}
          </button>
        </div>
      )}
    </li>
  );
}
