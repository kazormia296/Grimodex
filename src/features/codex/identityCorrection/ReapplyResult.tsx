import { useTranslation } from "react-i18next";
import "./learnedRulesTranslations";
import type { ReapplySummary } from "./reapplySummary";

/**
 * 当て直しの結果の知らせ。結び直した件数と、直さなかった提案を理由ごとに出す（0 件の理由は
 * 出さない）。撤回（`codex.learnedRules.done`）と覚える（`codex.rememberRule.done`）で文だけ変える。
 */
export function ReapplyResult({
  summary,
  doneKey,
  testId,
  reasonTestIdPrefix,
}: {
  readonly summary: ReapplySummary;
  readonly doneKey: "codex.learnedRules.done" | "codex.rememberRule.done";
  /** 全体の目印と、直さなかった理由ごとの目印（`${reasonTestIdPrefix}${reason}`）。 */
  readonly testId: string;
  readonly reasonTestIdPrefix: string;
}) {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      className="space-y-1 rounded border border-border px-2 py-1.5 text-xs"
      data-testid={testId}
    >
      <p>{t(doneKey, { count: summary.fixed })}</p>
      {summary.unbound > 0 && (
        <p>{t("codex.learnedRules.unbound", { count: summary.unbound })}</p>
      )}
      {summary.notFixed.length > 0 && (
        <div>
          <p className="text-muted-foreground">
            {t("codex.learnedRules.notFixedTitle")}
          </p>
          <ul>
            {summary.notFixed.map(({ reason, count }) => (
              <li
                key={reason}
                className="flex justify-between gap-2"
                data-testid={`${reasonTestIdPrefix}${reason}`}
              >
                <span>{t(`codex.learnedRules.reason.${reason}`)}</span>
                <span>{count}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
