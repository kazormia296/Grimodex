import { candidateKey } from "../codexCandidates";
import type { IdentityCorrectionRuleRevisionRow } from "../identityCorrectionApi";

export function hasSurfaceLinkRule(
  rows: readonly IdentityCorrectionRuleRevisionRow[],
  kind: "must-link-surface" | "cannot-link-surface",
  { surface, entryId }: { surface: string; entryId: string },
): boolean {
  const key = candidateKey(surface);
  return rows.some(
    (row) =>
      row.kind === kind &&
      row.state === "active" &&
      row.entry_id === entryId &&
      row.surface_text !== null &&
      candidateKey(row.surface_text) === key,
  );
}

export function isSurfaceLinkRuleConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("IDENTITY_CORRECTION_SURFACE_LINK_CONFLICT");
}
