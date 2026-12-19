import { useTranslation } from "react-i18next";
import type { StructureHealthRow } from "./structureHealthRows";

interface Props {
  readonly row: StructureHealthRow;
  readonly locale: string;
  readonly t: ReturnType<typeof useTranslation>["t"];
  /** 一覧が一部しか読めていない時だけ true（relatedComplete が false）。 */
  readonly incomplete: boolean;
}

export function StructureHealthFindingRow({
  row,
  locale,
  t,
  incomplete,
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
    </li>
  );
}
