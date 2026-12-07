import type { IdentityCorrectionRuleRevisionRow } from "../identityCorrectionApi";

/**
 * この項目に結ぶ／結ばない、今の表記規則。`identity_correction_rules_list` は今の版
 * （有効で、置き換えられていないもの）だけを返すので、種類・結び先・状態で絞るだけでよい。
 * 並びは表記、作品全体、場面の順で安定させる。
 */
export function currentSurfaceRulesForEntry(
  rows: readonly IdentityCorrectionRuleRevisionRow[],
  entryId: string,
): IdentityCorrectionRuleRevisionRow[] {
  return rows
    .filter(
      (row) =>
        (row.kind === "must-link-surface" ||
          row.kind === "cannot-link-surface") &&
        row.state === "active" &&
        row.entry_id === entryId &&
        typeof row.surface_text === "string" &&
        row.surface_text.length > 0,
    )
    .sort(
      (a, b) =>
        (a.surface_text ?? "").localeCompare(b.surface_text ?? "") ||
        Number(a.scope_kind === "exact") - Number(b.scope_kind === "exact") ||
        a.id.localeCompare(b.id),
    );
}
