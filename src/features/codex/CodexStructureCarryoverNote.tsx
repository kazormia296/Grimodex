import { useTranslation } from "react-i18next";
import type { CodexStructureCarryoverNotice } from "./codexStructureExtractionStore";

/** 解析し直した時に、前の解析の判断を何件引き継いだかの知らせ。 */
export function CodexStructureCarryoverNote({
  notice,
}: {
  readonly notice: CodexStructureCarryoverNotice;
}) {
  const { t } = useTranslation();
  const lines: string[] = [];
  if (notice.unavailable) {
    lines.push(t("codex.structureReview.carryover.unavailable"));
  } else {
    if (notice.applied > 0 || notice.skipped > 0 || notice.failed > 0) {
      lines.push(
        t("codex.structureReview.carryover.applied", { count: notice.applied }),
        t("codex.structureReview.carryover.skipped", { count: notice.skipped }),
      );
    }
    if (notice.failed > 0) {
      lines.push(
        t("codex.structureReview.carryover.failed", { count: notice.failed }),
      );
    }
    if (notice.truncated) {
      lines.push(t("codex.structureReview.carryover.truncated"));
    }
  }
  if (lines.length === 0) return null;
  return (
    <div
      className="text-xs text-muted-foreground"
      role="status"
      data-testid="codex-structure-carryover"
    >
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </div>
  );
}
