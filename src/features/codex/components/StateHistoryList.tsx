import { useTranslation } from "react-i18next";
import type {
  CodexStateHistoryPlacement,
  CodexStateValue,
} from "@/lib/codexStateHistory";
import {
  stateHistoryFacetName,
  type CodexStateHistoryRow,
} from "../stateHistoryRows";

interface StateHistoryListProps {
  readonly rows: readonly CodexStateHistoryRow[];
  /**
   * 番号 → 場面の名前（引けなければ null）。行は場面の内部 ID を持たないので、
   * 場面の名前はこの対応で引く。
   */
  readonly sceneNameByOrdinal: ReadonlyMap<number, string | null>;
}

const FACET_LABEL_KEYS = {
  role: "codex.stateHistory.facet.role",
  age: "codex.stateHistory.facet.age",
  goal: "codex.stateHistory.facet.goal",
  other: "codex.stateHistory.facet.other",
} as const;

/**
 * 変化の一覧の行。表示するのは番号・版・削除の印・属性の名前・前後の値・場面と配置だけ。
 * 変化の内部 ID・場面の内部 ID・属性の内部キーは、どれも文字にしない。
 */
export function StateHistoryList({
  rows,
  sceneNameByOrdinal,
}: StateHistoryListProps) {
  const { t } = useTranslation();

  const valueLabel = (value: CodexStateValue): string => {
    if (value.kind === "text") return value.text;
    return value.kind === "ended"
      ? t("codex.stateHistory.valueEnded")
      : t("codex.stateHistory.valueUnknown");
  };

  const placementLabel = (placement: CodexStateHistoryPlacement): string =>
    placement.kind === "inReadingOrder"
      ? t("codex.stateHistory.placementInOrder", {
          position: placement.rank + 1,
        })
      : t("codex.stateHistory.placementOutside");

  return (
    <ol className="space-y-2">
      {rows.map((row) => {
        if (row.kind === "unreadable") {
          return (
            <li
              key={row.key}
              className="flex items-baseline gap-2 text-xs text-muted-foreground"
            >
              <span className="tabular-nums">{row.ordinal}</span>
              <span>{t("codex.stateHistory.unreadable")}</span>
            </li>
          );
        }
        const sceneName = sceneNameByOrdinal.get(row.ordinal) ?? null;
        return (
          <li
            key={row.key}
            className="space-y-0.5 rounded-md border border-border p-2"
          >
            <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
              <span className="tabular-nums text-muted-foreground">
                {row.ordinal}
              </span>
              <span className="text-muted-foreground">
                {t("codex.stateHistory.version", { version: row.version })}
              </span>
              {row.deleted ? (
                <span className="rounded bg-muted px-1 text-muted-foreground">
                  {t("codex.stateHistory.deleted")}
                </span>
              ) : null}
              <span className="font-medium">
                {t(FACET_LABEL_KEYS[stateHistoryFacetName(row.attributeKey)])}
              </span>
            </div>
            <p className="text-sm">
              {valueLabel(row.before)} → {valueLabel(row.after)}
            </p>
            <p className="text-xs text-muted-foreground">
              {sceneName ?? t("codex.stateHistory.sceneMissing")}
              {" · "}
              {placementLabel(row.placement)}
            </p>
          </li>
        );
      })}
    </ol>
  );
}
